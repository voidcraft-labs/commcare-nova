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


def test_previous_keeps_the_closed_ticket_for_inspection(hq, android_walk_evidence):
    path = ["m0", f"@case:{tickets.FIRST}", "m0-f0", "m0-f1"]
    blobs, sent = Blobs(), []
    with tickets.tickets() as release:
        record = nav(release, blobs, label="previous-closed-ticket", archive=observe.release_archive(release),
                     paths=[path], sent=sent)
    worker = blobs.get_json(record["answer"])
    android_walk_evidence({
        "worker": worker, "hq": blobs.get_json(record["hq"]), "sent": [xml.decode() for xml in sent],
    })
    assert worker["install"] == "Installed" and worker["signIn"].startswith("Success("), worker
    walk = worker["navs"]["path:" + "/".join(path)]
    assert "raised" not in walk, walk
    steps = walk["steps"]
    first, second = [index for index, step in enumerate(steps) if "form" in step]
    [choice] = [step["list"] for step in steps[:first] if "list" in step]
    assert choice["chose"] == tickets.FIRST, choice
    [returned] = steps[first + 1:second]
    assert returned["screen"] == "MenuActivity" and returned["chose"] == "m0-f1", returned
    assert returned["session"]["selectedCase"] == tickets.FIRST, returned
    for index, command, xml in zip((first, second), ("m0-f0", "m0-f1"), sent, strict=True):
        opened = steps[index]
        assert opened["session"]["command"] == command and opened["form"]["loaded"], opened
        saved = opened["form"]["saved"]
        assert saved["finishing"] and saved["resultCode"] == -1, saved
        note = tickets.written_note(xml, tickets.FIRST, closed=index == first)
        cases = {case["id"]: case for case in saved["cases"]}
        selected, other = cases[tickets.FIRST], cases[tickets.OTHER]
        # CaseXmlParser.java::updateCase trims the spaces in the reader's text answer.
        assert selected["closed"] and selected["properties"]["note"] == note.strip(), selected
        assert not other["closed"] and "note" not in other["properties"], other
