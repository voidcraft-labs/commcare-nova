"""CommCare Android runs a Save to Case update of the chosen case after a create whose key may name that case.

hq-case-management's "Members" follow-up form, with
``save_to_case_update_after_a_keyed_create_of_another_type`` (the variant
``hq-case-management/save-to-case-update-after-a-keyed-create-of-another-type``): a Save to Case create of a
``visit`` whose case id the ``status_note`` answer keys (``nova-case-v1:``), then a Save to Case update of the
member the menu chose writing ``outcome``. Installed from HQ's release on a device whose network is HQ's views, the
worker chooses the member, answers ``status_note``, finishes and sends the form. Where the key names the chosen
member, the device gives the member the create's type and name (``CaseXmlParser.createCase`` under
``acceptCreateOverwrites``, which ``AndroidTransactionParserFactory`` passes) and writes ``outcome`` to that case,
now a ``visit``; HQ's receiver keeps the same (``update_strategy.py::_apply_create_action``,
``_apply_update_action``). Under another key the create makes a separate visit and the update writes the member.
Case Management's own update of the chosen case (``status_note``), appended after both blocks, writes the same case
after them, whatever type the create left it.
The same holds on the app as HQ made it and after Nova reads it, publishes it and HQ's editors save it
(``proof/formplayer/test_type_met.py`` is the Web Apps walk of the same app).

The plausible failures: a device that refuses the create over a case it holds, or keeps the member's type; the
later update written to another case than the chosen one; HQ keeping another type or name than the device.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.android import observe
from proof.formplayer import hq as formplayer
from proof.formplayer.test_own_case_overlap import _republish_overlap
from proof.formplayer.test_type_met import BASE, KEY, MEMBER, _database
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.observe import publish
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

CASE = "{http://commcarehq.org/case/transaction/v2}"
COMMAND = "m1-f0"
FORM_ENTRY = "FormEntryActivity"
# The device's record writes the uuid inside a case id it did not restore as ``@device-uuid`` (``Cases.java``).
DEVICE_KEY = "nova-case-v1:@device-uuid:"


def _form(answer):
    (form,) = [
        step["form"] for step in answer["walks"][COMMAND].get("steps", [])
        if step.get("screen") == FORM_ENTRY and "form" in step
    ]
    return form


def _kept(case):
    """A case's type, name, ``outcome`` and ``status_note``, as the device or HQ holds it."""
    properties = case["properties"]
    return [case["type"], case["name"], properties.get("outcome"), properties.get("status_note")]


def _walk(unit, app_id, document, stage, android_walk_evidence, observed):
    with formplayer.serve(
        unit, document, app_id, database=_database(document), platforms={"android"}, label=stage,
    ) as served:
        archive = observe.release_archive(served)
        for answer in ("other", "m1"):
            branch = f"{stage}-{answer}"
            blobs, sent, stored = Blobs(), [], []
            result = observe.app(
                served, blobs, label=branch, archive=archive, commands=[COMMAND],
                questions={"/data/status_note": [answer]}, delivered=True, sent=sent, stored=stored,
                installation_languages=("en",),
            )
            walk = blobs.get_json(result["answer"])
            form = _form(walk)
            observed[branch] = {
                "ended": form.get("ended"), "saved": form.get("saved"),
                "sent": [one.decode() for one in sent], "stored": stored,
            }
            android_walk_evidence(observed)
            assert form["saved"]["finishing"] is True, observed[branch]
            assert len(sent) == len(stored) == 1, observed[branch]
            assert stored[0]["form"]["normal"], observed[branch]
            created = KEY + answer
            blocks = [
                (block.get("case_id"), [etree.QName(child).localname for child in block])
                for block in etree.fromstring(sent[0]).iter(f"{CASE}case")
                if block.get("case_id") in {created, MEMBER}
            ]
            # The keyed create's blocks come first, then the Save to Case update of the chosen member and Case
            # Management's own update of it, appended after every authored block.
            assert blocks[0][0] == created and "create" in blocks[0][1], blocks
            assert [one for one, _ in blocks[-2:]] == [MEMBER, MEMBER], blocks
            assert all("update" in kinds for _, kinds in blocks[-2:]), blocks
            if answer != "m1":
                assert {one for one, _ in blocks[:-2]} == {created}, blocks
            device = {case["id"]: case for case in form["saved"]["cases"]}
            hq = stored[0]["cases"]
            if answer == "m1":
                member = device[DEVICE_KEY + "m1"]
                assert _kept(member) == ["visit", "m1", "m1", "m1"], member
                assert _kept(hq[MEMBER]) == ["visit", "m1", "m1", "m1"], hq[MEMBER]
            else:
                member, visit = device[DEVICE_KEY + "m1"], device[DEVICE_KEY + "other"]
                assert _kept(member) == ["member", "Ada", "other", "other"], member
                assert _kept(visit) == ["visit", "other", None, None], visit
                assert _kept(hq[MEMBER]) == ["member", "Ada", "other", "other"], hq
                assert _kept(hq[created]) == ["visit", "other", None, None], hq


def test_android_writes_the_chosen_case_as_the_type_a_keyed_create_gives_it(
    hq, android_documents, editor_driver, android_walk_evidence, android_evidence,
):
    from proof.matrix.registry import named_change

    document = android_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    observed = {}
    with hq_check(configuration) as (unit, _):
        with unit.operation("android-type-met:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        named_change("save_to_case_update_after_a_keyed_create_of_another_type")(authoring, app_id)
        _walk(unit, app_id, document, "source", android_walk_evidence, observed)
        _republish_overlap(unit, app_id, "android-type-met", editor_driver, android_evidence, menu=1, form_index=0)
        _walk(unit, app_id, document, "reopened", android_walk_evidence, observed)
    for answer in ("other", "m1"):
        kept = [
            {case_id: [case["type"], case["name"], case["properties"]] for case_id, case in
             observed[f"{stage}-{answer}"]["stored"][0]["cases"].items()}
            for stage in ("source", "reopened")
        ]
        assert kept[0] == kept[1], kept
    android_evidence("android-type-met", {branch: {"ended": one["ended"]} for branch, one in observed.items()})
