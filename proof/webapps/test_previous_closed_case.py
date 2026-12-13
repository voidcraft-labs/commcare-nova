"""Previous shows an empty list until Web Apps asks for the tickets again.

FormSubmissionHelper.java::processFormXml applies the close before
MenuSessionFactory.java::rebuildSessionFromFrame checks the saved ID.
Rejecting it leaves a partially initialized screen. EntityScreen.java::
initListSubScreen gives that screen no rows. A fresh request for the same
selection uses MenuSessionRunnerService.java::advanceSessionWithSelections,
which fully initializes the last screen.
"""

from lxml import etree

from proof.formplayer import previous_closed_case as tickets
from proof.formplayer.walk import screen_kind
from proof.webapps import steps
from proof.webapps.session import Session


def test_previous_shows_an_empty_list_until_the_worker_searches(hq, formplayer_runner, editor_driver, evidence):
    from corehq.form_processor.models import CommCareCase

    with tickets.tickets(formplayer_runner) as release, release.run("previous-closed-ticket"):
        run = Session(release, editor_driver)._run([
            *steps.open_app(tickets.APP), *steps.choose(tickets.MENU), steps.SCREEN,
            *steps.select_case(tickets.FIRST), steps.SCREEN,
            *steps.choose(tickets.CLOSE), *steps.arrive(form=True),
            *steps.answer("0", "Resolved"), *steps.submit_and_land(), steps.SCREEN,
            # Both names match. The current breadcrumb then clears the search
            # and asks for the very same list without any search text.
            {"mark": True}, *steps.search_list("Ticket"),
            {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
            *steps.arrive(["0"], form=False), steps.SCREEN,
            {"mark": True}, *steps.click(steps.BREADCRUMB + '[aria-current="page"]', visible=True),
            {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
            *steps.arrive(["0"], form=False), steps.SCREEN,
            *steps.click(f"#menu-region [id='row-{tickets.OTHER}']", within=steps.WITHIN_MS, or_skip_to="end"),
            *steps.click(steps.CONTINUE), steps.SCREEN,
            *steps.choose(tickets.INSPECT), *steps.arrive(form=True),
            *steps.answer("0", "Checked"), *steps.submit_and_land(), {"label": "end"},
        ], release.acting, deadline=180)
        answers = [exchange.json() for exchange in run.answered("submit-all")]
        lists = [
            {"search": exchange.request_json().get("search_text"),
             "ids": [entity["id"] for entity in exchange.json()["entities"]]}
            for exchange in run.answered("navigate_menu")
            if exchange.request_json().get("selections") == ["0"]
        ]
        sent = [receipt.instance for receipt in release.hq.submissions]
        saved = {}
        for key in (tickets.FIRST, tickets.OTHER):
            case = CommCareCase.objects.get_case(key, release.domain)
            saved[key] = (case.closed, case.case_json.get("note"))
        evidence("previous-closed-ticket", {
            "screens": run.screens, "lists": lists, "answers": answers,
            "sent": [xml.decode() for xml in sent], "saved": saved,
        })
    assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
    assert [answer["status"] for answer in answers] == ["success", "success"], answers
    landing = answers[0]["nextScreen"]
    assert screen_kind(landing) == "entities" and landing["selections"] == ["0"] and landing["entities"] == [], landing
    before, first_menu, returned, searched, refreshed, second_menu = run.screens
    assert {row["id"] for row in before["list"]["rows"]} == {f"row-{tickets.FIRST}", f"row-{tickets.OTHER}"}
    assert returned["list"]["rows"] == [] and returned["list"]["empty"]["visible"], returned
    assert lists[-2:] == [
        {"search": "Ticket", "ids": [tickets.OTHER]},
        {"search": None, "ids": [tickets.OTHER]},
    ], lists
    for screen in (searched, refreshed):
        assert [row["id"] for row in screen["list"]["rows"]] == [f"row-{tickets.OTHER}"], screen
    for menu in (first_menu, second_menu):
        assert [item["text"] for item in menu["commands"]] == [tickets.CLOSE, tickets.INSPECT], menu
    closed, inspected = sent
    assert tickets.written_note(closed, tickets.FIRST, closed=True) == "Resolved"
    assert tickets.written_note(inspected, tickets.OTHER, closed=False) == "Checked"
    assert saved == {tickets.FIRST: (True, "Resolved"), tickets.OTHER: (False, "Checked")}


def test_pending_link_ends_after_the_intervening_survey(hq, formplayer_runner, editor_driver, evidence):
    """MenuSessionFactory.rebuildSessionFromFrame resets the session using only the top frame.

    A retained review would ask for a replacement ticket after the report. A direct link to the same
    review must still open it with the chosen open ticket.
    """
    from corehq.form_processor.models import CommCareCase

    with tickets.tickets(formplayer_runner, link_reports=True) as release:
        for ticket, source, destination in (
            (tickets.FIRST, tickets.CLOSE, tickets.REPORT),
            (tickets.OTHER, tickets.INSPECT, tickets.REVIEW),
        ):
            closed = source == tickets.CLOSE
            label = "pending-ticket-link" if closed else "direct-ticket-link"
            with release.run(label):
                start = len(release.hq.submissions)
                run = Session(release, editor_driver)._run([
                    *steps.open_app(tickets.APP), *steps.choose(tickets.MENU), *steps.select_case(ticket),
                    *steps.choose(source), *steps.arrive(form=True),
                    *steps.answer("0", "Checked"), *steps.submit_and_land(), steps.SCREEN,
                    *steps.answer("0", "Recorded"), *steps.submit_and_land(), steps.SCREEN,
                ], release.acting, deadline=180)
                answers = [exchange.json() for exchange in run.answered("submit-all")]
                sent = [receipt.instance for receipt in release.hq.submissions[start:]]
                saved = {}
                for key in (tickets.FIRST, tickets.OTHER):
                    case = CommCareCase.objects.get_case(key, release.domain)
                    saved[key] = (case.closed, case.case_json.get("note"), case.case_json.get("review"))
                evidence(label, {
                    "screens": run.screens, "answers": answers, "sent": [xml.decode() for xml in sent], "saved": saved,
                })
            assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
            assert [answer["status"] for answer in answers] == ["success", "success"], answers
            linked, returned = run.screens
            assert linked["form"]["title"] == destination, linked
            assert answers[1]["nextScreen"] is None, answers
            assert [item["text"] for item in returned["commands"]] == [tickets.MENU, tickets.REPORTS], returned
            first, second = sent
            assert tickets.written_note(first, ticket, closed=closed) == "Checked"
            if closed:
                survey = etree.fromstring(second)
                assert survey.findtext("{*}report") == "Recorded" and not list(survey.iter(f"{tickets.CASE_NS}case"))
            else:
                assert tickets.written_note(second, ticket, closed=False, field="review") == "Recorded"
            assert saved.pop(ticket) == (closed, "Checked", None if closed else "Recorded")
            assert list(saved.values()) == [(False, None, None)]
