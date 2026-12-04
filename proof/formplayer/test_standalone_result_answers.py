"""The native Results list displays the submitted date and preserves its case selection."""

from dataclasses import replace

from proof.editors import pages
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.formplayer import apps
from proof.formplayer.hq import serve
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists, search
from proof.matrix.bases.case_lists import one_question_source
from proof.observe import casedata


PROMPT = "dob"
VALUE = "2025-04-06"
FIELD = f"string(instance('search-input:results')/input/field[@name = '{PROMPT}'])"
VISIT_NOTE = "/data/visit_note"


def test_hq_date_answer_survives_in_the_standalone_results_and_in_the_same_app(
    hq, editor_driver, formplayer_runner, evidence,
):
    from corehq.form_processor.models import CommCareCase

    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE"},
        case_search_enabled=True,
    )
    case_ids = ("birth-before", "birth-after")
    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
        casedata.CaseRecord(
            case_id, "patient", name, casedata.USER_ID, stamp, stamp, None,
            (("dob", day), ("visit_note", "Before visit")),
        )
        for case_id, name, day in zip(case_ids, ("Jeanne", "Mina"), ("2003-05-17", "2011-12-01"))
    ))
    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, "standalone-results-date-answer", editor_driver, unit.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Patient visits")
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_case_module(author, app_id, name="Patients", case_type="patient")
        _pages.delete_form(author, app_id, 0, 0)
        ops.upload_form_source(
            author, app_id, 0, 0, one_question_source("visit_note", "How did the visit go?"), "visit-note",
        )
        _pages.save_case_actions(author, app_id, 0, 0, updates={"visit_note": VISIT_NOTE})
        _pages.save_case_list(author, app_id, 0, columns=[
            _pages.column("name", "Patient"),
            {**_pages.column(FIELD, "Date entered in Search"), "useXpathExpression": True},
        ])
        search.save_search(author, app_id, 0, auto_launch=True, fields=[
            search.field(PROMPT, "Date of birth", appearance="date", exclude=True),
        ])
        module = operations.held_app(unit, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts

        def observe(stage):
            with serve(unit, None, app_id, runner=formplayer_runner, database=database, label=stage) as served:
                with served.run(f"search-date-{stage}"):
                    web = apps.web(formplayer_runner, served)
                    query = web.navigate(["0"])
                    assert screen_kind(query) == "query", query
                    query_data = {query["queryKey"]: {"inputs": {PROMPT: VALUE}, "execute": True}}
                    results = web.navigate(["0"], query_data=query_data)
                    assert screen_kind(results) == "entities", results
                    assert "Date entered in Search" in results["headers"], results
                    column = results["headers"].index("Date entered in Search")
                    assert {row["id"]: row["data"][column] for row in results["entities"]} == {
                        case_id: VALUE for case_id in case_ids
                    }, results
                    form = web.navigate([*map(str, results["selections"]), case_ids[1]], query_data=query_data)
                    if screen_kind(form) == "commands":
                        assert len(form["commands"]) == 1, form
                        form = web.navigate([*form["selections"], "0"], query_data=query_data)
                    assert screen_kind(form) == "form", form
                    [question] = [item for item in form["tree"] if item["type"] == "question"]
                    if stage == "same-app-reopened":
                        assert question["caption"] == "Record the visit for the linked case"
                    response = web.submit(form["session_id"], {question["ix"]: "Verified the visit"})
                    assert response["status"] == "success", response
                    assert {
                        case_id: CommCareCase.objects.get_case(case_id, served.domain).case_json["visit_note"]
                        for case_id in case_ids
                    } == {case_ids[0]: "Before visit", case_ids[1]: "Verified the visit"}
                    evidence(stage, {"app": app_id, "header": results["headers"], "rows": results["entities"]})

        observe("hq-source")
        later_review = republish_linked_form(
            author, replace(case_lists.BASE, configuration=config), app_id, 0, 0, VISIT_NOTE,
            "standalone-results-date-answer",
            capture_source=lambda source: evidence("reader-source", source),
        )
        observe("same-app-reopened")
        later_review()
