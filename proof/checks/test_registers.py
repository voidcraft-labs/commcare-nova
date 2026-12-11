"""The registers are strict: every difference is registered, and every entry is needed.

Contract (decision 12, the plan's test row "The register is strict"): the
lane passes only when every difference a check reports on a document falls
in a class of ``proof/known-defects.json``, and every entry naming a
document and check matches a difference there that no other entry holds;
over the whole run (every shard's evidence), every entry was seen on its
document and on its control; and ``proof/identity-moves.json`` is the only
way proof 1 accepts an identity change. The failures this catches: a new
failure absorbed by the register, a fixed defect left listed, an entry the
register would pass without, an entry no check ever runs on (its check has
no test, or never reached its document or control), and an entry on a fuzz
document, which a change to the sample's size or seed would drop.

The fixed register (``proof/fixed-defects.json``) holds the entries a fix
moved: each must still show on its control, by every run that runs it, a
difference of its class on a document fails as unregistered and names the
fixed defect, an id is in one register only, and every directory under
``proof/controls/`` is named by an entry of one of the two registers.

The register's own files are loaded as the checks load them. Its strictness
is shown on real differences whose every member is known (an update of HQ's
own suite-test app that changes two identities, ``proof.checks.suite_app``):
a register naming each of their classes holds, a copy with any one entry
removed fails, and so does one with an entry the differences never show or
an entry another already covers; a control whose retained inputs no longer
show its entry's symptom fails; and a run's evidence, written by the
checks' own writer, holds only when every entry was seen on both, but for a
run over a sample of the corpus, which holds an entry naming a document the
sample left out on its control alone.
"""

from __future__ import annotations

import json
from dataclasses import replace

import pytest

from proof.checks import cases, registers, stops, suite_app
from proof.checks.corpus import Document
from proof.checks.differences import Difference
from proof.checks.identity import compare_identities


def test_the_registers_hold_what_decision_12_needs():
    entries = cases.load_register()
    moves = registers.load_identity_moves()
    documents = {document.id: document for document in cases.load_corpus().emitted}
    for entry in entries:
        assert documents[entry.document].exports, f"{entry.id}'s targeted document has no export to show it on"
    assert all(move.path.startswith("/") for move in moves)
    # The fixed register loads beside it, every entry on its control alone and none of a live entry's id.
    assert all(entry.document is None for entry in cases.load_fixed())


def test_every_live_defect_is_a_later_steps():
    """Step 5's exit: the known-defect register holds no entry of a defect steps 2 to 5 fixed. Each live entry's
    defect is one ``registers.OPEN_DEFECTS`` gives to a later step, so an entry of any other is a fix left listed or
    a regression registered as a symptom. Each defect the map names still has a live entry, so a defect a later step
    fixes leaves the map with its entries and a regression of it is registered again only by adding it back."""
    live = registers.load_known_defects(registers.KNOWN_DEFECTS)
    stray = sorted(entry.id for entry in live if entry.defect not in registers.OPEN_DEFECTS)
    assert not stray, (
        f"proof/known-defects.json holds {stray}, whose defects no later step owns. Move a fixed defect's entries to"
        " proof/fixed-defects.json; a defect a later step fixes goes into registers.OPEN_DEFECTS with that step."
    )
    named = {entry.defect for entry in live}
    unheld = sorted(defect for defect in registers.OPEN_DEFECTS if defect not in named)
    assert not unheld, (
        f"registers.OPEN_DEFECTS names {unheld}, which no entry of proof/known-defects.json holds. A defect whose"
        " entries all moved to proof/fixed-defects.json leaves the map with them."
    )
    assert all(step > 5 for step in registers.OPEN_DEFECTS.values())


