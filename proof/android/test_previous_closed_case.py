"""Android goes straight to the ticket's forms and keeps the closed ID.

AndroidSessionWrapper.java::terminateSession resumes the frame with
CommCareSession.java::finishExecuteAndPop. Its getFirstMissingDatum
accepts a supplied ID. Replaying the list first could pick another ticket,
even if the worker eventually saw exactly the same two form commands.
"""

import pytest

from proof.android import observe
from proof.android.navigation import nav
from proof.formplayer import previous_closed_case as tickets
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")


def _walk_tickets(paths, evidence, *, link_reports=False, on_home=False, register_report=False):
    blobs, sent = Blobs(), []
    label = "pending-ticket-link" if link_reports else "previous-closed-ticket"
    if on_home:
        label = "previous-closed-ticket-on-home"
    if register_report:
        label = "pending-ticket-after-registration"
    with tickets.tickets(link_reports=link_reports, on_home=on_home, register_report=register_report) as release:
        record = nav(release, blobs, label=label, archive=observe.release_archive(release), paths=paths, sent=sent)
    worker = blobs.get_json(record["answer"])
    evidence({
        "worker": worker, "hq": blobs.get_json(record["hq"]), "sent": [xml.decode() for xml in sent],
    })
    assert worker["install"] == "Installed" and worker["signIn"].startswith("Success("), worker
    walks = [worker["navs"]["path:" + "/".join(path)] for path in paths]
    for walk in walks:
        assert "raised" not in walk, walk
    return [walk["steps"] for walk in walks], sent


def test_previous_keeps_the_closed_ticket_for_inspection(hq, android_walk_evidence):
    path = ["m0", f"@case:{tickets.FIRST}", "m0-f0", "m0-f1"]
    [steps], sent = _walk_tickets([path], android_walk_evidence)
    _check_inspection(steps, sent, menu="m0", inspect="m0-f1")


def test_previous_on_home_keeps_the_closed_ticket_across_menus(hq, android_walk_evidence):
    """MenuActivity.onCreateSessionSafe shows Home for a frame with no command.

    A fresh launch of the second menu's form must ask for a ticket. Resetting the session when
    Previous shows Home would repeat that choice and leave only the other ticket available.
    """
    fresh = ["m1-f0"]
    through_home = ["m0-f0", f"@case:{tickets.FIRST}", "m1-f0"]
    [direct, steps], sent = _walk_tickets([fresh, through_home], android_walk_evidence, on_home=True)
    assert set(direct[-1]["list"]["order"]) == {tickets.FIRST, tickets.OTHER}, direct
    assert steps[0]["chose"] == "m0-f0" and steps[0]["session"]["command"] is None, steps
    _check_inspection(steps, sent, menu=None, inspect="m1-f0")


def _check_inspection(steps, sent, *, menu, inspect):
    first, second = [index for index, step in enumerate(steps) if "form" in step]
    [choice] = [step["list"] for step in steps[:first] if "list" in step]
    assert choice["chose"] == tickets.FIRST, choice
    [returned] = steps[first + 1:second]
    assert returned["screen"] == "MenuActivity" and returned["chose"] == inspect, returned
    assert returned["session"]["command"] == menu, returned
    assert returned["session"]["selectedCase"] == tickets.FIRST, returned
    for index, command, xml in zip((first, second), ("m0-f0", inspect), sent, strict=True):
        opened = steps[index]
        assert opened["session"]["command"] == command and opened["form"]["loaded"], opened
        assert opened["session"]["selectedCase"] == tickets.FIRST, opened
        saved = opened["form"]["saved"]
        assert saved["finishing"] and saved["resultCode"] == -1, saved
        note = tickets.written_note(xml, tickets.FIRST, closed=index == first)
        cases = {case["id"]: case for case in saved["cases"]}
        selected, other = cases[tickets.FIRST], cases[tickets.OTHER]
        # CaseXmlParser.java::updateCase trims the spaces in the reader's text answer.
        assert selected["closed"] and selected["properties"]["note"] == note.strip(), selected
        assert not other["closed"] and "note" not in other["properties"], other


