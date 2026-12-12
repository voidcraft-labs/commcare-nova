"""The same HQ survey in Web Apps and Android before and after two Nova publishes.

At the readers' 10:30 clock, Core's XPathCmpExpr.evalRaw orders now() and today() by the same day.
FunctionUtils.toNumeric reads a quoted date as a day but a quoted timestamp as NaN. XPathEqExpr.testEquality
compares a Date by its day string, even against text spelling that exact instant. Lowering these tests to
instant comparisons would switch the question a worker sees and change the values HQ receives.
"""

import pytest
from lxml import etree

from proof.core.client import DEFAULT_CLOCK
from proof.formplayer.test_case_list_moments import _stages
from proof.hq import operations
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session

MENU = "Visit timing"
QUESTION = "Visit today"
ANSWER = "Clinic"


def _source(title):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(title)
    for name, label, condition in (
        ("today_note", QUESTION, "now() = today()"),
        ("later_note", "Later visit", "now() > today()"),
    ):
        form.new_question(name, label, "string")
        [bind] = form._model.xpath("./*[local-name()='bind'][@nodeset=$path]", path=f"/data/{name}")
        bind.set("relevant", condition)
    for name, condition in (
        ("same_day", "now() <= today()"),
        ("after_date", "now() > '2020-01-01'"),
        ("after_timestamp", "now() > '2020-01-01T00:00:00.000Z'"),
        ("matches_timestamp", f"now() = '{DEFAULT_CLOCK}'"),
    ):
        form.new_question(name, None, None, calculate=f"if({condition}, 'yes', 'no')")
    return form.tostring(xml_declaration=True).decode()


def _survey_stages(project, driver):
    author = Authoring(project.unit, {}, project.document.id, driver, project.unit.operation)
    _pages.new_survey_module(author, project.app_id, name=MENU)
    form_id = ops.upload_form_source(author, project.app_id, 2, 0, _source, "visit timing")
    ops.builder_save(author, project.app_id, 2, 0)
    xmlns = operations.held_app(project.unit, project.app_id).get_form(form_id).xmlns
    for stage in _stages(project, author, "form"):
        current = operations.held_app(project.unit, project.app_id).get_form(form_id)
        assert current.xmlns == xmlns
        # Removing a visible question's condition or dropping a hidden question would give the same screen.
        source = etree.fromstring(current.source.encode())
        conditions = source.xpath("//*[local-name()='bind'][@relevant]/@nodeset")
        assert {"/data/today_note", "/data/later_note"} <= set(conditions)
        yield stage, xmlns
        if stage == "first":
            # Exercise the next read against what HQ retains after an editor save.
            ops.builder_save(author, project.app_id, 2, 0)


def _check_submission(instance, xmlns):
    root = etree.fromstring(instance)
    assert etree.QName(root).namespace == xmlns
    assert root.findtext("{*}today_note") == ANSWER
    assert not root.findtext("{*}later_note")
    assert root.findtext("{*}same_day") == "yes"
    assert root.findtext("{*}after_date") == "yes"
    assert root.findtext("{*}after_timestamp") == "no"
    assert root.findtext("{*}matches_timestamp") == "no"


@pytest.mark.reader("webapps")
def test_web_apps_keeps_form_comparisons(hq, editor_driver, formplayer_runner, formplayer_documents, evidence):
    with webapps_hq.authored_project(formplayer_documents["hq-empty-search"], "A") as project:
        for stage, xmlns in _survey_stages(project, editor_driver):
            with project.released(formplayer_runner, label=f"survey-{stage}") as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app(release.doc["name"]), *steps.choose(MENU),
                    *steps.click(steps.MENU_ROW, "Survey", visible=True, within=steps.WITHIN_MS),
                    *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", ANSWER), *steps.submit_form(),
                ])
                assert not run.page_errors and not run.dialogs, run
                [shown] = run.screens
                [response] = run.answered("submit-all")
                assert response.json()["status"] == "success", response.json()
                [received] = release.hq.submissions
                evidence(stage, {"screen": shown, "received": received.instance.decode()})
                assert [item["label"] for item in shown["form"]["questions"]] == [QUESTION], shown
                _check_submission(received.instance, xmlns)
