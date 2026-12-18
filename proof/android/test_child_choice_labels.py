"""Install each release and read Android's list and EntitySubnodeDetailFragment."""

import pytest

from proof.android import observe
from proof.matrix.child_choice_labels import exercise_child_labels
from proof.observe import services
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")


def test_android_keeps_a_child_tabs_own_choice_labels(hq, editor_driver, android_documents, android_evidence):
    def worker(release, stage, header):
        blobs = Blobs()
        record = observe.app(
            release, blobs, label=f"child-labels-{stage}", archive=observe.release_archive(release),
            commands=["m0-f1"], searches=[],
        )
        answer = blobs.get_json(record["answer"])
        assert answer["install"] == "Installed", answer
        walk = answer["walks"]["m0-f1"]
        android_evidence(stage, walk)
        assert "raised" not in walk, walk
        listing = next(step["list"] for step in walk["steps"] if step["screen"] == "EntitySelectActivity")
        assert listing["order"] == ["family"]
        assert [item["text"] for item in listing["drawn"]["header"]["texts"]] == [header]
        [family] = listing["drawn"]["rows"]
        assert [item["text"] for item in family["texts"]] == ["Well"]
        household, members = listing["detail"]["tabs"]
        assert household["title"] == "Household" and members["title"] == "Members" and members["nodeset"]
        assert members["rows"]["header"] == ["Member", header]
        [member] = members["rows"]["rows"]
        assert member["texts"] == ["Juniper", "Complete"]

    exercise_child_labels(android_documents["hq-advanced"], editor_driver, services.formplayer(), worker)
