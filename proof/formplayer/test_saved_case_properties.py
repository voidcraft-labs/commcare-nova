"""A saved case property and the case header stay separate through a later form."""

import json
import re
from dataclasses import replace

from lxml import etree

from proof.editors import vellum
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_hq_own_registration_alert import _hq
from proof.editors.test_save_to_case_type_expression import CASE, _publish_one_form_app, _source
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_local_archive import _first_form
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_questions import BASE
from proof.observe.casedata import CaseDatabase
from proof.observe.hqside import _patched

BLOCK = "/data/make_case/case"
SELECTED = "instance('commcaresession')/session/data/case_id"
ROW = f"instance('casedb')/casedb/case[@case_id = {SELECTED}]"


def _case_source(xmlns, items, *, follows=False):
    root = etree.fromstring(_source(xmlns, "'visit'").encode())
    model = root.find(".//{*}model")
    data = model.find("{*}instance/{*}data")
    save = data.find("{*}make_case")
    block = save.find(f"{{{CASE}}}case")
    block_path = BLOCK
    xforms = etree.QName(model).namespace

    def bind(path, **attributes):
        etree.SubElement(model, f"{{{xforms}}}bind", nodeset=path, **attributes)

    if follows:
        operations_path = "/data/nova_operations"
        guard_path = f"{operations_path}/if_status_open"
        block_path = f"{guard_path}/make_case/case"
        data.remove(save)
        operations_node = etree.SubElement(data, f"{{{xmlns}}}nova_operations")
        guard = etree.SubElement(operations_node, f"{{{xmlns}}}if_status_open")
        guard.append(save)
        body = root.find("{*}body")
        group = etree.SubElement(body, f"{{{xforms}}}group", ref=operations_path)
        etree.SubElement(group, f"{{{xforms}}}group", ref=guard_path)
        model.insert(1, etree.Element(f"{{{xforms}}}instance", id="commcaresession", src="jr://instance/session"))
        model.insert(1, etree.Element(f"{{{xforms}}}instance", id="casedb", src="jr://instance/casedb"))
        block.remove(block.find(f"{{{CASE}}}create"))
        for element in list(model):
            path = element.get("nodeset") or ""
            if path.startswith(f"{BLOCK}/create/") or element.get("ref") == f"{BLOCK}/@case_id":
                model.remove(element)
            elif path.startswith(f"{BLOCK}/"):
                element.set("nodeset", f"{block_path}{path[len(BLOCK):]}")
        bind(f"{block_path}/@case_id", calculate=SELECTED)
        bind(guard_path, relevant=f"{ROW}/status = '1' and {ROW}/@status = 'open'")
    update = etree.SubElement(block, f"{{{CASE}}}update")
    for property_name, value in items.items():
        etree.SubElement(update, f"{{{CASE}}}{property_name}")
        bind(f"{block_path}/update/{property_name}", calculate=value)
    return etree.tostring(root, encoding="unicode")


def test_worker_reads_saved_case_status_beside_the_lifecycle_after_publish(
    hq, formplayer_runner, editor_driver, evidence,
):
    from corehq.form_processor.models import CommCareCase

    configuration = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    base = replace(BASE, configuration=configuration, declaration=None)
    with hq_check(configuration) as (state, _):
        app_id = _publish_one_form_app(state)
        first = operations.held_app(state, app_id).modules[0].forms[0]
        _hq(state, "new_module", app_id, data=[
            ("name", "Visit records"), ("module_type", "case"), ("case_type", "visit"),
        ])
        menu = operations.held_app(state, app_id).modules[1]
        registration, followup = menu.forms
        _hq(state, "delete_form", app_id, menu.unique_id, registration.unique_id, data=[])
        _hq(state, "edit_module_detail_screens", app_id, menu.unique_id, data=[
            ("type", json.dumps("case")),
            ("short", json.dumps([{"header": {"en": "Name"}, "model": "case", "field": "name", "format": "plain"}])),
        ])
        for form, source in (
            (first, _case_source(first.xmlns, {
                "status": "1.0000000001",
                "last_modified": "date('2024-02-29')",
            })),
            (followup, _case_source(followup.xmlns, {
                "observed_status": f"{ROW}/status",
                "observed_lifecycle": f"{ROW}/@status",
                "observed_last_modified": f"{ROW}/last_modified",
            }, follows=True)),
        ):
            _patched(state, app_id, form.unique_id, source, "case property and lifecycle")
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal)

        def checked(stage):
            database = CaseDatabase("case-status-worker", "case-status-worker", (), ())
            with formplayer.serve(
                state, None, app_id, runner=formplayer_runner, database=database, label=stage,
            ) as served, served.run(stage):
                web = apps.web(formplayer_runner, served)
                screen = _first_form(web)
                prompt, = [node for node in screen["tree"] if node["type"] == "question"]
                created = web.submit(screen["session_id"], {prompt["ix"]: "Log visit"})
                assert created["status"] == "success", created
                original, = served.hq.submissions
                block, = etree.fromstring(original.instance).findall(f".//{{{CASE}}}case")
                case_id = block.attrib["case_id"]
                case = CommCareCase.objects.get_case(case_id, served.domain)
                assert not case.closed
                assert case.case_json["status"] == "1"
                assert case.case_json["last_modified"] == "2024-02-29"

                selections = ["1"]
                for _ in range(3):
                    followup_screen = web.navigate(selections)
                    kind = screen_kind(followup_screen)
                    if kind == "entities":
                        assert any(row["id"] == case_id for row in followup_screen["entities"]), followup_screen
                        selections.append(case_id)
                    elif kind == "commands":
                        selections.append("0")
                    else:
                        break
                assert screen_kind(followup_screen) == "form", followup_screen
                followup_prompt, = [node for node in followup_screen["tree"] if node["type"] == "question"]
                if stage == "reopened":
                    assert followup_prompt["caption"] == "Review the saved case status"
                result = web.submit(followup_screen["session_id"], {followup_prompt["ix"]: "Review visit"})
                evidence(stage, {"created": original.instance.decode(), "followup": result,
                                 "submissions": [item.instance.decode() for item in served.hq.submissions]})
                assert result["status"] == "success", result
                case.refresh_from_db()
                assert not case.closed
                assert case.case_json["observed_status"] == "1"
                assert case.case_json["observed_lifecycle"] == "open"
                assert case.case_json["observed_last_modified"] != "2024-02-29"
                assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", case.case_json["observed_last_modified"])

        checked("source")
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        label = "Review the saved case status"
        later_review = republish_linked_form(
            author, base, app_id, 1, 0, "/data/selection", "saved-case-property-guard",
            first_edit=(label, {"label": {"parts": [{"kind": "text", "text": label}]}}),
            capture_source=lambda bundle: evidence("signed-case-property-guard-source", bundle),
        )
        checked("reopened")
        later_review()
