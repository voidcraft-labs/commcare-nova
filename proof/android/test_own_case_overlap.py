"""CommCare Android runs a Save to Case block of the chosen case before Basic Case Management's block of it.

hq-case-management's third "Households" form (``m0-f2``) chooses a household and Case Management saves its
``note`` from ``visit_note`` where ``visited`` is yes; HQ's build appends that block after every authored node
(``app_manager/xform.py::XForm._create_casexml``). Installed from HQ's release on a device whose network is HQ's
views, the worker chooses the household, answers, finishes and sends the form. Core's ``CaseXmlParser`` applies
the blocks in the form's order on the device, and HQ's receiver applies one case's updates in the order sent
(``casexml/apps/case/xform.py::order_updates``), so the device and HQ keep the same value. The same holds on the
app as HQ made it and after Nova reads it, publishes it and HQ's form builder and Case Management tab save it.

- ``save_to_case_external_id_beside_own`` (the variant ``hq-case-management/save-to-case-external-id-beside-own``):
  a Save to Case block among the questions writes the household's ``external_id`` from ``new_member``, and Case
  Management writes it from ``visit_note``: the appended block's value stands, blank included.
- ``save_to_case_positioned_expression_beside_own`` (the variant
  ``hq-case-management/save-to-case-positioned-expression-beside-own``): a Save to Case block in a section shown
  unless ``new_member`` is ``skip`` writes ``note`` of the case an expression names (``overlap-different-type`` for
  ``different``, otherwise the chosen household): the chosen household keeps Case Management's later value, and
  the other case keeps the block's.

- ``save_to_case_positioned_expression_beside_advanced_load`` (the variant
  ``hq-advanced/save-to-case-positioned-expression-beside-advanced-load``): on hq-advanced's "Member visits"
  (``m1-f0``), whose member load saves ``notes`` from the ``notes`` answer, the same block among the questions
  writes ``notes`` of the member the menu chose, ``overlap-other`` (a member of another household) or
  ``overlap-different-type``; in its ``direct`` shape the block names the chosen member itself and closes it where
  the answer is ``same``. The chosen member keeps the load's later value, closed where the block closed it, and
  each other case keeps the block's.

``proof/formplayer/test_own_case_overlap.py`` is the Web Apps walk of the same shapes. The plausible failures: a
device that applies the appended block first, so the authored value stands; a block written to another case than
its expression names; and HQ keeping another value than the device.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.android import observe
from proof.formplayer import hq as formplayer
from proof.formplayer.test_own_case_overlap import AUTHORED, BASE, CASE_ID, MANAGED, _database, _republish_overlap
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

CASE = "{http://commcarehq.org/case/transaction/v2}"
COMMAND = "m0-f2"
FORM_ENTRY = "FormEntryActivity"


def _form(answer):
    (form,) = [
        step["form"] for step in answer["walks"][COMMAND].get("steps", [])
        if step.get("screen") == FORM_ENTRY and "form" in step
    ]
    return form


def _sent_and_kept(served, branch, questions, android_walk_evidence, observed, archive):
    blobs, sent, stored = Blobs(), [], []
    result = observe.app(
        served, blobs, label=branch, archive=archive, commands=[COMMAND], questions=questions,
        delivered=True, sent=sent, stored=stored, installation_languages=("en",),
    )
    form = _form(blobs.get_json(result["answer"]))
    observed[branch] = {
        "ended": form.get("ended"), "saved": form.get("saved"),
        "sent": [one.decode() for one in sent], "stored": stored,
    }
    android_walk_evidence(observed)
    assert form["saved"]["finishing"] is True, observed[branch]
    assert len(sent) == len(stored) == 1, observed[branch]
    assert stored[0]["form"]["normal"], observed[branch]
    return etree.fromstring(sent[0]), {case["id"]: case for case in form["saved"]["cases"]}, stored[0]


def _prepared(unit, document, change, base=BASE, label=None):
    """The app ``document`` makes in HQ, with ``change`` (a named change, or a function of the authoring and the
    app's id, under ``label``) made to it."""
    from proof.matrix.registry import named_change

    with unit.operation(f"android-own-case-overlap:{label or change}", base.encode()):
        app_id, refusal, _ = publish.create_authored(unit, document)
        assert refusal is None
    make = named_change(change) if isinstance(change, str) else change
    make(Authoring(unit, {}, base=base, operation=unit.operation), app_id)
    return app_id


def _configuration(document):
    configuration = document.exports["minimum"].configuration.hq()
    return replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})


