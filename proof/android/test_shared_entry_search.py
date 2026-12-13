"""Android uses the ID picked in standalone Search when opening the shared visit form.

HomeScreenBaseActivity.java::handleNoFormFromSessionNav resumes the session after
SessionFrame.java::rewindToMarkAndSet fills case_id_destination. Both results have the same
name. Only the visit appears on the local list. Check which ID receives the age and new link.
"""

from collections import Counter
from urllib.parse import parse_qs, urlsplit

import pytest
from lxml import etree

from proof.android import observe
from proof.editors import test_shared_entry_case_link as shared
from proof.formplayer import hq as formplayer
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

VISIT = "selected-visit"
CLINIC = "selected-clinic"
SEARCH = "m1/@action:0"


def test_search_rewinds_to_the_case_chosen_for_the_shared_visit_form(hq, editor_driver, android_walk_evidence):
    with hq_check(shared._configuration("search-all")) as (state, _):
        author = Authoring(state, {}, shared.links.BASE.id, editor_driver, state.operation)
        app_id = shared._author(author, "search-all")
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
        _walk(state, app_id, "original", shared.LABEL, android_walk_evidence)


def test_shared_entry_search_survives_both_android_publishes(hq, editor_driver, android_evidence):
    def worker(state, app_id, stage, label, _record, _xmlns):
        return _walk(state, app_id, stage, label, lambda evidence: android_evidence(stage, evidence))

    shared._round_trip(editor_driver, "search-all", "android-shared-search", worker, web_apps=False)


def _walk(state, app_id, stage, label, evidence):
    with formplayer.serve(state, None, app_id, database=shared._database(True), platforms={"android"}) as served:
        blobs, stored = Blobs(), []
        # Start at home so the list's own Search action marks the pending selection.
        record = observe.app(
            served, blobs, label=f"shared-entry-search-{stage}", archive=observe.release_archive(served),
            search_answers={"results": {"case_name": "Visit"}}, questions={"/data/age": "42"}, stored=stored,
        )
        worker = blobs.get_json(record["answer"])
        exchanges = blobs.get_json(record["hq"])
    evidence({"worker": worker, "hq": exchanges, "stored": stored})
    assert worker["install"] == "Installed" and worker["signIn"].startswith("Success("), worker
    walks = worker["walks"]
    local = walks["m1"]["steps"][-1]
    assert local["session"]["datum"] == "case_id_destination" and local["list"]["order"] == [VISIT], local
    results = walks[SEARCH]["steps"][-1]
    assert sorted(results["list"]["order"]) == [CLINIC, VISIT], results
    assert not [item for item in exchanges if item["url_name"] == formplayer.CLAIM], exchanges

    for start, selected in (("m1", VISIT), (SEARCH, VISIT), (SEARCH, CLINIC)):
        path = f"{start}/@case:{selected}/m1-f0"
        assert path in walks, (path, walks.get(f"{start}/@case:{selected}"))
        walk = walks[path]
        assert "raised" not in walk, walk
        steps = walk["steps"]
        lists = [step["list"] for step in steps if "list" in step]
        if start == SEARCH:
            action, chosen = lists
            assert action["took"] == 0, walk
            [request] = [
                item for item in exchanges if item["walk"] == path and item["url_name"] in formplayer.SEARCHES
            ]
            params = parse_qs(urlsplit(request["url"]).query)
            assert request["status"] == 200 and params["case_name"] == ["Visit"], request
            assert sorted(params["case_type"]) == ["clinic", "visit"], request
        else:
            [chosen] = lists
        assert chosen["chose"] == selected, walk
        [opened] = [step for step in steps if step["screen"] == "FormEntryActivity"]
        assert opened["session"]["command"] == "m1-f0" and opened["form"]["loaded"], opened
        [age] = [question for screen in opened["form"]["screens"] for question in screen["questions"]
                 if question["reference"] == "/data/age[1]"]
        assert age["text"] == label, age
        save = opened["form"]["saved"]
        assert save["finishing"] and save["resultCode"] == -1, save
        cases = {case["id"]: case for case in save["cases"]}
        for key, kind in ((VISIT, "visit"), (CLINIC, "clinic"), ("selected-household", "household")):
            case = cases[key]
            assert case["type"] == kind, case
            assert case["properties"].get("age_at_visit") == ("42" if key == selected else None), case
            assert case["indices"] == {"companion": {
                "type": "pet", "relationship": "child", "target": "pet-1" if key == selected else "old-pet",
            }}, case

    # HQ receives the two visit choices and the clinic choice in separate walks, plus the parent form.
    received = Counter()
    for receipt in stored:
        assert receipt["form"]["normal"], receipt
        [block] = etree.fromstring(receipt["form"]["xml"].encode()).iter(f"{shared.CASE}case")
        key = block.get("case_id")
        shared._assert_companion_write(block)
        row = receipt["cases"][key]
        assert row["forms"].count(receipt["instanceID"]) == 1 and row["properties"]["age_at_visit"] == "42", receipt
        assert row["indices"] == {"companion": {"type": "pet", "relationship": "child", "target": "pet-1"}}, receipt
        received[(key, row["type"])] += 1
    assert received == {(VISIT, "visit"): 2, (CLINIC, "clinic"): 1, ("selected-household", "household"): 1}
    return {"label": label, "received": [{"id": key, "type": kind, "count": count}
                                         for (key, kind), count in received.items()]}
