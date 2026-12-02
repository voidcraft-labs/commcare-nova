"""A case-sharing entry checks the worker's own fixture before opening a registration."""

from types import SimpleNamespace

from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.author import READER
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import _source
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission


CASE = "{http://commcarehq.org/case/transaction/v2}"
OWNER = "north-visit-group"


def _worker_restore(group_ids):
    from corehq.apps.groups.models import Group
    from corehq.apps.users.fixturegenerators import UserGroupsFixtureProvider

    root = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    [worker] = root.xpath("//*[local-name()='Registration']/*[local-name()='uuid']/text()")
    groups = [
        Group.wrap({
            "_id": group_id,
            "name": f"Visits {index + 1}",
            "case_sharing": True,
            "metadata": {"region": "north"},
        })
        for index, group_id in enumerate(group_ids)
    ]
    root.append(UserGroupsFixtureProvider().group_fixture(groups, SimpleNamespace(user_id=worker)))
    return etree.tostring(root)


def test_group_owned_registration_round_trips_to_the_same_hq_app(
    hq, core_runner, editor_driver, tmp_path,
):
    from corehq import privileges

    base = registry.base("hq-case-management")
    configuration = Configuration(privileges={"CASE_SHARING_GROUPS"})
    with hq_check(configuration) as (unit, record):
        author = Authoring(unit, {}, "native-case-sharing", operation=unit.operation, driver=editor_driver)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Case-sharing visits")
        _pages.new_case_module(author, app_id, name="People", case_type="person")
        ops.upload_form_source(author, app_id, 0, 0, _source(("name", "Full name", "string")), "registration")
        ops.builder_save(author, app_id, 0, 0)
        _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/name")
        _pages.change_app_model(author, app_id, "enable-case-sharing", lambda app: setattr(app, "case_sharing", True))

        def identities():
            menu = operations.held_app(unit, app_id).get_module(0)
            return menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]

        menu_id, original = identities()
        form_id, xmlns = original[0]

        def save_editors():
            for section, target in [(pages.APP_SETTINGS, None), (pages.CASE_MANAGEMENT, form_id)]:
                reopened = pages.fresh_section_save(editor_driver, unit, section, app_id, target)
                assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
            assert operations.held_app(unit, app_id).case_sharing is True
            assert identities() == (menu_id, original)

        def run_workers(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            assertions = [
                attribute
                for path, contents in built.files.items()
                if path.endswith("suite.xml")
                for attribute in etree.fromstring(contents.encode() if isinstance(contents, str) else contents).xpath("//*[local-name()='assert']/@test")
            ]
            assert "count(instance('groups')/groups/group) = 1" in assertions, assertions
            table = load_answer_table()
            table["novaKinds"]["case-sharing-name"] = ["Case-sharing witness"]
            evidence = {}
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as release:
                assert release["admitted"], release["problems"]
                for groups in [(), (OWNER,), (OWNER, "south-visit-group")]:
                    runs = core_runner.session(
                        release["app"], restore=_worker_restore(groups), answer_table=table,
                        question_kinds={"/data/name": "case-sharing-name"},
                    )
                    registrations = [
                        run for run in runs["runs"]
                        if (step := form_step(run)) and step.get("xmlns") == xmlns
                    ]
                    if len(groups) != 1:
                        assert registrations == [], registrations
                        evidence[str(len(groups))] = [
                            {"script": run["script"], "end": run["end"], "trace": run["trace"]}
                            for run in runs["runs"]
                        ]
                        continue
                    [walk] = registrations
                    assert walk["end"] == "submitted", walk.get("refusal")
                    submission, _ = unmarked_submission(walk)
                    [created] = [
                        row for row in etree.fromstring(submission).iter(f"{CASE}case")
                        if row.find(f"{CASE}create") is not None
                    ]
                    assert created.findtext(f"{CASE}create/{CASE}owner_id") == OWNER
                    applied = operations.process_case_blocks(unit, submission)
                    assert applied.refusal is None, applied.refusal
                    assert applied.touched[created.get("case_id")].case.owner_id == OWNER
                    evidence["1"] = {"owner": OWNER, "submission": submission.decode()}
            write_evidence(f"case-sharing-{stage}", evidence)

        save_editors()
        run_workers("source")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("case-sharing-source-reader"):
                credential = operations.seed_api_user(unit, READER)

            def read(stage, **options):
                application = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(application, project_data, media, base, claims="full")
                if stage == "source":
                    write_evidence("case-sharing-reader-source", source)
                [result] = retain.run_bundle([{
                    "id": f"case-sharing-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                assert raw["appSettings"]["caseSharing"] is True
                return {key: value for key, value in raw.items() if key not in {"fieldParent", "refIndex"}}, result

            original_doc, _ = read("source")
            [question] = [key for key, field in original_doc["fields"].items() if field["id"] == "name"]
            label = "What is the person’s name?"
            _, output = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain, "mutations": [{
                    "kind": "updateField", "uuid": question, "targetKind": "text",
                    "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
                }],
            })
            application = output["application"]
            with author.step("case-sharing-in-place-publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded

        save_editors()
        assert label in ops.builder_save(author, app_id, 0, 0).stored_source
        run_workers("reopened")

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            published, _ = read("published")
            later_label = "Enter the name used by the household"
            later = ops.builder_save(author, app_id, 0, 0, edit={
                "way": "builder-model", "path": "/data/name", "label": later_label,
            })
            assert later.saved and later_label in later.stored_source
            _, reviewed = read("later-HQ-edit", expected=published, reviewChanges=True)
            review = reviewed["review"]
            assert review["kind"] == "changes", review
            assert review["target"]["appSettings"]["caseSharing"] is True
            assert review["target"]["fields"][question]["label"] == {
                "parts": [{"kind": "text", "text": later_label}],
            }
        assert identities() == (menu_id, original)
