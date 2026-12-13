"""An Advanced rename reads the answer until another action supplies a trimmed copy."""

from lxml import etree

from proof.core.test_session import form_step
from proof.editors import pages
from proof.editors.conftest import write_evidence
from proof.editors.test_advanced_label_write import HOUSEHOLD, MEMBER, _label_app_reader, _restore, _seed
from proof.editors.test_remaining_save_to_case import CASE, _survey_run
from proof.editors.test_save_to_case_type_expression import _built_archive
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.test_case_processing import _submission
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_advanced import BASE
from proof.observe.sessions import admitted, unmarked_submission

QUESTION = "/data/review_note"
TRIMMED = "/data/nova_trimmed_review_note"
ANSWER = "  Maple  House  "
NAME = "Maple  House"


def test_advanced_rename_uses_the_saved_question_path(hq, core_runner, editor_driver, tmp_path):
    from corehq.apps.receiverwrapper.util import submit_form_locally
    from corehq.form_processor.models import CommCareCase

    with hq_check(BASE.configuration) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        for position in BASE.vellum:
            ops.builder_save(author, app_id, *position)
        # The first load selects the household. The member's own load already
        # saves the same answer as an ordinary note.
        ops.set_json(author, app_id, "/modules/2/forms/0/actions/load_update_cases/0/case_properties/name", {
            "doc_type": "ConditionalCaseUpdate", "question_path": QUESTION, "update_mode": "always",
        })
        original = operations.held_app(state, app_id).get_module(2).get_form(0)
        with hq_redis.shared(None), state.committing(), state.operation("seed-household", b"member-review"):
            submit_form_locally(instance=_submission(*_seed()), domain=state.domain)

        def observe(stage, *, shared=False):
            page = pages.fresh_section_save(
                editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, original.unique_id,
            )
            assert page.save and page.save.status == 200 and not page.refused, page
            form = operations.held_app(state, app_id).get_form(original.unique_id)
            assert form.xmlns == original.xmlns
            household, member = form.actions.load_update_cases
            path = household.case_properties["name"].question_path
            assert path == (TRIMMED if shared else QUESTION)
            assert member.case_properties["review_note"].question_path == QUESTION
            if shared:
                assert member.case_properties["external_id"].question_path == path
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                run = _survey_run(core_runner, opened["app"], form, {QUESTION: ANSWER}, restore=_restore())
            assert run["end"] == "submitted", run
            payload, _ = unmarked_submission(run)
            submitted = etree.fromstring(payload)
            assert submitted.findtext("{*}review_note") == ANSWER
            assert submitted.findtext("{*}nova_trimmed_review_note") == (NAME if shared else None)
            [rename] = submitted.findall(f".//{CASE}case/{CASE}update/{CASE}case_name")
            assert rename.getparent().getparent().get("case_id") == HOUSEHOLD
            assert rename.text == (NAME if shared else ANSWER)
            [update] = submitted.findall(f".//{CASE}case[@case_id='{MEMBER}']/{CASE}update")
            assert update.findtext(f"{CASE}review_note") == ANSWER
            assert update.findtext(f"{CASE}external_id") == (NAME if shared else None)
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            [local] = device.xpath("case[@case_id=$id]/case_name", id=HOUSEHOLD)
            # Each installation starts with the same household and submits once.
            with state.fork(), hq_redis.shared(None), state.committing(), state.operation(stage, payload):
                submit_form_locally(instance=payload, domain=state.domain)
                stored = CommCareCase.objects.get_case(HOUSEHOLD, state.domain)
                write_evidence(f"advanced-rename-{stage}", {
                    "path": path, "submission": payload.decode(), "device": local.text, "hq": stored.name,
                })
                assert local.text == NAME
                assert stored.name == rename.text

        def publish(stage, application):
            with author.step(stage):
                pushed = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert pushed.status == 200 and pushed.response["success"], pushed
            ops.builder_save(author, app_id, 2, 0)

        observe("hq-source")
        read = _label_app_reader(state, author, app_id, "household-rename")
        target = {"appId": app_id, "domain": state.domain}
        _, first = read("source", emitApplication=target)
        publish("first-publish", first["application"])
        observe("reopened")
        doc, _ = read("reopened")
        [(form_id, rename)] = [
            (key, op) for key, form in doc["forms"].items()
            for op in form.get("caseOperations", []) if "rename" in op
        ]
        [own] = [op for op in doc["forms"][form_id]["caseOperations"] if op["action"] == "own"]
        # Saving the same answer as the member's external ID now generates
        # a trimmed copy. Both fixed columns use it, while the note stays raw.
        _, edited = read("add-external-id", emitApplication={**target, "mutations": [{
            "kind": "updateForm", "uuid": form_id, "patch": {},
            "caseOperationPatch": {
                "operation": "add-write", "uuid": own["uuid"],
                "value": {"property": "external_id", "value": rename["rename"]},
            },
        }]})
        publish("edited-publish", edited["application"])
        observe("shared", shared=True)
        final, _ = read("shared")
        operations_after = final["forms"][form_id]["caseOperations"]
        [changed] = [op for op in operations_after if "rename" in op]
        [external] = [w for op in operations_after for w in op.get("writes", []) if w["property"] == "external_id"]
        assert changed["rename"] == external["value"] == rename["rename"]
