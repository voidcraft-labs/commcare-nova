"""Observe a Basic write when an authored create can reuse the selected case ID."""

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.test_session import form_step
from proof.editors import compare
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_worker_condition import _initial as worker_record
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_case_management import BASE
from proof.matrix.variants.questions import _block
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

CASE = "{http://commcarehq.org/case/transaction/v2}"
VELLUM = "http://commcarehq.org/xforms/vellum"
CREATED_ID = "alias-proof-visit"


def _append_create(root, _form):
    [data] = root.xpath("//*[local-name()='instance'][1]/*[local-name()='data']")
    [model] = root.xpath("//*[local-name()='model']")
    [body] = root.xpath("//*[local-name()='body']")
    xmlns = etree.QName(data).namespace
    xf = etree.QName(model).namespace
    block, binds = _block(
        "visit", "visit", "<create><case_type/><case_name/><owner_id/></create>",
        f"'{CREATED_ID}'",
        [("create/case_type", 'calculate="\'visit\'"'),
         ("create/case_name", 'calculate="\'Authored visit\'"'),
         ("create/owner_id", 'calculate="/data/meta/userID"')],
    )
    data.insert(0, etree.fromstring(
        f'<nova_operations xmlns="{xmlns}" xmlns:vellum="{VELLUM}">{block}</nova_operations>'.encode(),
    ))
    for bind in etree.fromstring(f'<binds xmlns="{xf}">{binds}</binds>'.encode()):
        if bind.get("nodeset").endswith("/@case_id"):
            etree.SubElement(model, f"{{{xf}}}setvalue", {
                "ref": bind.get("nodeset"), "event": "xforms-ready", "value": bind.get("calculate"),
            })
        else:
            model.append(bind)
    etree.SubElement(body, f"{{{xf}}}group", ref="/data/nova_operations")


@pytest.mark.parametrize("aliases", [False, True], ids=["distinct", "same-id"])
def test_basic_write_can_follow_an_authored_create_of_a_different_type(
    hq, core_runner, editor_driver, tmp_path, aliases,
):
    from dataclasses import replace

    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        for position in BASE.vellum:
            ops.builder_save(author, app_id, *position)
        ops.set_form_source(author, app_id, 0, 1, _append_create, what="open a visit before saving the selected household")
        saved = ops.builder_save(author, app_id, 0, 1)
        assert saved.saved and not saved.form_errors and not saved.page_errors, saved
        selected_id = CREATED_ID if aliases else "alias-proof-household"
        seed = _case(selected_id, _create("household", "Selected household").replace("u-1", "test_uuid")
                     + "<update><members>2</members><keep_me>preserved</keep_me></update>")
        seeds = (seed, worker_record())
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.extend(etree.fromstring(block.encode()) for block in seeds)

        def observe(stage):
            form = operations.held_app(state, app_id).get_module(0).get_form(1)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/members": "7", "/data/visit_note": "Independent worker note",
                }, restore=etree.tostring(restore))
            assert run["end"] == "submitted", run
            payload, _ = unmarked_submission(run)
            blocks = list(etree.fromstring(payload).iter(f"{CASE}case"))
            [created] = [block for block in blocks if block.find(f"{CASE}create") is not None]
            [updated] = [block for block in blocks if block.find(f"{CASE}update/{CASE}members") is not None]
            assert created.get("case_id") == CREATED_ID and updated.get("case_id") == selected_id
            assert blocks.index(created) < blocks.index(updated)
            seeded = operations.process_case_blocks(state, _submission(*seeds))
            assert seeded.refusal is None
            applied = operations.process_case_blocks(state, payload, cases=[row.case for row in seeded.touched.values()])
            assert applied.refusal is None
            selected = applied.touched[selected_id].case
            created_case = applied.touched[CREATED_ID].case
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            [device_row] = device.xpath("case[@case_id=$selected]", selected=selected_id)
            assert selected.type == device_row.get("case_type") == ("visit" if aliases else "household")
            assert selected.case_json["members"] == device_row.findtext("members") == "7"
            assert selected.case_json["keep_me"] == device_row.findtext("keep_me") == "preserved"
            assert created_case.type == "visit" and created_case.name == "Authored visit"
            [worker] = [row.case for key, row in applied.touched.items() if key not in {CREATED_ID, selected_id}]
            assert worker.case_json["last_visit_note"] == "Independent worker note"
            assert worker.case_json["visits"] == "before"
            write_evidence(f"create-beside-selected-write-alias-{aliases}-{stage}", {
                "createdId": CREATED_ID, "selectedId": selected_id,
                "selectedType": selected.type, "selectedData": selected.case_json,
            })

        observe("source")
        review_hq_edit = republish_linked_form(
            author, BASE, app_id, 0, 1, "/data/members", f"selected-create-{aliases}",
            capture_source=lambda source: write_evidence(f"selected-create-{aliases}-reader-source", source),
        )
        observe("nova-reopened")
        review_hq_edit()
