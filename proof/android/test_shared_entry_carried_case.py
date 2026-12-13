"""Core's CommCareSession.getFirstMissingDatum treats a supplied ID as chosen.

Android opens the shared visit form on the clinic, even though a worker entering
that form directly can only choose a visit. Check the device and HQ's receiver.
"""

from collections import Counter

import pytest

from proof.android import observe
from proof.formplayer import hq as formplayer, test_shared_entry_carried_case as carried
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")


def test_android_uses_the_automatic_links_id_without_another_case_choice(hq, editor_driver, android_walk_evidence):
    observed = {}

    def walk(state, app_id, stage, label):
        with formplayer.serve(
            state, None, app_id, database=carried._database(), platforms={"android"}, label=stage,
        ) as served:
            blobs, stored = Blobs(), []
            record = observe.app(
                served, blobs, label=f"shared-entry-carried-case-{stage}", archive=observe.release_archive(served),
                questions={"/data/note": "Ready", "/data/age": "42"}, stored=stored,
            )
            worker = blobs.get_json(record["answer"])
        observed[stage] = {"worker": worker, "stored": stored}
        android_walk_evidence(observed)
        _check(worker, stored, label)

    carried._journey(editor_driver, "android", walk)


def _check(worker, stored, label):
    assert worker["install"] == "Installed" and worker["signIn"].startswith("Success("), worker
    walks = worker["walks"]
    visits = {carried.VISIT, carried.OTHER}
    offered = {"m1": visits, "m2": visits | {carried.CLINIC}}
    for menu, choices in offered.items():
        listing = walks[menu]["steps"][-1]
        assert set(listing["list"]["order"]) == choices, listing
        for selected in sorted(choices):
            path = f"{menu}/@case:{selected}/{menu}-f0"
            walk = walks[path]
            assert "raised" not in walk, walk
            steps = walk["steps"]
            [choice] = [step["list"] for step in steps if "list" in step]
            assert choice["chose"] == selected, walk
            forms = [step for step in steps if step["screen"] == "FormEntryActivity"]
            commands = ["m2-f0", "m1-f0"] if menu == "m2" else ["m1-f0"]
            assert [form["session"]["command"] for form in forms] == commands, walk
            if menu == "m2":
                assert forms[0]["session"]["selectedCase"] == selected, walk
            for opened in forms:
                assert opened["form"]["loaded"], opened
                save = opened["form"]["saved"]
                assert save["finishing"] and save["resultCode"] == -1, save
                finished = opened["session"]["command"] == "m1-f0"
                if finished:
                    [age] = [question for screen in opened["form"]["screens"] for question in screen["questions"]
                             if question["reference"] in ("/data/age", "/data/age[1]")]
                    assert age["text"] == label, age
                cases = {case["id"]: case for case in save["cases"]}
                for key, kind in carried.TYPES.items():
                    case = cases[key]
                    assert case["type"] == kind, case
                    started = menu == "m2" and key == selected
                    changed = finished and key == selected
                    assert case["properties"].get("opening_note") == ("Ready" if started else None), case
                    assert case["properties"].get("age_at_visit") == ("42" if changed else None), case
                    assert case["indices"]["companion"] == {
                        "type": "pet", "relationship": "child", "target": "pet-1" if changed else "old-pet",
                    }, case

    # Every walk starts fresh. The full menu walk also submits the household entry once.
    starts, finishes = Counter(), Counter()
    for receipt in stored:
        assert receipt["form"]["normal"], receipt
        block = carried._block(receipt["form"]["xml"].encode())
        key = block.get("case_id")
        case = receipt["cases"][key]
        assert receipt["instanceID"] in case["forms"] and case["type"] == carried.TYPES[key], receipt
        if block.findtext("{*}update/{*}opening_note") == "Ready":
            assert case["properties"]["opening_note"] == "Ready", receipt
            starts[key] += 1
        else:
            carried._assert_finish(block)
            assert case["properties"]["age_at_visit"] == "42", receipt
            finishes[key] += 1
    assert starts == Counter(offered["m2"])
    assert finishes == Counter(carried.TYPES.keys()) + Counter(visits)