def _write(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")
    return path


GOOD = {
    "id": "defect-1-form-ids",
    "defect": 1,
    "part": "ids and xmlns",
    "check": "proof1",
    "artifact": "app.json",
    "path": "/modules/*/forms/*/unique_id",
    "document": "targeted.defect-1",
    "control": "defect-1-form-ids",
}


# A check no test holds, made so for the test: a held check taken out of HELD_CHECKS, so the refusal does not
# depend on which checks the lane holds as each check's test arrives.
UNHELD = "bar"


@pytest.fixture
def unheld(monkeypatch):
    monkeypatch.setattr(registers, "HELD_CHECKS", registers.HELD_CHECKS - {UNHELD})
    return UNHELD


@pytest.mark.parametrize(
    ("change", "refusal"),
    [
        ({"surprise": True}, "beyond them"),
        ({"check": "proof9"}, "is not one of"),
        ({"check": UNHELD}, "has no test holding its differences"),
        ({"path": "modules/*/forms/*/unique_id"}, "structural path from the artifact's root"),
        ({"document": "producer.unknown"}, "which the corpus does not hold"),
        ({"document": "fuzz-xform-20260930-3"}, "one of the fuzz sample's"),
        ({"control": "no-such-control"}, "does not exist"),
        ({"document": "producer.plain", "values": {"before": "a", "after": "b"}}, "not a targeted document"),
        ({"values": {"before": "a"}}, "exactly before and after"),
        ({"kind": "moved"}, "or left out for every kind"),
        # Two spellings every reader reads alike are a spelling rule, and what a device does is an entry held by
        # the check that reports it: neither is a field an entry carries.
        ({"equivalence": "Android's and Web Apps' readers take the value its absence gives"}, "beyond them"),
        ({"android": "HiddenPreferences.isSavedFormsEnabled (absent reads yes)"}, "beyond them"),
        # A difference of proof 6, parity, the stored-app comparison or the first-publish judge is fixed where it is
        # found: no register holds one.
        ({"check": "proof6"}, "is never a known defect"),
        ({"check": "parity"}, "is never a known defect"),
        ({"check": "source"}, "is never a known defect"),
        ({"check": "changes"}, "is never a known defect"),
    ],
    ids=[
        "unknown-key",
        "unknown-check",
        "unheld-check",
        "relative-path",
        "unknown-document",
        "fuzz-document",
        "missing-control",
        "values-untargeted",
        "values-shape",
        "unknown-kind",
        "equivalence-field",
        "android-citation-field",
        "proof6-check",
        "parity-check",
        "source-check",
        "changes-check",
    ],
)
def test_the_register_loader_refuses_an_entry_it_cannot_hold_to(tmp_path, change, refusal, unheld):
    controls = tmp_path / "controls"
    (controls / GOOD["control"]).mkdir(parents=True)
    corpus = {
        "documents": {"targeted.defect-1", "producer.plain", "fuzz-xform-20260930-3"},
        "targeted": {"targeted.defect-1"},
        "fuzz": {"fuzz-xform-20260930-3"},
    }
    accepted = registers.load_known_defects(_write(tmp_path / "good.json", [GOOD]), controls=controls, **corpus)
    assert [entry.id for entry in accepted] == [GOOD["id"]]
    with pytest.raises(registers.RegisterError) as refused:
        registers.load_known_defects(_write(tmp_path / "bad.json", [{**GOOD, **change}]), controls=controls, **corpus)
    assert refusal in str(refused.value)


def test_a_manifest_entry_holds_a_refused_class_and_never_an_undecided_one(tmp_path):
    """A manifest difference the check could not place in or out of a REFUSED value class is a gap in the check
    (proof.checks.manifest_usage.standing), so no entry may hold it; the refused class beside it is a symptom an
    entry holds."""
    controls = tmp_path / "controls"
    (controls / GOOD["control"]).mkdir(parents=True)
    refused = {**GOOD, "check": "manifest", "artifact": "form:*", "path": "/jr-action:setvalue/refused/form-level"}
    accepted = registers.load_known_defects(_write(tmp_path / "refused.json", [refused]), controls=controls)
    assert [entry.path for entry in accepted] == [refused["path"]]
    undecided = {**refused, "path": "/jr-action:setvalue/undecided/form-level"}
    with pytest.raises(registers.RegisterError, match="manifest_value_classes.py"):
        registers.load_known_defects(_write(tmp_path / "undecided.json", [undecided]), controls=controls)


def test_a_manifest_entry_never_holds_a_held_new_use(tmp_path):
    """A manifest difference resting only on HELD-NEW entries is Nova's export using an item the manifest says
    Nova does not hold yet (proof.checks.manifest_usage.standing): a disposition to correct or an emission to stop,
    so no entry of either register may hold it."""
    controls = tmp_path / "controls"
    (controls / GOOD["control"]).mkdir(parents=True)
    held_new = {
        **GOOD,
        "check": "manifest",
        "artifact": "app.json",
        "path": "/schema:Application.auto_gps_capture/held-new",
    }
    with pytest.raises(registers.RegisterError, match="Mark the entry HELD"):
        registers.load_known_defects(_write(tmp_path / "held-new.json", [held_new]), controls=controls)
    fixed = {key: value for key, value in held_new.items() if key != "document"}
    with pytest.raises(registers.RegisterError, match="Mark the entry HELD"):
        registers.load_fixed_defects(_write(tmp_path / "held-new-fixed.json", [fixed]), controls=controls)


BIND = "/html/head[*]/model[*]/bind[@nodeset=/data/*]/@constraint"


def _constraint(kind, at="/html/head[1]/model[1]/bind[@nodeset=/data/q]/@constraint", path=BIND):
    before, after = {"removed": ("x", None), "added": (None, "x"), "changed": ("x", "y")}[kind]
    return Difference("proof4", "producer.plain", "form:0.0@vellum", path, at, kind, before, after)


def test_an_entry_naming_a_kind_holds_only_that_kind_and_only_its_exact_path():
    """A removed constraint and a changed one at one path are two symptoms: an entry naming ``removed`` holds the
    first and leaves the second unregistered, one naming no kind holds both. A path is the entry's exactly: its
    ``[*]`` is the step itself, never a pattern, so a path another document or position would write differently is
    not held."""
    entry = registers.Entry(
        id="constraint-removed",
        defect=13,
        part="leaf guards",
        check="proof4",
        artifact="form:*@vellum",
        path=BIND,
        document="producer.plain",
        control="constraint-removed",
        kind="removed",
    )
    removed, changed = _constraint("removed"), _constraint("changed")
    assert entry.matches(removed) and not entry.matches(changed)
    result = registers.reconcile("proof4", "producer.plain", [removed, changed], (entry,))
    assert result.unregistered == [changed] and not result.holds
    assert "constraint-removed" in result.registered
    every_kind = replace(entry, id="constraint", kind=None)
    assert every_kind.matches(removed) and every_kind.matches(changed)
    assert registers.reconcile("proof4", "producer.plain", [removed, changed], (every_kind,)).holds
    # A glob would read the entry's ``[*]`` as a character class and ``*`` as any run: the path is not a pattern.
    elsewhere = _constraint("removed", path="/html/head[*]/model[*]/bind[@nodeset=/data/*/item]/@constraint")
    assert not entry.matches(elsewhere)
    assert not entry.matches(replace(removed, path="/html/head[1]/model[*]/bind[@nodeset=/data/*]/@constraint"))


@pytest.mark.parametrize(
    ("one", "other", "meet"),
    [
        ("form:*@vellum@*", "form:0.0@*", True),
        ("connect@B-edit@*", "connect@*@minimum", True),
        ("form:?.0@vellum", "form:0.?@vellum", True),
        ("app.json", "app.json", True),
        ("form:*@vellum", "form:*@formplayer", False),
        ("connect@B-edit@*", "connect@A@*", False),
        ("form:?@vellum", "form:00@vellum", False),
    ],
)
def test_two_artifact_patterns_share_a_class_where_some_name_matches_both(one, other, meet):
    """The gate's note on a live and a fixed entry of one class reads their artifacts as patterns that meet: two
    globs can both match a name though neither matches the other as written."""
    assert registers.globs_meet(one, other) is meet
    assert registers.globs_meet(other, one) is meet
    live = registers.Entry(
        id="live", defect=20, part="a part", check="proof4", artifact=one, path="/x", document="a", control="c"
    )
    assert live.shares_class(replace(live, id="fixed", artifact=other)) is meet


FIXED = {key: value for key, value in GOOD.items() if key != "document"}


@pytest.mark.parametrize(
    ("change", "refusal"),
    [
        ({"document": "targeted.defect-1"}, "names a document, and a fixed entry names none"),
        ({"check": "proof9"}, "is not one of"),
        ({"check": UNHELD}, "has no test holding its differences"),
        ({"path": "modules/*/forms/*/unique_id"}, "structural path from the artifact's root"),
        ({"control": "no-such-control"}, "does not exist"),
        ({"values": {"before": "a"}}, "exactly before and after"),
        ({"kind": "moved"}, "or left out for every kind"),
        ({"fixed": 3}, "beyond them"),
    ],
    ids=["document", "unknown-check", "unheld-check", "relative-path", "missing-control", "values-shape", "kind", "pr"],
)
def test_the_fixed_register_loader_refuses_an_entry_it_cannot_hold_on_its_control(tmp_path, change, refusal, unheld):
    """A fixed entry is a known-defect entry without its document, checked as one is: its check, path, kind and
    values, and its control, the one place it is held. It carries no document (a fixed defect's class on a
    document is a regression, never an owner's) and no field the known register does not carry."""
    controls = tmp_path / "controls"
    (controls / FIXED["control"]).mkdir(parents=True)
    accepted = registers.load_fixed_defects(_write(tmp_path / "good.json", [FIXED]), controls=controls)
    assert [(entry.id, entry.document) for entry in accepted] == [(FIXED["id"], None)]
    with pytest.raises(registers.RegisterError) as refused:
        registers.load_fixed_defects(_write(tmp_path / "bad.json", [{**FIXED, **change}]), controls=controls)
    assert refusal in str(refused.value)


def test_an_id_is_in_one_register_only_and_a_control_holds_one_fixed_class_once(tmp_path):
    controls = tmp_path / "controls"
    (controls / FIXED["control"]).mkdir(parents=True)
    path = _write(tmp_path / "fixed.json", [FIXED])
    known = registers.load_known_defects(_write(tmp_path / "known.json", [GOOD]), controls=controls)
    with pytest.raises(registers.RegisterError, match="An id is in one register only"):
        registers.load_fixed_defects(path, known=known, controls=controls)
    for twice, refusal in (
        ([FIXED, dict(FIXED)], "share the id"),
        ([FIXED, {**FIXED, "id": "again"}], "holds the class"),
    ):
        with pytest.raises(registers.RegisterError, match=refusal):
            registers.load_fixed_defects(_write(tmp_path / "twice.json", twice), controls=controls)
    # The same class on another control, or pinned to other values, is another entry.
    (controls / "elsewhere").mkdir()
    pinned = {**FIXED, "id": "pinned", "values": {"before": "a", "after": "b"}}
    found = registers.load_fixed_defects(
        _write(tmp_path / "three.json", [FIXED, {**FIXED, "id": "elsewhere", "control": "elsewhere"}, pinned]),
        controls=controls,
    )
    assert len(found) == 3


def test_the_fixed_register_beside_a_named_register_is_empty_where_there_is_none(tmp_path, monkeypatch):
    """A harness self-test names a register of its own (``PROOF_KNOWN_DEFECTS``) and writes no fixed one, so the
    fixed register beside it reads as empty, never the lane's own, whose controls its corpus does not hold; the
    lane's own must exist."""
    known = _write(tmp_path / "known-defects.json", [])
    monkeypatch.setenv("PROOF_KNOWN_DEFECTS", str(known))
    assert registers.fixed_defects_path() == tmp_path / "fixed-defects.json"
    assert registers.load_fixed_defects() == ()
    controls = tmp_path / "controls"
    (controls / FIXED["control"]).mkdir(parents=True)
    _write(tmp_path / "fixed-defects.json", [FIXED])
    assert [entry.id for entry in registers.load_fixed_defects(controls=controls)] == [FIXED["id"]]
    monkeypatch.delenv("PROOF_KNOWN_DEFECTS")
    assert registers.fixed_defects_path() == registers.FIXED_DEFECTS
    with pytest.raises(registers.RegisterError, match="does not exist"):
        registers.load_fixed_defects(tmp_path / "absent.json")


def test_private_identity_moves_never_read_the_lanes_witnesses(tmp_path, monkeypatch):
    """A nested corpus has its own migrations; the repository's moves cannot reject its absent witnesses or
    accept its differences. A supplied private move still has to name a witness in that corpus."""
    known = _write(tmp_path / "known-defects.json", [])
    monkeypatch.setenv("PROOF_KNOWN_DEFECTS", str(known))
    assert registers.load_identity_moves(witnesses=set()) == ()
    move = {"defect": 1, "entity": "form:*", "path": "/xmlns", "documents": ["private-witness"]}
    private = _write(tmp_path / "identity-moves.json", [move])
    assert registers.load_identity_moves(witnesses={"private-witness"}) == (
        registers.IdentityMove(1, "form:*", "/xmlns", frozenset({"private-witness"})),
    )
    with pytest.raises(registers.RegisterError, match="names private-witness, which is no migration witness"):
        registers.load_identity_moves(witnesses=set())
    _write(private, [])
    assert registers.load_identity_moves(witnesses=set()) == ()
    # Explicit paths and the ordinary lane fail closed, including with a private override in the environment.
    absent = tmp_path / "absent.json"
    with pytest.raises(registers.RegisterError, match="does not exist"):
        registers.load_identity_moves(absent)
    monkeypatch.delenv("PROOF_KNOWN_DEFECTS")
    assert registers.identity_moves_path() == registers.IDENTITY_MOVES
    monkeypatch.setattr(registers, "IDENTITY_MOVES", absent)
    with pytest.raises(registers.RegisterError, match="does not exist"):
        registers.load_identity_moves()


def _named_controls(controls, known_defects, fixed_defects, walk_stops):
    """The control directories under ``controls``, and the controls the registers' entries and the walk-stops
    list's ``control`` entries name, each list loaded as a run loads it."""
    directories = {path.name for path in controls.iterdir() if path.is_dir()}
    known = registers.load_known_defects(known_defects, controls=controls)
    fixed = registers.load_fixed_defects(fixed_defects, known=known, controls=controls)
    held = stops.load(walk_stops, controls=directories)
    return directories, {entry.control for entry in (*known, *fixed)}, stops.control_names(held)


def test_every_control_directory_is_named_by_an_entry_of_one_of_the_two_registers_or_a_held_stop():
    """The orphan test: a control runs only while an entry names it (``cases.control_params``,
    ``proof.store.queue.control_groups``), an entry of either register or a ``control`` entry of the walk-stops
    list (``test_stops._controls``), so a directory none of them names runs nowhere, silently, and a register entry
    naming a directory that is gone is never held (the walk-stops list refuses such an entry as it loads)."""
    directories, named, stopped = _named_controls(
        registers.CONTROLS, registers.KNOWN_DEFECTS, registers.FIXED_DEFECTS, stops.WALK_STOPS
    )
    assert not directories - named - stopped, (
        f"proof/controls holds {sorted(directories - named - stopped)}, which no entry of proof/known-defects.json"
        " or proof/fixed-defects.json names, nor a control entry of proof/walk-stops.json, so no run reads it. Name"
        " it from the entries it retains the symptom of, or remove the directory with the last entry that named it."
    )
    assert not named - directories


def test_a_control_only_a_held_stop_names_is_named(tmp_path):
    """A control whose every register entry is gone and whose walks still stop where its ``control`` entry holds
    them runs for the stops check (``proof.store.queue.stop_controls``), so the orphan test counts it as named."""
    controls = tmp_path / "controls"
    (controls / "stopped").mkdir(parents=True)
    walk_stops = _write(
        tmp_path / "walk-stops.json",
        [{"control": "stopped", "reader": "formplayer", "cause": "notification:x", "reason": "Because."}],
    )
    known, fixed = _write(tmp_path / "known.json", []), _write(tmp_path / "fixed.json", [])
    directories, named, stopped = _named_controls(controls, known, fixed, walk_stops)
    assert (directories, named, stopped) == ({"stopped"}, set(), {"stopped"})
    _, _, stopped = _named_controls(controls, known, fixed, _write(tmp_path / "none.json", []))
    assert directories - stopped == {"stopped"}


ALERT = "/html/body[*]/input[*]/alert[*]"


def _alert(document, artifact="form:0.0@vellum@B", after="<alert/>"):
    return Difference("proof4", document, artifact, ALERT, "/html/body[1]/input[1]/alert[1]", "added", None, after)


def _fixed_entry(**change):
    entry = registers.Entry(
        id="d52-form-alert",
        defect=52,
        part="validation message with an output",
        check="proof4",
        artifact="form:*@vellum@*",
        path=ALERT,
        document=None,
        control="ctrl",
    )
    return replace(entry, **change)


def _control_evidence(out, monkeypatch, differences, control="ctrl"):
    monkeypatch.setenv("PROOF_OUT", str(out))
    document = Document(id=control, source="control", root=out, kind="control")
    cases.evidence("proof4", document, [replace(d, document=control) for d in differences])
    return out


def test_a_fixed_entry_is_held_on_its_control_and_fails_by_name_where_it_stops_showing(tmp_path, monkeypatch):
    """The fixed entry's whole contract: it must still show on its control, by every run that runs it, and each
    one is needed. Failures it catches: a fix that also blinds the check on the retained pre-fix inputs, a control
    whose check never ran passing, and a fixed entry dropped with no run noticing."""
    form, source = _fixed_entry(), _fixed_entry(id="d52-source-alert", artifact="source:form:*@vellum@*")
    shown = [_alert("ctrl"), _alert("ctrl", artifact="source:form:0.0@vellum@B")]
    held = _control_evidence(tmp_path / "held", monkeypatch, shown)
    assert registers.verify_evidence([held], (), fixed=(form, source)) == []
    # Removing any one fixed entry's evidence fails that entry alone, under its control's group.
    for entry, kept in ((form, shown[1:]), (source, shown[:1])):
        gone = _control_evidence(tmp_path / entry.id, monkeypatch, kept)
        [(problem, groups)] = registers.held_evidence([gone], (), fixed=(form, source))
        assert groups == ("control:ctrl",)
        assert problem == (
            f"The fixed-defect entry {entry.id}'s control ctrl no longer shows proof4 {entry.artifact} {ALERT}."
        )
    # A run in which the control's check never ran holds nothing there.
    other = _control_evidence(tmp_path / "other", monkeypatch, shown, control="another")
    problems = registers.verify_evidence([other], (), fixed=(form,))
    assert problems == [
        "The fixed-defect entry d52-form-alert retains its control ctrl, and no shard ran proof4 on it, so nothing"
        " shows the check still sees the symptom there."
    ]
    # A run over documents named by hand holds the fixed entries of the controls it ran, and leaves the rest.
    assert registers.verify_evidence([other], (), fixed=(form,), selected={"doc"}, ran_controls={"another"}) == []
    assert registers.verify_evidence([other], (), fixed=(form,), selected={"doc"}, ran_controls={"ctrl"}) != []
    assert registers.held_fixed((form, source), selected={"doc"}, ran_controls={"ctrl"}) == (form, source)
    assert registers.held_fixed((form, source), selected={"doc"}, ran_controls=set()) == ()


def test_a_pinned_fixed_entry_matches_its_values_on_its_control():
    pinned = _fixed_entry(values={"before": None, "after": "<alert/>"})
    assert pinned.matches(_alert("ctrl")) and pinned.matches(_alert("any document"))
    assert not pinned.matches(_alert("ctrl", after="<alert ref='x'/>"))


def test_a_fixed_class_on_a_document_fails_as_unregistered_and_says_which_fixed_defect_it_is(tmp_path, monkeypatch):
    """A fixed entry is never an owner on a corpus document: a difference of its class there is a regression, or a
    new symptom in the same class, and fails as one no live entry holds, with the fixed defect named. A live entry
    of the class beside it holds the difference, and the fixed entry owns nothing."""
    fixed = (_fixed_entry(),)
    result = registers.reconcile("proof4", "producer.plain", [_alert("producer.plain")], (), fixed=fixed)
    assert not result.holds and result.registered == {} and result.returned == list(fixed)
    assert (
        "Some of them are in the class of fixed defect 52 (d52-form-alert: proof4 form:*@vellum@* "
        f"{ALERT}): the defect is back, or this is a new symptom in the same class."
    ) in result.explain()
    live = replace(fixed[0], id="d99-live", defect=99, document="producer.plain", control="live")
    held = registers.reconcile("proof4", "producer.plain", [_alert("producer.plain")], (live,), fixed=fixed)
    assert held.holds and set(held.registered) == {"d99-live"} and held.returned == []
    # The evidence of a run reads the same: the document's difference fails, labelled, by the document's group.
    out = tmp_path / "out"
    monkeypatch.setenv("PROOF_OUT", str(out))
    cases.evidence("proof4", Document(id="producer.plain", source="corpus", root=out), [_alert("producer.plain")])
    _control_evidence(out, monkeypatch, [_alert("ctrl")])
    [(problem, groups)] = registers.held_evidence([out], (), fixed=fixed)
    assert groups == ("corpus:producer.plain",) and "class of fixed defect 52" in problem


def test_a_control_holds_its_fixed_entries_beside_its_live_ones(tmp_path, monkeypatch):
    """``cases.hold`` on a control holds the fixed entries naming it with the live ones it is given, so a check's
    test module needs no second register; and on a document it names the fixed class of an unregistered
    difference."""
    monkeypatch.setenv("PROOF_OUT", str(tmp_path))
    monkeypatch.setattr(cases, "load_fixed", lambda: (_fixed_entry(),))
    control = Document(id="ctrl", source="control", root=tmp_path, kind="control")
    cases.hold("proof4", control, [_alert("ctrl")], ())
    with pytest.raises(AssertionError, match="no longer shows"):
        cases.hold("proof4", control, [], ())
    document = Document(id="producer.plain", source="corpus", root=tmp_path)
    with pytest.raises(AssertionError, match="class of fixed defect 52"):
        cases.hold("proof4", document, [_alert("producer.plain")], ())


def test_a_run_without_the_readers_leaves_a_fixed_served_reader_entry_to_the_nightly(tmp_path, monkeypatch):
    reader = _fixed_entry(id="d9-formplayer", check="proof3", artifact="formplayer@B", path="/runs/*/screen")
    held = _control_evidence(tmp_path, monkeypatch, [_alert("ctrl")])
    fixed = (_fixed_entry(), reader)
    assert registers.verify_evidence([held], (), fixed=fixed, readers=False) == []
    assert registers.held_fixed(fixed, readers=False) == (fixed[0],)
    [problem] = registers.verify_evidence([held], (), fixed=fixed, readers=True)
    assert "d9-formplayer retains its control ctrl, and no shard ran proof3 on it" in problem


def test_two_entries_with_one_id_are_refused(tmp_path):
    controls = tmp_path / "controls"
    (controls / GOOD["control"]).mkdir(parents=True)
    with pytest.raises(registers.RegisterError) as refused:
        registers.load_known_defects(_write(tmp_path / "twice.json", [GOOD, dict(GOOD)]), controls=controls)
    assert "share the id" in str(refused.value)


@pytest.fixture(scope="module")
def known_differences(hq, core_runner):
    (_, identities_a), (_, identities_b) = suite_app.identity_change(core_runner)
    found = compare_identities(identities_a, identities_b, document="suite-app")
    assert {(d.artifact, d.path, d.at, d.kind) for d in found} == suite_app.CHANGED
    return found


def _register(differences):
    """One entry per class of the differences, each naming the suite app."""
    classes = sorted({(d.check, d.artifact, d.path) for d in differences})
    return tuple(
        registers.Entry(
            id=f"class-{index}",
            defect=0,
            part=f"{artifact} {path}",
            check=check,
            artifact=artifact,
            path=path,
            document="suite-app",
            control=f"class-{index}",
        )
        for index, (check, artifact, path) in enumerate(classes)
    )


def test_a_register_naming_every_class_holds(known_differences):
    result = registers.reconcile("proof1", "suite-app", known_differences, _register(known_differences))
    assert result.holds, result.explain()


def test_removing_any_one_entry_fails(known_differences):
    """The plan's control: a copy of the register with one entry removed must fail."""
    register = _register(known_differences)
    assert len(register) == 3
    for removed in register:
        copy = tuple(entry for entry in register if entry is not removed)
        result = registers.reconcile("proof1", "suite-app", known_differences, copy)
        assert not result.holds
        assert {(d.artifact, d.path) for d in result.unregistered} == {(removed.artifact, removed.path)}
        assert "no known-defect entry names" in result.explain()


def test_a_fixed_defect_left_listed_fails(known_differences):
    stale = registers.Entry(
        id="fixed",
        defect=1,
        part="module ids",
        check="proof1",
        artifact="app.json",
        path="/modules/*/unique_id",
        document="suite-app",
        control="fixed",
    )
    result = registers.reconcile("proof1", "suite-app", known_differences, (*_register(known_differences), stale))
    assert not result.holds and result.unseen == [stale]
    assert "no longer shows it there" in result.explain()


def test_an_entry_another_already_covers_fails(known_differences):
    register = _register(known_differences)
    wildcard = registers.Entry(
        id="every-form",
        defect=0,
        part="every form's case updates",
        check="proof1",
        artifact="form:*",
        path="/case_updates/*/*",
        document="suite-app",
        control="every-form",
    )
    result = registers.reconcile("proof1", "suite-app", known_differences, (*register, wildcard))
    assert not result.holds
    assert {entry.id for entry in result.redundant} >= {"every-form"}


def test_pinned_values_match_only_their_values_on_their_document(known_differences):
    option = next(d for d in known_differences if d.path == "/questions/*/options/*")
    pinned = registers.Entry(
        id="option",
        defect=0,
        part="option",
        check="proof1",
        artifact="form:0.0",
        path=option.path,
        document="suite-app",
        control="option",
        values={"before": option.before, "after": option.after},
    )
    assert pinned.matches(option)
    assert not registers.Entry(**{**pinned.__dict__, "values": {"before": option.before, "after": "z"}}).matches(option)
    assert not registers.Entry(**{**pinned.__dict__, "document": "another"}).matches(option)


def test_a_pinned_entry_holds_its_values_alone_beside_its_class_unpinned():
    """Contract: an entry pinning exact values on its targeted document owns what it matches, so one class can
    hold two defects, one pinned where its values are fixed by hand and one unpinned everywhere else, and
    neither is redundant. Failure it catches: the unpinned entry also owning the pinned one's difference, which
    leaves the pinned entry redundant and the split impossible, or the pinned entry swallowing a difference whose
    values it does not pin."""
    sorted_path = "/walks/*/steps/*/list/sorted/*"

    def sorted_by(before, after, document="targeted.sort"):
        return Difference(
            "proof3", document, "android@local.ccz", sorted_path, "/walks/m0/steps/1/list/sorted/Zone", "changed",
            before, after,
        )  # fmt: skip

    unpinned = registers.Entry(
        id="sort-keys",
        defect=51,
        part="sort keys",
        check="proof3",
        artifact="android@local.ccz",
        path=sorted_path,
        document="producer.sorted",
        control="producer.sorted",
        kind="changed",
    )
    pinned = replace(
        unpinned, id="label-order", defect=10, document="targeted.sort", control="targeted.sort",
        values={"before": "a | b", "after": "b | a"},
    )  # fmt: skip
    label, other = sorted_by("a | b", "b | a"), sorted_by("c | d", "d | c")
    result = registers.reconcile("proof3", "targeted.sort", [label, other], (unpinned, pinned))
    assert result.registered == {"label-order": [label], "sort-keys": [other]}
    assert result.holds, result.explain()
    # Where only the pinned values show, the unpinned entry holds nothing there and names another document, so the
    # check holds; and the pinned entry is never redundant beside the class it narrows.
    result = registers.reconcile("proof3", "targeted.sort", [label], (unpinned, pinned))
    assert result.registered == {"label-order": [label]} and result.holds, result.explain()
    # Elsewhere the unpinned entry holds the class whatever the values, and the pinned one holds nothing.
    elsewhere = sorted_by("a | b", "b | a", document="producer.sorted")
    result = registers.reconcile("proof3", "producer.sorted", [elsewhere], (unpinned, pinned))
    assert result.registered == {"sort-keys": [elsewhere]} and result.holds, result.explain()
    # Without its values pinned the narrower entry is left redundant: the reason a split pins them.
    result = registers.reconcile("proof3", "targeted.sort", [label], (unpinned, replace(pinned, values=None)))
    assert [entry.id for entry in result.redundant] == ["label-order"] and not result.holds


def test_proof1_accepts_exactly_the_identity_moves_the_register_names(known_differences, tmp_path):
    move = {"defect": 1, "entity": "case_types", "path": "/*/properties/*", "documents": ["suite-app"]}
    moves = registers.load_identity_moves(_write(tmp_path / "moves.json", [move]))
    accepted, rest = registers.accepted_moves(known_differences, moves, "suite-app")
    assert {(d.artifact, d.path) for d in accepted} == {("case_types", "/*/properties/*")}
    assert {(d.artifact, d.path) for d in rest} == {
        ("form:0.0", "/questions/*/options/*"),
        ("form:0.0", "/case_updates/*/*"),
    }
    with pytest.raises(registers.RegisterError):
        registers.load_identity_moves(_write(tmp_path / "bad.json", [{"defect": 1, "entity": "case_types"}]))


def test_an_identity_move_holds_only_on_the_witnesses_it_names(tmp_path):
    """A move accepts its difference on a migration witness it names and on no other document, so a path a
    migration moves is never accepted where the current code alone exported both states. The plausible failures: a
    move that accepts its path on every document (the register would hide a regression of that identity wherever it
    shows), and a loader that takes a move scoped to nothing or to a document that is no witness."""
    move = {"defect": 1, "entity": "form:*", "path": "/xmlns", "documents": ["targeted-migration-one"]}
    moves = registers.load_identity_moves(
        _write(tmp_path / "moves.json", [move]), witnesses={"targeted-migration-one", "targeted-migration-two"}
    )
    assert moves == (registers.IdentityMove(1, "form:*", "/xmlns", frozenset({"targeted-migration-one"})),)
    moved = Difference("proof1", "targeted-migration-one", "form:0.0", "/xmlns", "/xmlns", "changed", "a", "b")
    elsewhere = replace(moved, document="producer.one")
    accepted, rest = registers.accepted_moves([moved], moves, "targeted-migration-one")
    assert accepted == [moved] and rest == []
    accepted, rest = registers.accepted_moves([elsewhere], moves, "producer.one")
    assert accepted == [] and rest == [elsewhere]
    # Another witness the move does not name keeps its difference too.
    assert registers.accepted_moves([moved], moves, "targeted-migration-two") == ([], [moved])
    unscoped = {key: value for key, value in move.items() if key != "documents"}
    for raw in (unscoped, {**move, "documents": []}, {**move, "documents": [1]}):
        with pytest.raises(registers.RegisterError, match="as a non-empty list of document ids"):
            registers.load_identity_moves(_write(tmp_path / "bad.json", [raw]))
    with pytest.raises(registers.RegisterError, match="names producer.one, which is no migration witness"):
        registers.load_identity_moves(
            _write(tmp_path / "bad.json", [{**move, "documents": ["producer.one"]}]),
            witnesses={"targeted-migration-one"},
        )


def test_a_control_must_keep_showing_each_symptom_its_entries_name(known_differences, tmp_path, monkeypatch):
    """Every entry reproduces on its control: the check run on the retained inputs must still show it."""
    monkeypatch.setenv("PROOF_OUT", str(tmp_path))
    control = Document(id="class-0", source="control", root=tmp_path, kind="control")
    register = tuple(replace(entry, document="targeted.suite-app") for entry in _register(known_differences))
    on_control = [replace(difference, document=control.id) for difference in known_differences]

    cases.hold("proof1", control, on_control, register)  # class-0's symptom is among them

    shown = register[0]
    fixed = [d for d in on_control if not (d.artifact == shown.artifact and d.path == shown.path)]
    with pytest.raises(AssertionError, match="no longer shows"):
        cases.hold("proof1", control, fixed, register)


def _write_evidence(out, monkeypatch, differences, document, control):
    monkeypatch.setenv("PROOF_OUT", str(out))
    if document is not None:
        cases.evidence("proof1", document, [replace(d, document=document.id) for d in differences])
    if control is not None:
        cases.evidence("proof1", control, [replace(d, document=control.id) for d in differences])
    return out


def test_a_run_holds_only_when_every_entry_was_seen_on_its_document_and_control(
    known_differences, tmp_path, monkeypatch
):
    document = Document(id="targeted.suite-app", source="targeted", root=tmp_path)
    register = tuple(
        replace(entry, document=document.id, control="suite-app") for entry in _register(known_differences)
    )
    control = Document(id="suite-app", source="control", root=tmp_path, kind="control")

    complete = _write_evidence(tmp_path / "complete", monkeypatch, known_differences, document, control)
    assert registers.verify_evidence([complete], register) == []

    # Two shards' evidence together hold as one run does.
    shard_1 = _write_evidence(tmp_path / "shard-1", monkeypatch, known_differences, document, None)
    shard_2 = _write_evidence(tmp_path / "shard-2", monkeypatch, known_differences, None, control)
    assert registers.verify_evidence([shard_1, shard_2], register) == []

    # No shard ran the check on the entries' document: nothing shows the defects are still there.
    problems = registers.verify_evidence([shard_2], register)
    assert len(problems) == len(register) and all("no shard ran proof1 on targeted.suite-app" in p for p in problems)

    # No shard ran the check on the control.
    problems = registers.verify_evidence([shard_1], register)
    assert len(problems) == len(register) and all("retains its control suite-app" in p for p in problems)

    # A new difference on the document, which no entry names.
    extra = replace(known_differences[0], artifact="suite.xml", path="/suite/entry[*]", at="/suite/entry[1]")
    new = _write_evidence(tmp_path / "new", monkeypatch, [*known_differences, extra], document, control)
    assert any("no known-defect entry names" in p for p in registers.verify_evidence([new], register))

    # The control no longer shows one entry's symptom.
    shown = register[0]
    fixed = [d for d in known_differences if not (d.artifact == shown.artifact and d.path == shown.path)]
    on_fixed = _write_evidence(tmp_path / "fixed", monkeypatch, fixed, None, control)
    problems = registers.verify_evidence([shard_1, on_fixed], register)
    assert problems == [
        f"The known-defect entry {shown.id}'s control suite-app no longer shows proof1 {shown.artifact} {shown.path}."
    ]

    # A run over a sample that left the entries' document out holds each entry on its control alone, and still
    # fails one whose control no longer shows it or never ran; one that left out only other documents is held
    # as a whole run is.
    assert registers.verify_evidence([shard_2], register, unsampled={document.id}) == []
    problems = registers.verify_evidence([on_fixed], register, unsampled={document.id})
    assert problems == [
        f"The known-defect entry {shown.id}'s control suite-app no longer shows proof1 {shown.artifact} {shown.path}."
    ]
    problems = registers.verify_evidence([shard_1], register, unsampled={document.id})
    assert len(problems) == len(register) and all("retains its control suite-app" in p for p in problems)
    problems = registers.verify_evidence([shard_2], register, unsampled={"another"})
    assert len(problems) == len(register) and all("no shard ran proof1 on targeted.suite-app" in p for p in problems)


def test_a_check_no_test_holds_cannot_hold_differences(known_differences, tmp_path, monkeypatch, unheld):
    monkeypatch.setenv("PROOF_OUT", str(tmp_path))
    document = Document(id="suite-app", source="corpus", root=tmp_path)
    cases.hold("proof1", document, known_differences, _register(known_differences))
    with pytest.raises(AssertionError, match="HELD_CHECKS does not list it"):
        cases.hold(unheld, document, [], ())


def test_search_value_guards_keep_legacy_source_extensions_and_certify_new_authored_checks():
    from types import SimpleNamespace

    from proof.checks import changes

    field = "instance('search-input:results')/input/field[@name = 'client_name']"
    guard = f"""not(count({field}) and contains({field}, "'") and contains({field}, '"'))"""
    another_guard = f"""not(contains(concat({field}, '"'), "'") and contains(concat({field}, '"'), '"'))"""
    authored = f"regex({field}, '^.+$')"
    source_path = "/modules/*/search_config/properties/*/validations/*/test"
    path = "/modules/0/search_config/properties/0/validations/0/test"
    partial = Difference("source", "search-source", "app.json", source_path, path, "changed", guard, f"({guard}) and ({another_guard})")
    certified = replace(partial, before=authored, after=f"({authored}) and ({guard})")
    changed_rule = replace(certified, after=certified.after.replace("^.+$", "^[a-z]+$"))
    document = SimpleNamespace(
        id="search-source", hq_authored=True,
        first_publish_places={"search-value-guards": ("/menu/0/search_config/properties/0/validations",)},
    )
    from proof.checks import proof2

    sites = proof2.build_sites({}, {"modules": [{"search_config": {
        "properties": [{"name": "client_name"}, {"name": "other_name"}],
    }}]})
    another_prompt_guard = replace(certified, after=f"({authored}) and ({guard.replace('client_name', 'other_name')})")
    allowed, ids = changes.declared(document, "source",
                                   [partial, certified, changed_rule, another_prompt_guard], sites=sites)
    assert allowed == [partial, certified]
    assert ids == {"search-value-guards"}

    # The compiled query independently witnesses a guard on a computed
    # value. A second condition or a neighbouring field still needs its
    # own witness in the same published query.
    extra_condition = f"""contains(concat({field}, '"'), "'") and contains(concat({field}, '"'), '"')"""
    query = f"if(({extra_condition}), 'match-none()', 'match-all()')"
    query_sites = changes.merged_sites(sites, proof2.published_search_query_sites({
        "modules": [{"search_config": {"default_properties": [
            {"property": "_xpath_query", "defaultValue": query},
        ]}}],
    }))
    computed = replace(certified, after=f"({authored}) and ({another_guard})")
    unproven = replace(computed, after=f"({computed.after}) and (not(contains({field}, '!')))")
    moved = replace(computed, path=source_path, at=path.replace("properties/0", "properties/1"))
    assert changes.declared(document, "source", [computed, unproven, moved], sites=query_sites) == (
        [computed], {"search-value-guards"},
    )



def test_the_first_publish_register_loads_and_refuses_what_the_judge_cannot_hold():
    """``proof/first-publish-changes.json`` loads as the judge reads it (one object a change, each row a class of one
    of the four checks), and the loader refuses two objects of one change, two rows of one class in an object, and a
    row of any other check. The plausible failures: a register whose second object of a change silently wins, a row
    held twice, and an intent difference declared as a change."""
    from proof.checks import changes

    held = changes.load()
    assert held and len({change.change for change in held}) == len(held)
    assert all(row.check in changes.ROW_CHECKS for change in held for row in change.rows)
    row = {"check": "source", "artifact": "app.json", "path": "/name"}
    for refused, says in (
        (
            [{"change": "a", "placeKinds": ["app"], "rows": []}, {"change": "a", "placeKinds": ["app"], "rows": []}],
            "two objects of the change a",
        ),
        ([{"change": "a", "placeKinds": ["app"], "rows": [row, row]}], "twice"),
        ([{"change": "a", "placeKinds": ["app"], "rows": [{**row, "check": "intent"}]}], "names the check 'intent'"),
        ([{"change": "a", "placeKinds": ["app"], "rows": [{**row, "kind": "moved"}]}], "left out for every kind"),
    ):
        with pytest.raises(changes.ChangesError, match=says):
            changes.parse(refused)
    assert changes.parse([{"change": "a", "placeKinds": ["app"], "rows": [row]}])[0].rows[0].path == "/name"