def test_pending_link_survives_registration(hq, android_walk_evidence):
    """The report allocates its own ID after receiving the closed ticket.

    Completing it leaves the review on the stack with that same ticket.
    """
    path = ["m0", f"@case:{tickets.FIRST}", "m0-f0"]
    [steps], sent = _walk_tickets([path], android_walk_evidence, link_reports=True, register_report=True)
    close, report, review = sent
    forms = [step for step in steps if "form" in step]
    assert [step["session"]["command"] for step in forms] == ["m0-f0", "m1-f0", "m1-f1"], steps
    assert [step["list"]["chose"] for step in steps if "list" in step] == [tickets.FIRST], steps
    tickets.written_note(close, tickets.FIRST, closed=True)
    created, name = tickets.registered_report(report)
    assert created and created not in (tickets.FIRST, tickets.OTHER), report
    after_report = {row["id"]: row for row in forms[1]["form"]["saved"]["cases"]}
    # Cases.java names each newly created case in the device snapshot.
    # The submission above has its actual ID. Exactly one report was made.
    assert set(after_report) == {tickets.FIRST, tickets.OTHER, "@device-case:1"}, after_report
    saved = after_report["@device-case:1"]
    assert saved["type"] == "report" and saved["name"] == name.strip() and not saved["closed"], saved
    note = tickets.written_note(review, tickets.FIRST, closed=False, field="review")
    after_review = {row["id"]: row for row in forms[2]["form"]["saved"]["cases"]}
    assert after_review["@device-case:1"] == saved, after_review
    assert after_review[tickets.FIRST]["closed"], after_review
    assert after_review[tickets.FIRST]["properties"]["review"] == note.strip(), after_review
    assert "review" not in after_review[tickets.OTHER]["properties"], after_review


def test_pending_link_keeps_the_closed_ticket(hq, android_walk_evidence):
    """StackFrameStep.defineStep evaluates the review's subject before the intervening survey opens.

    The first close supplies the ticket automatically. The second explicitly copies the other ticket's ID
    with string(). Recomputing it after the survey would lose the ID. A fresh list could substitute another ticket.
    """
    paths = [
        ["m0", f"@case:{tickets.FIRST}", "m0-f0"],
        ["m0", f"@case:{tickets.OTHER}", "m0-f1"],
        ["m0", f"@case:{tickets.OTHER}", "m0-f2"],
    ]
    walks, sent = _walk_tickets(paths, android_walk_evidence, link_reports=True)
    close, report, pending, inspect, direct, assign, second_report, assigned = sent
    for survey in (report, second_report):
        assert tickets.written_report(survey), survey
    for steps, command, ticket, source, review, closed in (
        (walks[0], "m0-f0", tickets.FIRST, close, pending, True),
        (walks[1], "m0-f1", tickets.OTHER, inspect, direct, False),
        (walks[2], "m0-f2", tickets.OTHER, assign, assigned, True),
    ):
        [choice] = [step["list"] for step in steps if "list" in step]
        assert choice["chose"] == ticket, steps
        forms = [step for step in steps if "form" in step]
        commands = [command, "m1-f0", "m1-f1"] if closed else [command, "m1-f1"]
        assert [step["session"]["command"] for step in forms] == commands, steps
        assert forms[0]["session"]["selectedCase"] == ticket, forms
        tickets.written_note(source, ticket, closed=closed)
        note = tickets.written_note(review, ticket, closed=False, field="review")
        for step in forms:
            saved = step["form"]["saved"]
            assert step["form"]["loaded"] and saved["finishing"] and saved["resultCode"] == -1, step
            cases = {case["id"]: case for case in saved["cases"]}
            assert cases[ticket]["closed"] is closed, cases
            reviews = {key: row["properties"]["review"] for key, row in cases.items() if "review" in row["properties"]}
            assert reviews == ({ticket: note.strip()} if step["session"]["command"] == "m1-f1" else {}), cases