def test_android_keeps_case_management_s_external_id_after_an_authored_one(
    hq, android_documents, editor_driver, android_walk_evidence, android_evidence,
):
    """With ``visited`` yes the household keeps Case Management's external id, ``visit_note``'s answer or a blank
    where the note is left blank; with no, Case Management's block still sends the blank note's row."""
    document = android_documents[BASE]
    observed = {}
    with hq_check(_configuration(document)) as (unit, _):
        app_id = _prepared(unit, document, "save_to_case_external_id_beside_own")

        def walk(stage):
            with formplayer.serve(
                unit, document, app_id, database=_database(document), platforms={"android"}, label=stage,
            ) as served:
                archive = observe.release_archive(served)
                for visited, note, sent_values in (
                    ("yes", MANAGED, [AUTHORED, MANAGED]),
                    ("yes", None, [AUTHORED, None]),
                    ("no", None, [AUTHORED, None]),
                ):
                    branch = f"{stage}-{visited}-{'note' if note else 'blank'}"
                    questions = {
                        "/data/visited": [visited], "/data/new_member": [AUTHORED], "/data/member_left": ["no"],
                        "/data/visit_note": [note] if note else [],
                    }
                    root, device, stored = _sent_and_kept(
                        served, branch, questions, android_walk_evidence, observed, archive,
                    )
                    writes = [
                        value.text for block in root.iter(f"{CASE}case") if block.get("case_id") == CASE_ID
                        for value in block.findall(f"{CASE}update/{CASE}external_id")
                    ]
                    assert writes == sent_values, etree.tostring(root)
                    kept = note or ""
                    assert (device[CASE_ID]["properties"].get("external_id") or "") == kept, device[CASE_ID]
                    assert (stored["cases"][CASE_ID].get("external_id") or "") == kept, stored["cases"][CASE_ID]

        walk("source")
        _republish_overlap(unit, app_id, "android-external-id", editor_driver, android_evidence)
        walk("reopened")
    android_evidence("android-external-id", {branch: {"ended": one["ended"]} for branch, one in observed.items()})


def test_android_runs_a_positioned_expression_update_before_case_management(
    hq, android_documents, editor_driver, android_walk_evidence, android_evidence,
):
    """The block's ``note`` lands on the case its expression names, before Case Management's update of the chosen
    household: the household keeps Case Management's value where the block names it too, and the other case keeps
    the block's; a hidden section sends no block."""
    document = android_documents[BASE]
    selected, different = CASE_ID, "overlap-different-type"
    stamp = "2025-12-01T08:00:00.000Z"
    base = _database(document)
    database = replace(base, cases=(
        *base.cases,
        casedata.CaseRecord(
            different, "retired_type", different, casedata.USER_ID, stamp, stamp, None, (("note", "Before"),),
        ),
    ))
    observed = {}
    with hq_check(_configuration(document)) as (unit, _):
        app_id = _prepared(unit, document, "save_to_case_positioned_expression_beside_own")

        def walk(stage):
            with formplayer.serve(
                unit, document, app_id, database=database, platforms={"android"}, label=stage,
            ) as served:
                archive = observe.release_archive(served)
                for choice in ("same", "different", "skip"):
                    branch = f"{stage}-{choice}"
                    questions = {
                        "/data/visited": ["yes"], "/data/new_member": [choice], "/data/member_left": ["no"],
                        "/data/visit_note": [MANAGED],
                    }
                    root, device, stored = _sent_and_kept(
                        served, branch, questions, android_walk_evidence, observed, archive,
                    )
                    updates = [
                        (block.get("case_id"), value.text) for block in root.iter(f"{CASE}case")
                        for value in block.findall(f"{CASE}update/{CASE}note")
                        if block.get("case_id") in {selected, different}
                    ]
                    target = different if choice == "different" else selected
                    expected = [] if choice == "skip" else [(target, f"Authored: {choice}")]
                    assert updates == [*expected, (selected, MANAGED)], etree.tostring(root)
                    rows = {selected: "Original", different: "Before"}
                    rows.update(expected)
                    rows[selected] = MANAGED
                    assert {case_id: device[case_id]["properties"].get("note") for case_id in rows} == rows, device
                    hq_rows = {case_id: case["properties"].get("note") for case_id, case in stored["cases"].items()
                               if case_id in rows}
                    assert hq_rows == {case_id: rows[case_id] for case_id in hq_rows}, stored["cases"]
                    assert selected in hq_rows, stored["cases"]

        walk("source")
        _republish_overlap(unit, app_id, "android-positioned-expression", editor_driver, android_evidence)
        walk("reopened")
    android_evidence(
        "android-positioned-expression", {branch: {"ended": one["ended"]} for branch, one in observed.items()},
    )


ADVANCED = "hq-advanced"
ADVANCED_COMMAND = "m1-f0"


