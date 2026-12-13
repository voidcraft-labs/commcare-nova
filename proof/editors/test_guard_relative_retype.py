"""A conditional create and its deeper text guard share one editable type condition."""

from lxml import etree

from proof.core.artifacts import XFORMS
from proof.core.test_session import form_step
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import CASE, VELLUM, _survey_run, _survey_with_case_change
from proof.editors.test_save_to_case_type_expression import CONFIGURATION, _built_archive
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_questions import BASE
from proof.matrix.variants.questions import CONDITION, MAKE
from proof.observe.sessions import admitted, unmarked_submission

UPDATE = f"{MAKE}/update/case_type"
GUARD = f"{CONDITION}/nova_guard_make_household_text/case/update/case_type"


def _type_tests(answer):
    return (
        f"../../../../../full_name = '{answer}'",
        f"if(../../../../../../full_name = '{answer}', 'visit', "
        "current()/../../../../../make_household/case/create/case_type)",
    )


def _add_retype(root, _form):
    relevant, calculate = _type_tests("promote")
    [case] = root.findall(f".//{{*}}make_household/{CASE}case")
    etree.SubElement(case.find(f"{CASE}update"), f"{CASE}case_type")
    [guard] = root.findall(".//{*}nova_guard_make_household_text")
    guard.set(f"{VELLUM}case_type", "visit")
    [model] = root.findall(f".//{{{XFORMS}}}model")
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=UPDATE, calculate="'visit'", relevant=relevant)
    model.find(f"{{{XFORMS}}}bind[@nodeset='{GUARD}']").set("calculate", calculate)


def _check_writes(state, core_runner, app, form, trigger):
    for answer in ("promote", "transfer"):
        run = _survey_run(core_runner, app, form, {"/data/age": "30", "/data/full_name": answer})
        assert run["end"] == "submitted", run
        submission, keys = unmarked_submission(run)
        [created, guard] = etree.fromstring(submission).iter(f"{CASE}case")
        case_id = created.attrib["case_id"]
        assert guard.attrib["case_id"] == case_id
        assert created.findtext(f"{CASE}create/{CASE}case_type") == "household"
        assert created.findtext(f"{CASE}update/{CASE}case_type") == ("visit" if answer == trigger else None)
        expected = "visit" if answer == trigger else "household"
        assert guard.findtext(f"{CASE}update/{CASE}case_type") == expected
        device = etree.fromstring(form_step(run)["caseDb"].encode())
        [row] = [
            item for item in device.xpath("case[@case_id]")
            if keys.get(item.attrib["case_id"], item.attrib["case_id"]) == case_id
        ]
        applied = operations.process_case_blocks(state, submission)
        assert applied.refusal is None, applied.refusal
        assert row.get("case_type") == applied.touched[case_id].case.type == expected


def test_one_relative_condition_changes_both_case_type_writes(hq, core_runner, editor_driver, tmp_path):
    """A stale guard would undo the edit on both the old and the new answer."""
    from corehq import privileges

    with hq_check(CONFIGURATION) as (state, record), hq_redis.shared(None):
        app_id, form = _survey_with_case_change(state, editor_driver, "save_to_case_open_condition")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        ops.set_form_source(author, app_id, 0, 0, _add_retype, what="conditional type change from a relative answer")
        with state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            user = operations.seed_api_user(state, "type-condition@example.invalid", edit_locations=True)

        target = {"appId": app_id, "domain": state.domain}
        for stage, trigger in (("source", "promote"), ("unchanged", "promote"), ("edited", "transfer")):
            saved = ops.builder_save(author, app_id, 0, 0)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            current = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (current.unique_id, current.xmlns) == (form.unique_id, form.xmlns)
            root = etree.fromstring(saved.stored_source.encode())
            [update] = root.findall(f".//{{{XFORMS}}}bind[@nodeset='{UPDATE}']")
            [guard] = root.findall(f".//{{{XFORMS}}}bind[@nodeset='{GUARD}']")
            relevant, calculate = _type_tests(trigger)
            pairs = [[update.attrib["relevant"], relevant], [guard.attrib["calculate"], calculate]]
            results = core_runner.request("xpathSame", deadline=60.0, pairs=pairs)["results"]
            assert [outcome["same"] for outcome in results] == [True, True], (stage, pairs, results)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                _check_writes(state, core_runner, admission["app"], current, trigger)

            with state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                answers = retain.app_reads(author, app_id, user)
                project, media = retain.project_data_reads(author, app_id, user)
            source = retain.reading_input(answers, project, media, BASE, claims="full")
            if stage != "source":
                # The first publish already split this survey's date-and-time question.
                source["declaration"]["splitDatetime"] = False
            request = {
                "id": f"relative-retype-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            if stage == "source":
                request["emitApplication"] = target
            [reading] = retain.run_bundle([request])
            assert reading["kind"] == "read", reading.get("findings")
            doc = reading["held"][0]["found"]
            [field] = [item for item in doc["fields"].values() if item["id"] == "full_name"]
            [owner] = [entry for entry in doc["forms"].values() if entry.get("caseOperations")]
            [create] = owner["caseOperations"]
            assert create["action"] == "create" and create["condition"] and create["retype"] == "visit"
            assert "guardTypeExpressions" not in create
            condition = create["retypeCondition"]
            assert condition == {
                "kind": "eq",
                "left": {"kind": "term", "term": {"kind": "field", "uuid": field["uuid"], "spelling": "relative"}},
                "right": {"kind": "term", "term": {"kind": "literal", "value": trigger}},
            }
            write_evidence(f"relative-retype-{stage}", {"binds": pairs, "operation": create})
            if stage == "edited":
                break
            if stage == "unchanged":
                edited = {**condition, "right": {"kind": "term", "term": {"kind": "literal", "value": "transfer"}}}
                [reading] = retain.run_bundle([{
                    **request, "id": "relative-retype-edit", "emitApplication": {**target, "mutations": [{
                        "kind": "updateForm", "uuid": owner["uuid"], "patch": {},
                        "caseOperationPatch": {
                            "operation": "update", "uuid": create["uuid"], "targetAction": "create",
                            "patch": {"retypeCondition": edited},
                        },
                    }]},
                }])
                assert reading["kind"] == "read", reading.get("findings")
            app = reading["application"]
            with author.step(f"publish-relative-retype-{stage}"):
                response = operations.apply_upload(state, nova_shaped_upload(app, app["name"], app_id=app_id))
            assert response.status == 200 and response.response["success"], response
