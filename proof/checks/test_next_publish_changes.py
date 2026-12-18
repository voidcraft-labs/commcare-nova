"""The changes Nova's review lists for the next publish, held both ways on every document whose saves are brought in.

Contract (``proof.checks.changes``): on each document whose ``hq-side.json``
states that Nova's republish brings a person's saves in CommCare HQ in, over
the differences of proof 1, proof 2 and proof 3 together, nothing changed that
the review would not have said (``/<id>/unsaid``: a difference only a row of a
change the review did not list matches), and nothing the review says failed to
show (``/<id>/unseen``; with no served reader observed, a change every row of
which names a served reader's artifact is left to the run that observes it).
Proofs 1, 2 and 3 each accept exactly the differences a listed change's row
names (``changes.undeclared``), and this holds that the list is no wider than
what they showed. The plausible failures: a publish that moves something the
review never told the person of, a review that lists a change the publish does
not make, and a row that names nothing the document shows. No register entry
names ``changes``.

A sample with no such saves collects only the synthetic control below.
"""

from __future__ import annotations

import pytest

from proof.checks import cases, changes, observations, proof1, proof2, proof3
from proof.lane import readers


def _brought_in(params):
    """The documents among ``params`` whose ``hq-side.json`` states that the republish brings the saves in: chosen by
    what each document states, never by its source."""
    return [param for param in params if (param.values[0].hq_side or {}).get("republish") == "brings-in"]


BROUGHT_IN = _brought_in(cases.document_params())


_SEARCH_CHANGES = {changes.SEARCH_ORDER_SUFFIX, changes.LEGACY_SEARCH_GROUP_WORDING}
_BUILD_CHANGES = _SEARCH_CHANGES | {
    changes.UNSHOWN_MEDIA, changes.COLUMN_CHOICE_WORDING, changes.CALCULATED_SORT_WORDING,
}


def _next_publish_sites(document, records, behavior_sites):
    # A locale key can move with no Search or media change. Its proof needs both
    # the saved and published sources and the pair of builds proof 2 compared.
    if _BUILD_CHANGES.isdisjoint(document.next_publish):
        return behavior_sites
    return changes.merged_sites(proof2.document_sites(document, records), behavior_sites)



if BROUGHT_IN:

    @pytest.mark.parametrize("document", BROUGHT_IN)
    def test_the_changes_the_review_lists_for_the_next_publish_are_closed_both_ways(
        document, hq, core_runner, editor_driver
    ):
        records = observations.records_for(document, core_runner, editor_driver=editor_driver)
        scoped_search = not _SEARCH_CHANGES.isdisjoint(document.next_publish)
        behavior, behavior_sites = (
            proof3.document_behavior_and_sites(document, records)
            if scoped_search else (proof3.document_behavior(document, records), changes.NO_SITES)
        )
        checked = {
            "proof1": proof1.document_identity(document, records),
            "proof2": proof2.document_build_equivalence(document, records),
            "proof3": behavior,
        }
        observed = readers.named()
        sites = _next_publish_sites(document, records, behavior_sites)
        found = changes.differences(document, checked, readers=observed, sites=sites)
        applying = changes.placed(document, changes.load())
        try:
            cases.hold(
                "changes",
                document,
                found,
                cases.load_register(),
                **changes.evidence(applying, checked, readers=observed, sites=sites),
            )
        except AssertionError as error:
            lines = [
                changes.unsaid_message(document.id, difference)
                if difference.path.endswith("/unsaid")
                else changes.unseen_message(document.id, difference)
                for difference in found
            ]
            raise AssertionError("\n".join([*lines, str(error)])) from error


@pytest.mark.parametrize("empty", [False, True])
def test_a_column_wording_move_alone_is_seen_on_the_next_publish(empty):
    import json
    from types import SimpleNamespace

    from proof.checks.test_column_choice_wording import CHANGE, NEW, OLD, ORIGINAL, PLACES, PUBLISHED, app
    from proof.observe.outcome import BuildOutcome, outcome_record
    from proof.observe.record import ConfigurationRecords, DocumentRecords

    listed = (CHANGE, changes.UNUSED_TRANSLATIONS) if empty else (CHANGE,)
    document = SimpleNamespace(
        id="choices", kind="corpus", source="targeted:choices", exports=("hq",),
        hq_side={"republish": "brings-in", "publishChanges": list(listed)},
        next_publish=listed, column_choice_wording_places=PLACES,
        unused_translation_key_places=(f"/app/translations/en/{OLD}", "/menu/0") if empty else (),
    )
    records = DocumentRecords(document.id, document.kind)

    def state(label, field, key):
        body = app(field, {key: "Actif"}, {key: ""} if empty and label == "saved" else {})
        formula = field.replace("$nova_text_", "$knova_text_")
        files = {
            "suite.xml": (
                '<suite><detail id="m0_case_short"><field/><field><template><text>'
                f'<xpath function="{formula}"><variable name="knova_text_0000000000"><locale id="{key}"/>'
                '</variable></xpath></text></template></field></detail></suite>'
            ),
            "default/app_strings.txt": f"{key}=Active\n",
            "fr/app_strings.txt": f"{key}=Actif\n",
        }
        if empty:
            files["en/app_strings.txt"] = f"{key}=Active\n"
        build = outcome_record(BuildOutcome(label, 1, [], {}, files), records.blobs)
        read = {"source": {"status": 200, "body": json.dumps(body)},
                "currentVersion": {"status": 200}, "application": {"status": 200}}
        return {"state": {"doc": records.blobs.put_json(body), "identities": {}, "build": build},
                "apiReads": {label: read}}

    a, b = state("saved", ORIGINAL, OLD), state("published", PUBLISHED, NEW)
    aligned = {"aligned": b["state"]["build"],
               "alignment": {"moduleIds": [], "formIds": [], "xmlns": [], "unmatched": []}}
    records.configurations["hq"] = ConfigurationRecords("hq", {}, a=a, b=b, b_aligned=aligned)

    rows = proof2.document_build_equivalence(document, records)
    assert len(rows) == (7 if empty else 5)  # One suite reference and two keys in each effective language.
    checked = {"proof1": [], "proof2": rows, "proof3": []}
    sites = _next_publish_sites(document, records, changes.NO_SITES)
    assert changes.declared(document, "proof2", rows, sites=sites) == (rows, set(listed))
    assert changes.differences(document, checked, readers=(), sites=sites) == []
    without = changes.differences(document, checked, readers=())
    assert f"/{CHANGE}/unseen" in {difference.path for difference in without}