@pytest.mark.parametrize("direct", [
    pytest.param(False, id="advanced"),
    pytest.param(True, id="advanced-selected-close"),
])
def test_android_runs_a_positioned_expression_update_before_an_advanced_load(
    hq, android_documents, editor_driver, android_walk_evidence, android_evidence, direct,
):
    """On "Member visits", the block's ``notes`` lands on the case its expression names before the member load's
    update of the chosen member: the chosen member keeps the load's value (closed where the direct block closed
    it), every other case keeps the block's, and a hidden section sends no block."""
    from proof.matrix import registry  # noqa: F401 (initialize the matrix bases before a variant module)
    from proof.matrix.variants.questions import _positioned_expression_block

    document = android_documents[ADVANCED]
    selected, other, different, parent = "overlap-selected", "overlap-other", "overlap-different-type", "overlap-parent"
    stamp = "2025-12-01T08:00:00.000Z"

    def record(case_id, kind, properties, indices=()):
        return casedata.CaseRecord(
            case_id, kind, case_id, casedata.USER_ID, stamp, stamp, None, properties, indices,
        )

    # The member list under the chosen household holds only the selected member: ``overlap-other`` is a member
    # of another case, so the walk's first row is the selected one.
    # Each case an index names comes before the case that names it.
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        record(parent, "household", ()),
        record(different, "retired_type", (("notes", "Before"),)),
        record(selected, "member", (("notes", "Before"), ("age", "15")),
               (("parent", "household", parent, "child"),)),
        record(other, "member", (("notes", "Before"), ("age", "15")),
               (("parent", "retired_type", different, "child"),)),
    ))
    journey = f"android-positioned-advanced-{'direct' if direct else 'expression'}"
    observed = {}
    with hq_check(_configuration(document)) as (unit, _):
        app_id = _prepared(
            unit, document,
            lambda authoring, app_id: _positioned_expression_block(authoring, app_id, advanced=True, direct=direct),
            base=ADVANCED, label=journey,
        )

        def walk(stage):
            with formplayer.serve(
                unit, document, app_id, database=database, platforms={"android"}, label=f"{journey}-{stage}",
            ) as served:
                archive = observe.release_archive(served)
                for choice in ("other", "different", "skip", "same"):
                    branch = f"{stage}-{choice}"
                    blobs, sent, stored = Blobs(), [], []
                    result = observe.app(
                        served, blobs, label=f"{journey}-{branch}", archive=archive, commands=[ADVANCED_COMMAND],
                        questions={"/data/notes": [choice]}, delivered=True, sent=sent, stored=stored,
                        installation_languages=("en",),
                    )
                    steps = blobs.get_json(result["answer"])["walks"][ADVANCED_COMMAND].get("steps", [])
                    (form,) = [step["form"] for step in steps if step.get("screen") == FORM_ENTRY and "form" in step]
                    observed[branch] = {
                        "ended": form.get("ended"), "saved": form.get("saved"),
                        "sent": [one.decode() for one in sent], "stored": stored,
                    }
                    android_walk_evidence(observed)
                    assert form["saved"]["finishing"] is True, observed[branch]
                    assert len(sent) == len(stored) == 1, observed[branch]
                    assert stored[0]["form"]["normal"], observed[branch]
                    root = etree.fromstring(sent[0])
                    updates = [
                        (block.get("case_id"), value.text) for block in root.iter(f"{CASE}case")
                        for value in block.findall(f"{CASE}update/{CASE}notes")
                        if block.get("case_id") in {selected, other, different}
                    ]
                    target = selected if direct else {"other": other, "different": different}.get(choice, selected)
                    expected = [] if choice == "skip" else [(target, f"Authored: {choice}")]
                    assert updates == [*expected, (selected, choice)], etree.tostring(root)
                    rows = {selected: "Before", other: "Before", different: "Before"}
                    rows.update(expected)
                    rows[selected] = choice
                    device = {case["id"]: case for case in form["saved"]["cases"]}
                    assert {case_id: device[case_id]["properties"].get("notes") for case_id in rows} == rows, device
                    closed = direct and choice == "same"
                    assert device[selected]["closed"] is closed, device[selected]
                    kept = stored[0]["cases"]
                    hq_rows = {case_id: case["properties"].get("notes") for case_id, case in kept.items()
                               if case_id in rows}
                    assert hq_rows == {case_id: rows[case_id] for case_id in hq_rows}, kept
                    assert selected in kept and kept[selected]["closed"] is closed, kept

        walk("source")
        _republish_overlap(
            unit, app_id, journey, editor_driver, android_evidence, base=ADVANCED, menu=1, form_index=0,
        )
        walk("reopened")
    android_evidence(journey, {branch: {"ended": one["ended"]} for branch, one in observed.items()})
