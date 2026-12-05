"""A Save to Case update and Case Management write the same household property."""

from dataclasses import replace

from lxml import etree

from proof.formplayer import apps, hq as formplayer
from proof.formplayer.walk import questions, screen_kind
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish

BASE = "hq-case-management"
CASE_ID = "household-order"
CASE_NS = "{http://commcarehq.org/case/transaction/v2}"
AUTHORED = "From the authored block"
MANAGED = "From Case Management"


def _database(document):
    base = casedata.document_case_database(document)
    household = next(case for case in base.cases if case.case_type == "household")
    return replace(base, cases=(
        replace(household, case_id=CASE_ID, properties=(("note", "Original"),)),
    ))


def _open_followup(web, title):
    screen = web.navigate(["0"])
    if screen_kind(screen) == "entities":
        screen = web.navigate([*map(str, screen["selections"]), CASE_ID])
    assert screen_kind(screen) == "commands", screen
    ordinal = next(
        index for index, command in enumerate(screen["commands"]) if command["displayText"] == title
    )
    screen = web.navigate([*map(str, screen["selections"]), str(ordinal)])
    if screen_kind(screen) == "entities":
        assert [row["id"] for row in screen["entities"]] == [CASE_ID], screen
        screen = web.navigate([*map(str, screen["selections"]), CASE_ID])
    assert screen_kind(screen) == "form" and CASE_ID in screen["selections"], screen
    return screen


def _worker(unit, app_id, document, runner, stage, cases, *, title="Followup", note_relevance=False):
    from corehq.form_processor.models import CommCareCase

    observations = {}
    with formplayer.serve(unit, document, app_id, runner=runner, database=_database(document), label=stage) as served:
        for visited, notes, final, blocks, *given in cases:
            managed = given[0] if given else (MANAGED if visited == "yes" else None)
            branch = f"{visited}-blank" if visited == "yes" and managed is None else visited
            with served.run(f"{stage}-{branch}"):
                web = apps.web(runner, served)
                form = _open_followup(web, title)
                fields = {node.get("binding"): node for node in questions(form["tree"])}
                assert {"/data/visited", "/data/new_member", "/data/member_left"} <= fields.keys(), fields
                selected = fields["/data/visited"]
                values = [choice.lower() for choice in selected["choices"]]
                assert set(values) == {"yes", "no"}, selected
                answers = {
                    fields["/data/new_member"]["ix"]: AUTHORED,
                    fields["/data/member_left"]["ix"]: "2",
                    selected["ix"]: str(values.index(visited) + 1),
                }
                if note_relevance:
                    answered = web.answer(form["session_id"], selected["ix"], answers[selected["ix"]])
                    assert answered["status"] == "accepted", answered
                    fields = {node.get("binding"): node for node in questions(answered["tree"])}
                    assert ("/data/visit_note" in fields) is (visited == "yes"), fields
                if managed is not None:
                    answers[fields["/data/visit_note"]["ix"]] = managed
                sent = len(served.hq.submissions)
                reply = web.submit(form["session_id"], answers)
                assert reply["status"] == "success", reply
                submission, = served.hq.submissions[sent:]
                root = etree.fromstring(submission.instance)
                selected_blocks = [block for block in root.iter(f"{CASE_NS}case") if block.get("case_id") == CASE_ID]
                writes = [
                    value.text for block in selected_blocks for value in block.findall(f"{CASE_NS}update/{CASE_NS}note")
                ]
                assert writes == notes, etree.tostring(root)
                assert len(selected_blocks) == blocks, etree.tostring(root)
                observed = CommCareCase.objects.get_case(CASE_ID, served.domain)
                assert observed.get_case_property("note") == final
                observations[branch] = {
                    "writes": writes, "case": CASE_ID, "final": observed.get_case_property("note"),
                    "blocks": len(selected_blocks),
                }
    return observations


