"""An HQ follow-up reads properties that no case action or list declares.

Core evaluates the question's relevance before the following calculations.
In the predicate, XPathLazyNodeset.unpack resolves the bare flag as a scalar.
DataInstance.resolveReference asks for child zero even when none exists, so
StorageBackedChildElement.getChild adds a blank child to the cached case.
The later count sees it. For backup_flag, only the count reads the key and
EvaluationContext.loadReferencesChildren uses its original multiplicity.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.formplayer.test_case_list_moments import _stages
from proof.hq import operations
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_expressions import declare_instances
from proof.observe import casedata
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session

VISITS = {"flagged": ("yes", True), "unflagged": ("no", False), "missing": (None, False)}
NOTE = "Visit note"
REVISED = "Note for this visit"
ACTION = "Reason for follow-up"
ANSWERS = {"/data/visit_note": "Reached home", "/data/reason": "Call tomorrow"}


def _source(title):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    rows = "instance('casedb')/casedb/case"
    selected = "instance('commcaresession')/session/data/case_id"
    patient = f"{rows}[@case_id = {selected}][@status = 'open']"
    form = XFormBuilder(title)
    form.new_question("visit_note", NOTE)
    # Keep this calculation distinct from flags. In a serialized form the
    # display condition runs first even for a calculation above its question.
    form.new_question("early_count", None, None, calculate=f"count({patient}/flag) + 0")
    form.new_question("reason", ACTION)
    [bind] = form._model.xpath("./*[local-name()='bind'][@nodeset='/data/reason']")
    bind.set("relevant", f"count({rows}[{selected} = (@case_id)][flag = 'yes']) > 0")
    form.new_question("flags", None, None, calculate=f"count({patient}/flag)")
    form.new_question("backup_flags", None, None, calculate=f"count({patient}/backup_flag)")
    # Read the value after both counts. join expands the nodes without a bare scalar read.
    form.new_question("observed", None, None, calculate=f"concat('flag=', join('', {patient}/flag))")
    form.new_question("amber", None, None, calculate=f"count({rows}[('other') = (@case_type)][shade = 'amber'])")
    declare_instances(form, [("casedb", "jr://instance/casedb"), ("commcaresession", "jr://instance/session")])
    return form.tostring(xml_declaration=True).decode()


def _web_apps(config):
    return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})


def _database(document):
    seed = casedata.document_case_database(document)
    patient = next(case for case in seed.cases if case.case_type == "patient")
    # Three amber patients pass the date filter. Two of the three other cases are amber.
    common = (("dob", "2002-01-01"), ("visits", "1"), ("shade", "amber"))
    other = replace(patient, case_type="other")
    return replace(seed, cases=(
        replace(patient, case_id="flagged", name="Ash", properties=(*common, ("flag", "yes"), ("backup_flag", "yes"))),
        replace(patient, case_id="unflagged", name="Birch", properties=(*common, ("flag", "no"), ("backup_flag", "no"))),
        replace(patient, case_id="missing", name="Cedar", properties=common),
        replace(other, case_id="east", name="East", properties=(("shade", "amber"), ("flag", "yes"))),
        replace(other, case_id="west", name="West", properties=(("shade", "blue"),)),
        replace(other, case_id="south", name="South", properties=(("shade", "amber"),)),
    ))


def _visits(project, driver):
    unit, app_id = project.unit, project.app_id
    author = Authoring(unit, {}, project.document.id, driver, unit.operation)
    _pages.turn_web_apps_on(author, app_id)
    # Keep the other type known to the app while limiting the device's walks to the Patients menu.
    _pages.save_module_attributes(
        author, app_id, 1, [("case_type", "other"), ("module_filter", "false()")], "other cases",
    )
    _pages.save_module_attributes(author, app_id, 2, [("module_filter", "false()")], "hide visits due")
    form_id = ops.upload_form_source(author, app_id, 0, 1, _source, "scoped case queries")
    ops.builder_save(author, app_id, 0, 1)
    _pages.save_case_actions(author, app_id, 0, 1, updates={"visit_note": "/data/visit_note"})
    xmlns = operations.held_app(unit, app_id).get_form(form_id).xmlns
    for stage in _stages(project, author, "scoped-case-query"):
        form = operations.held_app(unit, app_id).get_module(0).get_form(1)
        assert (form.unique_id, form.xmlns) == (form_id, xmlns)
        yield stage, xmlns, REVISED if stage == "later" else NOTE
        if stage == "first":
            # The next release must include this HQ edit alongside Nova's menu rename.
            ops.builder_save(author, app_id, 0, 1, edit={
                "way": "builder-model", "path": "/data/visit_note", "label": REVISED,
            })
            yield "reopened", xmlns, REVISED


def _check_submission(root, xmlns, database):
    assert etree.QName(root).namespace == xmlns
    [case] = root.findall("{http://commcarehq.org/case/transaction/v2}case")
    case_id = case.get("case_id")
    flag, shown = VISITS[case_id]
    [selected] = [row for row in database.cases if row.case_id == case_id]
    properties = dict(selected.properties)
    assert properties.get("flag") == properties.get("backup_flag") == flag
    assert root.findtext("{*}visit_note") == case.findtext("{*}update/{*}visit_note") == ANSWERS["/data/visit_note"]
    assert (root.findtext("{*}reason") or "") == (ANSWERS["/data/reason"] if shown else "")
    assert root.findtext("{*}early_count") == "1"
    assert root.findtext("{*}flags") == "1"
    assert root.findtext("{*}backup_flags") == ("1" if "backup_flag" in properties else "0")
    assert root.findtext("{*}observed") == f"flag={properties.get('flag', '')}"
    assert root.findtext("{*}amber") == "2"
    return case_id


@pytest.mark.reader("webapps")
def test_web_apps_keeps_selected_and_typed_case_reads(
    hq, editor_driver, formplayer_runner, formplayer_documents, evidence,
):
    document = formplayer_documents["hq-case-lists"]
    database = _database(document)
    with webapps_hq.authored_project(document, "A", configure=_web_apps) as project:
        for stage, xmlns, note in _visits(project, editor_driver):
            with project.released(formplayer_runner, label=stage, database=database) as release:
                menu = "Reviewed" if stage == "later" else "Patients"
                for case_id, (_, shown) in VISITS.items():
                    before = len(release.hq.submissions)
                    run = Session(release, editor_driver).run([
                        *steps.open_app(release.doc["name"]), *steps.choose(menu), *steps.arrive(any_screen=True),
                        *steps.choose("Followup Form"), *steps.arrive(any_screen=True), *steps.select_case(case_id),
                        *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", ANSWERS["/data/visit_note"]),
                        *(steps.answer("1", ANSWERS["/data/reason"]) if shown else []), *steps.submit_form(),
                    ], name=case_id)
                    assert not run.page_errors and not run.dialogs, run
                    [screen] = run.screens
                    [response] = run.answered("submit-all")
                    assert response.json()["status"] == "success", response.json()
                    [received] = release.hq.submissions[before:]
                    evidence(f"{stage}-{case_id}", {"screen": screen, "received": received.instance.decode()})
                    assert [q["label"] for q in screen["form"]["questions"]] == ([note, ACTION] if shown else [note])
                    assert _check_submission(etree.fromstring(received.instance), xmlns, database) == case_id
