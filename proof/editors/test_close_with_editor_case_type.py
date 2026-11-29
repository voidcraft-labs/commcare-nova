"""A direct Save to Case close uses the selected case and keeps the editor label."""

from dataclasses import replace

from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.test_session import form_step
from proof.editors import compare, vellum
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases.new_app import BASE
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

CASE = "{http://commcarehq.org/case/transaction/v2}"
VELLUM = "{http://commcarehq.org/xforms/vellum}"


def test_saved_close_uses_the_selected_case_with_a_different_editor_label(hq, core_runner, editor_driver, tmp_path):
    configuration = replace(BASE.configuration, privileges={"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        registry.named_change("save_to_case_close_other_type")(author, app_id)
        form = operations.held_app(unit, app_id).modules[0].forms[1]
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
        source = etree.fromstring(saved.stored_source.encode())
        (block,) = [element for element in source.iter() if element.get(f"{VELLUM}role") == "SaveToCase"]
        assert block.get(f"{VELLUM}case_type") == "household"

        built = compare.build(unit, app_id, unit.record)
        assert not built.errors, built.errors
        selected_id = "selected-case"
        seeded = _case(selected_id, _create("case", "Selected record"))
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(seeded.encode()))
        with admitted(core_runner, arrange(built.files, tmp_path / "labeled-close")) as opened:
            assert opened["admitted"], opened["problems"]
            for clock, closes in (("2019-12-31T12:00:00Z", False), ("2026-01-01T12:00:00Z", True)):
                trace = core_runner.session(opened["app"], restore=etree.tostring(restore), clock=clock)
                (run,) = [
                    run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == form.xmlns
                ]
                assert run["end"] == "submitted", run
                body, _ = unmarked_submission(run)
                payload = etree.fromstring(body)
                (effect,) = payload.findall(f".//{{*}}again/{CASE}case")
                assert effect.get("case_id") == selected_id
                assert (effect.find(f"{CASE}close") is not None) is closes
                raw = operations.process_case_blocks(unit, _submission(seeded))
                assert raw.refusal is None
                received = operations.process_case_blocks(unit, body, cases=[raw.touched[selected_id].case])
                assert received.refusal is None
                record = received.touched[selected_id].case
                assert record.type == "case" and record.closed is closes