def _republish_overlap(unit, app_id, stage, editor_driver, evidence):
    from corehq import privileges

    from proof.editors import pages, vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain, registry

    original = operations.held_app(unit, app_id)
    original_ids = [(form.unique_id, form.xmlns) for form in original.get_forms()]
    form_id = original.modules[0].forms[2].unique_id
    authoring = Authoring(unit, {}, BASE, editor_driver, unit.operation)
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, f"{stage}-reader@example.invalid", edit_locations=True)
        answers = retain.app_reads(authoring, app_id, credential)
        project, media = retain.project_data_reads(authoring, app_id, credential)
    reading = retain.reading_input(answers, project, media, registry.base(BASE), claims="full")
    evidence(f"{stage}-reader-source", reading)
    [result] = retain.run_bundle([{
        "id": f"{stage}-read", "mode": "first-read", "input": reading,
        "holds": [{"key": "app", "pointer": "", "value": None}],
    }])
    assert result["kind"] == "read", result.get("findings")
    doc = result["held"][0]["found"]
    form = doc["formOrder"][doc["moduleOrder"][0]][2]
    title = "Record this household visit"
    [result] = retain.run_bundle([{
        "id": f"{stage}-publish", "mode": "first-read", "input": reading,
        "emitApplication": {
            "appId": app_id, "domain": unit.domain,
            "mutations": [{"kind": "renameForm", "uuid": form, "newId": title}],
        },
    }])
    application = result["application"]
    uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
    assert uploaded.status == 200 and uploaded.response["success"], uploaded
    saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id)
    assert saved.loaded and saved.saved and not saved.page_errors, saved
    saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form_id)
    assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
    reopened = operations.held_app(unit, app_id)
    assert [(form.unique_id, form.xmlns) for form in reopened.get_forms()] == original_ids
    assert reopened.modules[0].forms[2].name["en"] == title
    return title


def test_an_authored_update_precedes_case_management_for_the_same_case(
    hq, core_runner, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from proof.matrix.ops import set_form_source, set_json
    from proof.matrix.registry import named_change

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    with hq_check(configuration) as (unit, _):
        with unit.operation("own-case-overlap:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        ordinary = _worker(unit, app_id, document, formplayer_runner, "ordinary", [
            ("yes", [MANAGED], MANAGED, 1),
            ("no", [None], "", 1),
        ])
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        fixed = {}
        for stage, change in (
            ("fixed", "save_to_case_own_case_beside_a_fixed_write"),
            ("positioned-fixed", "save_to_case_positioned_fixed_write_beside_own"),
            ("computed", "save_to_case_computed_write_beside_own"),
            ("positioned-computed", "save_to_case_positioned_computed_write_beside_own"),
        ):
            with unit.fork():
                named_change(change)(authoring, app_id)
                first = f"Member: {AUTHORED}" if stage.endswith("computed") else "fixed"
                controls = [
                    ("yes", [first, MANAGED], MANAGED, 2),
                    ("no", [first, None], "", 2),
                ]
                fixed[stage] = _worker(unit, app_id, document, formplayer_runner, stage, controls)
                if stage.endswith("computed"):
                    title = _republish_overlap(unit, app_id, stage, editor_driver, evidence)
                    fixed[f"{stage}-reopened"] = _worker(
                        unit, app_id, document, formplayer_runner, f"{stage}-reopened", controls, title=title,
                    )
        with unit.fork():
            stage = "computed-relevant"
            named_change("save_to_case_positioned_computed_write_beside_own")(authoring, app_id)

            def show_note(root, _held):
                [bind] = root.xpath("//*[local-name()='bind' and @nodeset='/data/visit_note']")
                bind.set("relevant", "/data/visited = 'yes'")

            set_form_source(authoring, app_id, 0, 2, show_note, what="Show the note for an actual visit")
            first = f"Member: {AUTHORED}"
            controls = [
                ("yes", [first, MANAGED], MANAGED, 2),
                ("yes", [first, None], "", 2, None),
                ("no", [first], first, 2, None),
            ]
            fixed[stage] = _worker(
                unit, app_id, document, formplayer_runner, stage, controls, note_relevance=True,
            )
            title = _republish_overlap(unit, app_id, stage, editor_driver, evidence)
            fixed[f"{stage}-reopened"] = _worker(
                unit, app_id, document, formplayer_runner, f"{stage}-reopened", controls,
                title=title, note_relevance=True,
            )
        with unit.fork():
            named_change("save_to_case_positioned_beside_own")(authoring, app_id)
            positioned = _worker(unit, app_id, document, formplayer_runner, "positioned", [
                ("yes", [AUTHORED, MANAGED], MANAGED, 2),
                ("no", [AUTHORED, None], "", 2),
            ])
        named_change("save_to_case_own_case_beside")(authoring, app_id)
        paired = _worker(unit, app_id, document, formplayer_runner, "paired", [
            ("yes", [AUTHORED, MANAGED], MANAGED, 2),
            ("no", [AUTHORED, None], "", 2),
        ])
        # Remove the actual managed update and the unrelated basic subcase.
        # A blank managed row above is a different submission from no block.
        set_json(authoring, app_id, "/modules/0/forms/2/actions/update_case/condition/type", "never")
        set_json(authoring, app_id, "/modules/0/forms/2/actions/subcases", [])
        authored_only = _worker(unit, app_id, document, formplayer_runner, "authored-only", [
            ("no", [AUTHORED], AUTHORED, 1),
        ])
    evidence("own-case-overlap", {
        "ordinary": ordinary, "paired": paired, "positioned": positioned, "authoredOnly": authored_only, **fixed,
    })
