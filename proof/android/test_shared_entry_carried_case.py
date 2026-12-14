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


@carried.VARIANTS
def test_android_uses_the_automatic_links_id_without_another_case_choice(hq, editor_driver, android_evidence, variant):
    def walk(state, app_id, stage, label, note_xmlns, age_xmlns):
        with formplayer.serve(
            state, None, app_id, database=carried._database(variant), platforms={"android"}, label=stage,
        ) as served:
            blobs, stored = Blobs(), []
            record = observe.app(
                served, blobs, label=f"shared-entry-carried-case-{stage}", archive=observe.release_archive(served),
                questions={"/data/note": "Ready", "/data/age": "42"}, stored=stored,
            )
            worker = blobs.get_json(record["answer"])
        android_evidence(stage, {"worker": worker, "stored": stored})
        _check_device(worker, label, variant)
        _check_received(stored, note_xmlns, age_xmlns, variant)

    carried._journey(editor_driver, android_evidence, walk, variant)


def _check_device(worker, label, variant):
    assert worker["install"] == "Installed" and worker["signIn"].startswith("Success("), worker
    walks = worker["walks"]
    for menu, choices in (("m1", carried.VISITS), ("m2", carried.MIXED)):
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
            if menu == "m2" and variant == "text-guard" and selected == carried.OTHER:
                commands = ["m2-f0"]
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
                for key in carried.TYPES:
                    case = cases[key]
                    # Core's Case.getProperties holds external_id. HQ stores it in its own column.
                    carried._check_case(
                        key, {**case, "external_id": case["properties"].get("external_id")},
                        started=selected if menu == "m2" else None, finished=selected if finished else None,
                        variant=variant,
                    )


def _check_received(stored, note_xmlns, age_xmlns, variant):
    # DevicePeer._stored reads both transactions at the end of each isolated walk.
    # The full menu walk also submits the household entry once.
    guarded = variant == "text-guard"
    starts, finishes = Counter(), Counter()
    for receipt in stored:
        form = receipt["form"]
        assert form["normal"], receipt
        opening = form["xmlns"] == note_xmlns
        if opening:
            key, instance = carried._submission(form["xml"].encode(), note_xmlns, "opening_note", "Ready")
            starts[key] += 1
        else:
            assert form["xmlns"] == age_xmlns, receipt
            key, instance = carried._submission(form["xml"].encode(), age_xmlns, "age_at_visit", "42", variant=variant)
        assert instance and instance == receipt["instanceID"], receipt
        case = receipt["cases"][key]
        assert case["forms"].count(instance) == 1, receipt
        note = case["properties"].get("opening_note")
        if not opening:
            finishes[(key, note)] += 1
        stopped = opening and guarded and key == carried.OTHER
        carried._check_case(
            key, case, started=key if opening or note else None, finished=None if stopped else key, variant=variant,
        )
    assert starts == Counter(carried.MIXED)
    direct = carried.VISITS | {"selected-household"}
    linked = carried.MIXED - {carried.OTHER} if guarded else carried.MIXED
    assert finishes == Counter((key, None) for key in direct) + Counter((key, "Ready") for key in linked)
