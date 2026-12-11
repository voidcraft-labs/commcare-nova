"""Where Web Apps lands a worker who registers from a search that found nothing (``no-matches-basic``).

The journey: Patients searches first and inline, with one prompt ``patient_name``; a search that finds nothing
offers the list's one action, "Register patient", whose form names the new case; that list returns to the case
list after the form (``post_form_workflow`` ``case_list``). HQ's build of that return is a stack frame of the menu
and its search, the search's query keyed to the created case (``workflow.py::CaseListFormWorkflow``,
``WorkflowQueryMeta.to_stack_datum``), which Formplayer rebuilds by asking HQ's case fixture for it
(``MenuSessionFactory.rebuildSessionFromFrame``). HQ answers with the created case, and Formplayer still answers the
submission with the case list and no row: ``proof/formplayer/test_search.py`` holds that, and holds the same landing
for the journey made on HQ's own pages (``hq-empty-search``).

Contract: after Submit, the client stands on Patients' case list, which lists no row and still offers "Register
patient", and HQ's receiver holds the case under the name the worker gave. Plausible failures: a landing on the
form, on the home screen or on a list showing the created case, each of which would make Preview's Web Apps landing
(``lib/preview``) a claim about something the worker never sees.
"""

from __future__ import annotations

import pytest
from lxml import etree

from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session

DOCUMENT = "no-matches-basic"
SEARCHED = "Empty search patient"
GIVEN = "Name on the case"
# The form's one question, "Name", by the index the client writes for it.
NAME = "0"


def test_web_apps_lands_on_the_empty_list_after_registering_from_an_empty_search(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    with webapps_hq.project(webapps_documents[DOCUMENT]) as project:
        with project.released(formplayer_runner) as release:
            session = Session(release, editor_driver)
            run = session.run(
                [
                    *steps.open_app(release.doc["name"]),
                    *steps.choose("Patients"),
                    *steps.type_prompt(0, SEARCHED),
                    *steps.run_search(),
                    steps.SCREEN,
                    *steps.click(steps.LIST_ACTION, "Register patient"),
                    *steps.answer(NAME, GIVEN),
                    steps.SCREEN,
                    *steps.submit_and_land(),
                    steps.SCREEN,
                ]
            )
            received = list(session.hq.submissions)
    searched, form, landed = run.screens
    evidence("empty-search-registration", {"searched": searched, "form": form, "landed": landed})
    assert run.page_errors == []
    assert form.get("form", {}).get("title") == "Register patient", form
    case_ns = "{http://commcarehq.org/case/transaction/v2}"
    (receipt,) = received
    (created,) = etree.fromstring(receipt.instance).findall(f"{case_ns}case")
    assert created.findtext(f"{case_ns}create/{case_ns}case_name") == GIVEN
    assert landed.get("form") is None, landed
    assert landed.get("list") is not None, landed
    assert landed["list"].get("rows") == [], landed

@pytest.mark.parametrize("read", ["records", "answer"])
def test_web_apps_reopens_search_when_the_worker_visits_the_new_patient(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, read,
):
    from proof.formplayer.test_search import _author_visit_after_registration

    document = webapps_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, read)
        with project.released(formplayer_runner) as release:
            session = Session(release, editor_driver)
            run = session.run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Patients"),
                *steps.type_prompt(0, SEARCHED),
                *steps.run_search(),
                *steps.list_action("Register patient"),
                *steps.answer(NAME, GIVEN),
                *steps.submit_and_land(),
                steps.SCREEN,
                *steps.choose("Visit"),
                steps.SCREEN,
            ])
            received = list(session.hq.submissions)
            queries = [r.url_name for r in session.hq.exchanges
                       if r.url_name in ("remote_search", "app_aware_remote_search", "case_fixture")]
    returned, opened = run.screens
    evidence("registered-patient-followup", {"return": returned, "opened": opened, "queries": queries})
    assert not run.page_errors
    (receipt,) = received
    assert etree.fromstring(receipt.instance).findtext(".//{*}create/{*}case_name") == GIVEN
    assert queries == ["app_aware_remote_search", "case_fixture", "app_aware_remote_search"], queries
    if read == "answer":
        assert opened.get("form") is None, opened
    else:
        form = opened["form"]
        assert form["title"] == "Visit", opened
        (note,) = [question for question in form["questions"] if question["label"] == "Note"]
        assert note["answer"] == "4", note


def test_web_apps_opens_no_visit_where_the_starting_search_lacks_the_new_patient(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """The Web Apps client over the same journey as ``proof/formplayer/test_search.py::
    test_the_visit_after_registration_fails_where_the_starting_search_lacks_the_new_case``: the Search screen starts
    with a name the registered patient does not hold. Contract: choosing Visit runs that search, opens no form and
    shows Formplayer's "Could not select case" to the worker."""
    from proof.formplayer.test_search import STARTING_NAME, _author_visit_after_registration

    document = webapps_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, "records", starting_name=STARTING_NAME)
        with project.released(formplayer_runner) as release:
            session = Session(release, editor_driver)
            run = session.run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Patients"),
                *steps.type_prompt(0, SEARCHED),
                *steps.run_search(),
                *steps.list_action("Register patient"),
                *steps.answer(NAME, GIVEN),
                *steps.submit_and_land(),
                steps.SCREEN,
                *steps.choose("Visit"),
                steps.SCREEN,
            ])
            received = list(session.hq.submissions)
            queries = [r.url_name for r in session.hq.exchanges
                       if r.url_name in ("remote_search", "app_aware_remote_search", "case_fixture")]
    returned, opened = run.screens
    evidence("registered-patient-missing", {"return": returned, "opened": opened, "queries": queries})
    assert not run.page_errors
    (receipt,) = received
    case_id = etree.fromstring(receipt.instance).find(".//{*}case").attrib["case_id"]
    assert queries == ["app_aware_remote_search", "case_fixture", "app_aware_remote_search"], queries
    assert opened.get("form") is None, opened
    assert any(f"Could not select case {case_id}" in alert for alert in opened["alerts"]), opened


def test_web_apps_opens_the_registration_reading_the_search_only_from_the_empty_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """The Web Apps client over ``proof/formplayer/test_search.py::
    test_a_registration_reading_the_search_opens_only_from_the_empty_search``: Register patient starts its Name from
    Patients' Search answer and is listed on its own menu too. Contract: offered from the empty results, the form
    opens with Name holding the answer; chosen from its own menu, it opens no form and the worker sees Formplayer's
    refusal of the read."""
    from proof.formplayer.test_search import _author_registration_reading_the_search

    document = webapps_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_registration_reading_the_search(project, editor_driver, document)
        with project.released(formplayer_runner) as release:
            offered_run = Session(release, editor_driver).run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Patients"),
                *steps.type_prompt(0, SEARCHED),
                *steps.run_search(),
                *steps.list_action("Register patient"),
                steps.SCREEN,
            ])
            direct_run = Session(release, editor_driver).run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Register patient"),
                *steps.choose("Register patient"),
                steps.SCREEN,
            ])
    (offered,) = offered_run.screens
    (direct,) = direct_run.screens
    evidence("registration-reading-search", {"offered": offered, "direct": direct})
    assert not offered_run.page_errors and not direct_run.page_errors
    form = offered.get("form") or {}
    assert form.get("title") == "Register patient", offered
    assert [question.get("answer") for question in form.get("questions", [])] == [SEARCHED], offered
    assert direct.get("form") is None, direct
    assert any("search-input:results:inline" in alert and "has not been loaded" in alert
               for alert in direct.get("alerts", [])), direct
