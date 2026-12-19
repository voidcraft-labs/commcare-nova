"""HQ drops an unknown case action even when both case processors skip it."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.test_session import form_step
from proof.editors import compare, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import (
    CASE,
    _republish_with_question_edit,
    _survey_run,
    _survey_with_case_change,
)
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix.bases.hq_questions import BASE
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission


def _actions(case):
    return [etree.QName(child).localname for child in case]


@pytest.mark.parametrize("variant", [
    "save_to_case_case_element_beyond_nova_s_shape",
    "save_to_case_required_name_bind",
])
def test_uneditable_case_markup_is_lost_when_the_hq_form_builder_saves(
    hq, core_runner, editor_driver, tmp_path, variant,
):
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        required = variant == "save_to_case_required_name_bind"

        def observe(current, stage):
            raw = etree.fromstring(current.source.encode())
            [create] = raw.xpath("//*[local-name()='make_household']/*[local-name()='case']")
            [name] = raw.xpath("//*[local-name()='bind' and contains(@nodeset, 'make_household/case/create/case_name')]")
            assert name.get("required") == ("true()" if required and stage == "source" else None)
            actions = ["create", "update"]
            if not required and stage == "source":
                actions.append("note")
            assert _actions(create) == actions
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                answers = {"/data/full_name": "Native case", "/data/age": "30"}
                run = _survey_run(core_runner, application["app"], current, answers)
            step = form_step(run)
            assert run["end"] == "submitted", step.get("processing", run)
            submitted, generated = unmarked_submission(run)
            [created] = [case for case in etree.fromstring(submitted).iter(f"{CASE}case")
                         if case.find(f"{CASE}create") is not None]
            assert _actions(created) == actions
            case_id = created.attrib["case_id"]
            receipt = operations.process_case_blocks(state, submitted)
            assert receipt.refusal is None and set(receipt.touched) == {case_id}, receipt
            server = receipt.touched[case_id].case
            cases = etree.fromstring(step["caseDb"].encode())
            [device] = [case for case in cases.xpath("case[@case_id]")
                        if generated.get(case.get("case_id"), case.get("case_id")) == case_id]
            assert server.type == device.get("case_type") == "household"
            assert server.name == device.findtext("case_name") == "Native case"
            assert server.case_json["head"] == device.findtext("head") == "Native case"
            assert "note" not in server.case_json and device.find("note") is None
            write_evidence(f"{variant}-{stage}", {
                "source": current.source, "worker": step, "server": server.case_json,
            })

        observe(form, "source")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
        reopened = operations.held_app(state, app_id).get_module(0).get_form(0)
        observe(reopened, "editor-save")
        changed = _republish_with_question_edit(state, editor_driver, app_id, reopened, variant)
        observe(changed, "nova-published")
