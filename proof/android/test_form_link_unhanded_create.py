"""Where CommCare Android takes a worker after a form whose automatic link would carry a case the form creates by Save
to Case, which HQ's build hands on to nothing.

The two shapes of ``proof/formplayer/test_form_link_unhanded_create.py`` a device opens (a list that chooses several
cases opens no form on Android), on hq-case-management released by HQ and installed from HQ's download:

- ``follow-up``: the first "Households" follow-up creates a ``member`` by Save to Case and links automatically to the
  "Members" follow-up. HQ writes the destination's ``case_id`` as the session's own ``case_id``, the household.
- ``registration``: the household registration, its Case Management member replaced by a Save to Case create, links
  the same way; its session holds no ``case_id``.
- ``another-type``: the first "Households" follow-up as the base holds it, which creates nothing, links the same way.
  HQ writes the destination's ``case_id`` as the household, as for ``follow-up``.

Contract: home runs the form's stack once the form is sent, and Core takes a datum whose key the session holds as
chosen (``CommCareSession.getFirstMissingDatum``) and raises on a value the session does not hold
(``StackFrameStep.defineStep``). So after either follow-up the device opens the "Members" follow-up on the
household, and its own case writes reach the household; after the registration home shows "Error Occurred" once the
form is sent. Plausible failures: a device that opens the destination on the new member, which would make reading
the create as one Nova's link carries right for Android, a device that lists members for the worker to choose as Web
Apps does, and a registration that is lost.
"""

from __future__ import annotations

from dataclasses import replace

import pytest
from lxml import etree

pytestmark = pytest.mark.reader("android")

BASE = "hq-case-management"
FORM_ENTRY = "FormEntryActivity"
CASE = "http://commcarehq.org/case/transaction/v2"


def _navigated(document, shape, path, evidence, *, command=None):
    """The navigation of ``path`` (or the session started from ``command``, its case list answered with its
    first case, as a path whose list comes last is not) on the released app with ``shape`` made."""
    from proof.android import observe
    from proof.android.navigation import nav
    from proof.matrix import registry  # noqa: F401  (loads the bases before the variants, as the lane does)
    from proof.matrix.authoring import Authoring
    from proof.matrix.variants import forms_and_case_writes as variants
    from proof.observe.record import Blobs
    from proof.webapps.hq import authored_project

    change = {
        "follow-up": variants._linked_save_to_case_member_from_a_follow_up,
        "registration": variants._linked_save_to_case_member_from_a_registration,
        "another-type": variants._linked_follow_up_of_another_type,
    }[shape]

    def configure(held):
        return replace(held, privileges=held.privileges | {"VELLUM_SAVE_TO_CASE", "FORM_LINK_WORKFLOW"})

    with authored_project(document, "A", configure=configure) as project:
        change(Authoring(project.unit, {}, document.id, operation=project.unit.operation), project.app_id)
        with project.released(None, label=f"android-unhanded-{shape}") as release:
            blobs, sent = Blobs(), []
            run = nav(release, blobs, label=f"android-unhanded-{shape}",
                      archive=observe.release_archive(release), sent=sent,
                      paths=[] if command else [path], commands=[command] if command else [])
            answer = blobs.get_json(run["answer"])
    sent = [one.decode() if isinstance(one, bytes) else one for one in sent]
    evidence({"answer": answer, "sent": sent})
    assert answer["install"] == "Installed", answer
    record = answer["navs"][f"command:{command}" if command else "path:" + "/".join(path)]
    assert "raised" not in record, record
    steps = record["steps"]
    forms = [index for index, step in enumerate(steps) if step["screen"] == FORM_ENTRY]
    return steps, forms, sent


def _blocks(sent):
    return [
        (block.get("case_id"), block.findtext(f"{{{CASE}}}create/{{{CASE}}}case_type"))
        for one in sent
        for block in etree.fromstring(one.encode()).iter(f"{{{CASE}}}case")
    ]


def test_android_opens_the_destination_of_a_follow_up_s_automatic_link_on_the_household(
    android_documents, hq, android_walk_evidence
):
    steps, forms, sent = _navigated(
        android_documents[BASE], "follow-up", None, android_walk_evidence, command="m0-f1"
    )
    assert len(forms) >= 2, steps
    source, destination = steps[forms[0]], steps[forms[1]]
    household = source["session"]["selectedCase"]
    assert source["session"]["command"] == "m0-f1" and household, source
    # The first form's member is created, and the destination opens with no list, on the household.
    created = [case for case, kind in _blocks(sent[:1]) if kind == "member"]
    assert len(created) == 1, sent
    assert destination["session"]["command"] == "m1-f0", destination
    assert destination["session"]["selectedCase"] == household, (destination, created)
    assert destination["form"]["loaded"] is True, destination
    # The destination's own write reaches the household, and no block of it names the new member.
    assert len(sent) == 2, sent
    assert _blocks(sent[1:]) == [(household, None)], (sent[1], household, created)


def test_android_stops_after_a_registration_whose_automatic_link_reads_a_case_its_session_lacks(
    android_documents, hq, android_walk_evidence
):
    steps, forms, sent = _navigated(android_documents[BASE], "registration", ["m0", "m0-f0"], android_walk_evidence)
    assert len(forms) == 1, steps
    assert steps[forms[0]]["session"]["command"] == "m0-f0", steps
    # The registration and its member are sent, and home then stops on the link.
    assert len(sent) == 1 and [kind for _, kind in _blocks(sent) if kind == "member"] == ["member"], sent
    stopped = steps[-1]
    assert stopped["screen"] == "home" and stopped["alert"]["title"] == "Error Occurred", stopped
    assert "instance(commcaresession)/session/data/case_id" in stopped["alert"]["msg"], stopped


def test_android_opens_the_destination_of_an_automatic_link_to_another_type_on_the_household(
    android_documents, hq, android_walk_evidence
):
    steps, forms, sent = _navigated(
        android_documents[BASE], "another-type", None, android_walk_evidence, command="m0-f1"
    )
    assert len(forms) >= 2, steps
    source, destination = steps[forms[0]], steps[forms[1]]
    household = source["session"]["selectedCase"]
    assert source["session"]["command"] == "m0-f1" and household, source
    # The first form creates no member, and the destination opens with no list, on the household.
    assert [kind for _, kind in _blocks(sent[:1]) if kind == "member"] == [], sent
    assert destination["session"]["command"] == "m1-f0", destination
    assert destination["session"]["selectedCase"] == household, destination
    assert destination["form"]["loaded"] is True, destination
    # The destination's own write reaches the household.
    assert len(sent) == 2, sent
    assert _blocks(sent[1:]) == [(household, None)], (sent[1], household)
