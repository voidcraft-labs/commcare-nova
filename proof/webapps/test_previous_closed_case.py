"""Previous after closing a ticket returns Web Apps to a fresh choice.

FormSubmissionHelper.java::processFormXml applies the close before
MenuSessionFactory.java::rebuildSessionFromFrame checks the saved ID
against EntityScreen.java::referencesContainStep. Check both the client's
landing and which ticket the next form actually updates.
"""

from proof.formplayer import previous_closed_case as tickets
from proof.formplayer.walk import screen_kind
from proof.webapps import steps
from proof.webapps.session import Session


def test_previous_reopens_the_list_without_the_closed_ticket(hq, formplayer_runner, editor_driver, evidence):
    from corehq.form_processor.models import CommCareCase

    with tickets.tickets(formplayer_runner) as release, release.run("previous-closed-ticket"):
        run = Session(release, editor_driver)._run([
            *steps.open_app(tickets.APP), *steps.choose(tickets.MENU), steps.SCREEN,
            *steps.select_case(tickets.FIRST), steps.SCREEN,
            *steps.choose(tickets.CLOSE), *steps.arrive(form=True),
            *steps.answer("0", "Resolved"), *steps.submit_and_land(), steps.SCREEN,
            # Keep the actual landing in evidence even if the list never reappears.
            *steps.click(f"#menu-region [id='row-{tickets.OTHER}']", within=steps.WITHIN_MS, or_skip_to="end"),
            *steps.click(steps.CONTINUE), steps.SCREEN,
            *steps.choose(tickets.INSPECT), *steps.arrive(form=True),
            *steps.answer("0", "Checked"), *steps.submit_and_land(), {"label": "end"},
        ], release.acting, deadline=180)
        answers = [exchange.json() for exchange in run.answered("submit-all")]
        sent = [receipt.instance for receipt in release.hq.submissions]
        saved = {}
        for key in (tickets.FIRST, tickets.OTHER):
            case = CommCareCase.objects.get_case(key, release.domain)
            saved[key] = (case.closed, case.case_json.get("note"))
        evidence("previous-closed-ticket", {
            "screens": run.screens, "answers": answers, "sent": [xml.decode() for xml in sent], "saved": saved,
        })
    assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
    assert [answer["status"] for answer in answers] == ["success", "success"], answers
    landing = answers[0]["nextScreen"]
    assert screen_kind(landing) == "entities" and tickets.FIRST not in landing["selections"], landing
    before, first_menu, returned, second_menu = run.screens
    assert {row["id"] for row in before["list"]["rows"]} == {f"row-{tickets.FIRST}", f"row-{tickets.OTHER}"}
    assert [row["id"] for row in returned["list"]["rows"]] == [f"row-{tickets.OTHER}"], returned
    for menu in (first_menu, second_menu):
        assert [item["text"] for item in menu["commands"]] == [tickets.CLOSE, tickets.INSPECT], menu
    closed, inspected = sent
    assert tickets.written_note(closed, tickets.FIRST, closed=True) == "Resolved"
    assert tickets.written_note(inspected, tickets.OTHER, closed=False) == "Checked"
    assert saved == {tickets.FIRST: (True, "Resolved"), tickets.OTHER: (False, "Checked")}
