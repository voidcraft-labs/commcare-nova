"""Whether a second Search can use answers from the first on a phone."""

import pytest

from proof.android import observe
from proof.formplayer.hq import serve
from proof.matrix.parent_search_answers import FAMILY, MEMBER, configure, records, save, settings
from proof.observe.record import Blobs
from proof.webapps import hq as webapps_hq


pytestmark = pytest.mark.reader("android")


@pytest.mark.parametrize("slot", ["required", "validation", "started", "filter", "choices"])
def test_parent_answers_on_the_child_search(hq, android_documents, editor_driver, android_walk_evidence, slot):
    # The same two queries run in test_android_keeps_named_search_results_without_prompt_answers.
    # Use HQ's release to observe why the worker needs Web Apps for the additional read.
    document = android_documents["search-named-parent"]
    with webapps_hq.project(document, configure=settings) as project:
        configure(project, slot)
        save(project, editor_driver, slot, "source")
        with serve(project.unit, document, project.app_id, database=records(document)) as release:
            blobs = Blobs()
            answers = {FAMILY: {"first_name": "North"}, MEMBER: {"first_name": "West"}}
            result = observe.app(release, blobs, label="hq", archive=observe.release_archive(release),
                                 commands=["m0-f0"], search_answers=answers)
            answer = blobs.get_json(result["answer"])
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    walk = answer["walks"]["m0-f0"]
    completed = answer["completedSearches"]
    android_walk_evidence({"slot": slot, "walk": walk, "completed": completed})
    parent, *children = completed
    assert parent["query"] == FAMILY and parent["submitted"] == answers[FAMILY], completed
    assert parent["sources"][FAMILY] and not parent["sources"][f"search-input:{FAMILY}"], completed
    if slot == "validation":
        # The manager checks only nonblank values on opening. Typing into an
        # initially blank field does not trigger a second validation on Android.
        [child] = children
        assert child["query"] == MEMBER and child["submitted"] == answers[MEMBER], completed
        assert not child["sources"][f"search-input:{FAMILY}"], completed
    else:
        assert not children, completed
        error = walk["raised"]
        if slot == "filter":
            assert error["class"] == "org.javarosa.xpath.XPathMissingInstanceException", error
            assert f"search-input:{FAMILY}" in error["message"], error
        else:
            # The phone catches the same missing instance in the constructor.
            # The activity then opens with no controller, before a second press.
            assert error["class"] == "java.lang.NullPointerException", error
            assert "CommCareActivity.getUIManager()" in error["message"], error
            assert "CommCareActivity.isManagedUiActivity" in error["stack"], error
            assert "Queries.open" in error["stack"], error
