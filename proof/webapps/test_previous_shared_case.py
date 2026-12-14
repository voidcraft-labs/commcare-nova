"""Web Apps shows an empty visit list after rejecting a clinic or a visit just filtered out.

MenuSessionFactory.java::rebuildSessionFromFrame stops at the rejected
choice before EntityScreen.java::initListSubScreen gets the full rows.
HQ's router.js::renderResponse draws the submission's nextScreen directly.
menus/collections.js::parse keeps its selections, so pressing Search with
the box empty (menus/views.js::caseListSearch) asks for that same list.
Check what a worker sees on both sides of the click and which case each
shared form actually updates.
"""

from dataclasses import replace

from proof.formplayer import test_previous_shared_case as previous
from proof.formplayer import test_shared_entry_carried_case as carried
from proof.formplayer.hq import serve
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.webapps import steps
from proof.webapps.session import Session

VISIT_LIST = ["1"]


def _search_and_record(visit, form, answer):
    return [
        steps.SCREEN,
        {"mark": True},
        *steps.click("#case-list-search-button", visible=True, within=steps.WITHIN_MS, or_skip_to="end"),
        {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
        *steps.arrive(VISIT_LIST, form=False), steps.SCREEN,
        *steps.click(f"#menu-region [id='row-{visit}']", within=steps.WITHIN_MS, or_skip_to="end"),
        *steps.click(steps.CONTINUE, visible=True), *steps.arrive([*VISIT_LIST, visit], form=False), steps.SCREEN,
        *steps.choose(form), *steps.arrive(form=True),
        *steps.answer("0", answer), *steps.submit_and_land(),
    ]


def test_search_reloads_the_shared_visit_list_after_a_link_and_previous(
    hq, formplayer_runner, editor_driver, evidence,
):
    from corehq.form_processor.models import CommCareCase

    database = carried._database()
    database = replace(database, cases=tuple(
        replace(case, properties=(("note", "Open"),)) if case.case_type == "visit" else case
        for case in database.cases
    ))
    with hq_check(carried.BASE.configuration) as (state, _):
        app_id = previous._author(state)
        app = operations.held_app(state, app_id)
        mixed = app.get_module(2)
        opening_xmlns = mixed.get_form(0).xmlns
        note_xmlns = app.get_module(1).get_form(0).xmlns
        with (
            serve(state, None, app_id, runner=formplayer_runner, database=database) as release,
            release.run("previous-shared-visit"),
        ):
            run = Session(release, editor_driver)._run([
                *steps.open_app(app.name), *steps.choose(mixed.name["en"]), *steps.arrive(["2"]), steps.SCREEN,
                *steps.select_case(carried.CLINIC), *steps.arrive(["2", carried.CLINIC]),
                *steps.choose(carried.START), *steps.arrive(form=True),
                *steps.answer("0", "Ready"), *steps.submit_and_land(),
                *_search_and_record(carried.VISIT, previous.FIRST, "Seen"),
                *_search_and_record(carried.OTHER, previous.SECOND, "Reviewed"),
                {"label": "end"},
            ], release.acting, deadline=180)
            answers = [exchange.json() for exchange in run.answered("submit-all")]
            searches = []
            for exchange in run.answered("navigate_menu"):
                request = exchange.request_json()
                if request.get("selections") == VISIT_LIST:
                    searches.append({
                        "search": request.get("search_text"),
                        "ids": [row["id"] for row in exchange.json()["entities"]],
                    })
            sent = [receipt.instance for receipt in release.hq.submissions]
            saved = {}
            for key in sorted(carried.MIXED):
                case = CommCareCase.objects.get_case(key, release.domain)
                saved[key] = (case.case_json.get("opening_note"), case.case_json.get("note"))
            evidence("previous-shared-visit", {
                "screens": run.screens, "answers": answers, "searches": searches,
                "sent": [xml.decode() for xml in sent], "saved": saved,
            })

    assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
    assert [answer["status"] for answer in answers] == ["success"] * 3, answers
    before, linked, both, first_menu, returned, remaining, second_menu = run.screens
    assert {row["id"] for row in before["list"]["rows"]} == {f"row-{key}" for key in carried.MIXED}
    for answer, landing in zip(answers[:2], (linked, returned), strict=True):
        screen = answer["nextScreen"]
        assert screen_kind(screen) == "entities" and screen["entities"] == [], screen
        assert screen["selections"] == landing["route"]["selections"] == VISIT_LIST, landing
        assert landing["list"]["rows"] == [] and landing["list"]["empty"]["visible"], landing
    for listing, search, expected in zip((both, remaining), searches, (carried.VISITS, {carried.OTHER}), strict=True):
        ids = search["ids"]
        assert search["search"] == "" and sorted(ids) == sorted(expected), search
        assert [row["id"] for row in listing["list"]["rows"]] == [f"row-{key}" for key in ids], listing
    for menu in (first_menu, second_menu):
        assert [item["text"] for item in menu["commands"]] == [previous.FIRST, previous.SECOND], menu
    opening, first, second = sent
    assert carried._submission(opening, opening_xmlns, "opening_note", "Ready")[0] == carried.CLINIC
    assert carried._submission(first, note_xmlns, "note", "Seen")[0] == carried.VISIT
    assert carried._submission(second, note_xmlns, "note", "Reviewed")[0] == carried.OTHER
    assert saved == {carried.CLINIC: ("Ready", None), carried.VISIT: (None, "Seen"), carried.OTHER: (None, "Reviewed")}
