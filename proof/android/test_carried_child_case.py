"""Android keeps the supplied child ID through a type change or a close.

AndroidSessionWrapper.terminateSession uses CommCareSession.finishExecuteAndPop.
The linked form must update that exact case even when the menu omits it.
"""

from collections import Counter

import pytest

from proof.android import observe
from proof.formplayer import hq as formplayer, test_carried_child_case as child
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")


def _device(worker, label, *, closed):
    assert worker["install"] == "Installed" and worker["signIn"].startswith("Success("), worker
    walks = worker["walks"]
    carried = None
    for menu, choices in (("m0", child.EPISODES), ("m1", {child.HOME})):
        listing = walks[menu]["steps"][-1]["list"]
        assert set(listing["order"]) == choices, listing
        for selected in sorted(choices):
            walk = walks[f"{menu}/@case:{selected}/{menu}-f0"]
            assert "raised" not in walk, walk
            steps = walk["steps"]
            # CommCareSession.getFirstMissingDatum treats the new ID as chosen.
            [choice] = [step["list"] for step in steps if "list" in step]
            assert choice["chose"] == selected, walk
            forms = [step for step in steps if step["screen"] == "FormEntryActivity"]
            linked = selected == child.HOME
            assert [f["session"]["command"] for f in forms] == (["m1-f0", "m0-f0"] if linked else ["m0-f0"]), walk
            assert forms[0]["session"]["selectedCase"] == selected, walk
            for step in forms:
                form = step["form"]
                assert form["loaded"] and form["saved"]["finishing"] and form["saved"]["resultCode"] == -1, step
                referred = step["session"]["command"] == "m0-f0"
                if referred:
                    [note] = [q for screen in form["screens"] for q in screen["questions"]
                              if q["reference"] in ("/data/note", "/data/note[1]")]
                    assert note["text"] == label, note
                cases = {case["id"]: case for case in form["saved"]["cases"]}
                child._check_case(cases[child.HOME], "household")
                for key in child.EPISODES:
                    child._check_case(cases[key], "episode", referred=key == selected)
                # Cases.java normalizes generated IDs. The session and HQ use the actual ID.
                created = [case for key, case in cases.items() if key.startswith("@device-case:")]
                if linked:
                    [episode] = created
                    child._check_case(episode, "episode" if closed else "reviewed", closed=closed, referred=referred)
                else:
                    assert not created, cases
            if linked:
                carried = forms[-1]["session"]["selectedCase"]
    assert carried and carried not in child.EPISODES | {child.HOME}, walks
    return carried


def _received(stored, carried, review_xmlns, refer_xmlns, *, closed):
    transactions = Counter()
    for receipt in stored:
        form = receipt["form"]
        assert form["normal"] and form["xmlns"] in (review_xmlns, refer_xmlns), receipt
        review = form["xmlns"] == review_xmlns
        key, instance = child._submission(form["xml"].encode(), form["xmlns"], review=review, closed=closed)
        assert instance and instance == receipt["instanceID"], receipt
        case = receipt["cases"][key]
        assert case["forms"].count(instance) == 1, receipt
        # DevicePeer reads the final state of each isolated walk, including both forms of the linked one.
        kind = "reviewed" if key == carried and not closed else "episode"
        child._check_case(case, kind, closed=closed and key == carried, referred=True)
        if review:
            assert key == carried, receipt
            child._check_case(receipt["cases"][child.HOME], "household")
        transactions[(form["xmlns"], key)] += 1
    assert transactions == Counter([(review_xmlns, carried), (refer_xmlns, carried),
                                    (refer_xmlns, child.FIRST), (refer_xmlns, child.SECOND)])


def test_android_refers_the_newly_reviewed_child_without_a_second_choice(hq, editor_driver, android_evidence):
    _android(editor_driver, android_evidence, closed=False)


def test_android_refers_the_explicitly_linked_closed_child_without_a_second_choice(hq, editor_driver, android_evidence):
    _android(editor_driver, android_evidence, closed=True)


def _android(editor_driver, android_evidence, *, closed):
    def walk(state, app_id, stage, label, review_xmlns, refer_xmlns):
        with formplayer.serve(
            state, None, app_id, database=child.DATABASE, platforms={"android"}, label=stage,
        ) as served:
            blobs, stored = Blobs(), []
            record = observe.app(
                served, blobs, label=f"carried-child-{stage}", archive=observe.release_archive(served), stored=stored,
                questions={"/data/episode_name": child.NAME, "/data/note": child.NOTE, "/data/referral_id": child.HOME},
            )
            worker = blobs.get_json(record["answer"])
        android_evidence(stage, {"worker": worker, "stored": stored})
        carried = _device(worker, label, closed=closed)
        _received(stored, carried, review_xmlns, refer_xmlns, closed=closed)

    child._journey(editor_driver, android_evidence, walk, closed=closed)
