"""The gate decides the lane from the shards' outputs alone, on a Python with nothing but its standard library.

Contracts (``proof.lane.gate``): the gate, the lane's planner
(``proof.lane.plan``), a failed night's report (``proof.lane.report``) and
``python -m proof.checks.sharding verify`` import nothing beyond the standard
library and the proof's own standard-library modules, since they run on the
runner's Python with no image; and the gate holds when, and only when, every
block ran exactly once, every item passed, the evidence holds to the
register, and the surface block's extraction is the committed surface byte
for byte, and its verdict names each group a problem is about, with why and
the group's items. A run whose queue names the documents its sample of the corpus left out holds each
entry naming one on its control alone and says so; a run whose queue names
none holds every entry on its document as well. A run without the readers
(its queues built so, ``proof.lane.readers``) leaves the served readers'
entries to the nightly and holds every other exactly as a run with them does,
and says how many it left; a shard of the other profile fails it. A slice a
person ran by path and ``-k``, whose own queue names no documents, is held to
the documents the gate is told (``--documents``) as a run over documents
named by hand is, and a document it is told that never ran fails by name. The
plausible failures: an
import of pytest, pluggy, lxml or HQ creeping into the verify path (the gate
would die on the runner), a verdict that passes a run with a missing block,
a failed item, an unregistered difference, a stale surface or a cached group
nothing can read, every sampled run failing on the entries it could never
show, a whole run passing without seeing an entry on its document, a run
without the readers failing on the readers' entries or passing over another
entry it never saw, and a shard with the readers counted in a run without
them.

Contract (the fixed register, ``proof/fixed-defects.json``, and a held stop
on a control): the gate holds every fixed entry the run's readers hold on its
control, counts the ones it held and left, fails by the control's group where
the control no longer shows one or never ran its check, names the fixed
defect whose class an unregistered difference is in, and notes a live entry
sharing a fixed entry's class. Told a slice's documents, it holds the fixed
entries and the ``control`` stop entries of the controls the run ran, strict
both ways, and leaves and counts the rest. The plausible failures: a fixed
entry no run holds, a slice failing on every control it never ran, and a
slice passing over a control it ran that no longer shows its entry or stop.

Contract (pieces, ``proof.lane.blocks``): a document observed in pieces is a
block of its pieces and its own group, and the gate holds each of them as it
holds any group: its block ran exactly once, each piece ran its one item and
it passed, and the group after them ran every check. A piece that failed, a
piece that never ran, and a document's group that was not run because its
piece failed are each named in the verdict with why, the document's group by
its piece's name. The plausible failures: a run that passes with a piece
unrun (its document judged over records the store held from another run), a
failed piece named only as its document, so the night's issue reruns the
wrong thing, and a block of pieces two shards both ran passing because they
wrote the same.

The standard-library test runs the gate in a child interpreter started with
``-S -I`` (no site-packages, no environment) and a ``sys.path`` of the
worktree and the standard library alone, over outputs written with the
server's own writers.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import sysconfig
from pathlib import Path

import pytest

from proof.lane import blocks as lane_blocks
from proof.lane import gate
from proof.store import disk

WORKTREE = Path(__file__).resolve().parents[2]
COLLECTED = ["checks/test_bar.py::test[a]"]

# Runs in the child: imports the gate and the sharding verify, runs both, and reports what was imported.
CHILD = """
import json, sys, sysconfig
sys.path[:] = [{worktree!r}] + [path for path in sys.path if path.startswith(sysconfig.get_paths()["stdlib"])]
from proof.checks import sharding
from proof.lane import gate, plan, report
codes = [
    gate.main({gate_args!r}),
    sharding.main({verify_args!r}),
]
standard = sysconfig.get_paths()["stdlib"]
outside = sorted(
    name for name, module in sys.modules.items()
    if getattr(module, "__file__", None)
    and not module.__file__.startswith(standard)
    and not module.__file__.startswith({proof!r})
)
flags = [sys.flags.no_site, sys.flags.isolated]
print(json.dumps({{"codes": codes, "outside": outside, "path": sys.path, "flags": flags}}))
"""


@pytest.fixture(autouse=True)
def own_register(tmp_path, monkeypatch):
    """A synthetic run holds none of the register's documents or controls, so the gate holds it to a register of
    its own, empty (``proof.checks.registers.known_defects_path``); the child interpreter inherits it."""
    register = tmp_path / "known-defects.json"
    register.write_text("[]\n", encoding="utf-8")
    monkeypatch.setenv("PROOF_KNOWN_DEFECTS", str(register))
    return register


@pytest.fixture(autouse=True)
def own_stops(tmp_path, monkeypatch):
    """A synthetic run holds none of the walk-stops list's documents either, so the gate holds it to a list of its
    own, empty (``proof.checks.stops.stops_path``)."""
    held = tmp_path / "walk-stops.json"
    held.write_text("[]\n", encoding="utf-8")
    monkeypatch.setenv("PROOF_WALK_STOPS", str(held))
    return held


def _lane(tmp_path, *, outcome="passed", surface=b'{"items": {}}\n', differences=(), with_surface_block=True):
    """One shard's output with a document block and the surface block, and the queue they ran."""
    output = tmp_path / "out"
    document = lane_blocks.Block(lane_blocks.block_id(["corpus:a"]), 2.0, (lane_blocks.QueuedGroup("corpus:a"),))
    blocks = [document]
    record = lane_blocks.group_record(
        group="corpus:a", fresh=False, collected=COLLECTED, outcomes={COLLECTED[0]: outcome}, worker=1
    )
    directory = lane_blocks.block_dir(output, document.id)
    lane_blocks.write_json(
        directory / lane_blocks.MANIFEST, lane_blocks.manifest(document, phase="main", shard="s1", groups=[record])
    )
    evidence = {"check": "bar", "document": "a", "kind": "corpus", "differences": list(differences)}
    lane_blocks.write_json(directory / "checks" / "bar" / "corpus-a.json", evidence)
    if with_surface_block:
        block = lane_blocks.Block(lane_blocks.block_id(["surface"]), 60.0, (lane_blocks.QueuedGroup("surface"),))
        blocks.append(block)
        nodes = ["surface/test_flags.py::test"]
        surface_record = lane_blocks.group_record(
            group="surface", fresh=False, collected=nodes, outcomes={nodes[0]: "passed"}, worker=2
        )
        surface_dir = lane_blocks.block_dir(output, block.id)
        lane_blocks.write_json(
            surface_dir / lane_blocks.MANIFEST,
            lane_blocks.manifest(block, phase="early", shard="s1", groups=[surface_record]),
        )
        (surface_dir / "surface").mkdir()
        (surface_dir / "surface" / "surface.json").write_bytes(surface)
    lane_blocks.write_json(
        output / lane_blocks.SERVE,
        {"exit": 0, "phases": [{"phase": "main", "collected": {"digest": "d"}, "unaccounted": []}]},
    )
    queue = tmp_path / "queue.json"
    lane_blocks.write_json(queue, lane_blocks.queue_json(lane_blocks.Queue(tuple(blocks))))
    committed = tmp_path / "committed-surface.json"
    committed.write_bytes(b'{"items": {}}\n')
    return output, queue, committed


def _run(output, queue, committed, **extra):
    queues = [("main", lane_blocks.load_queue(queue))]
    return gate.gate([output], queues, committed=committed, **extra)


def test_the_gate_and_the_sharding_verify_import_only_the_standard_library(tmp_path):
    output, queue, committed = _lane(tmp_path)
    summary = tmp_path / "summary.json"
    gate_args = [str(output), "--queue", str(queue), "--surface", str(committed), "--summary", str(summary)]
    program = CHILD.format(
        worktree=str(WORKTREE),
        proof=str(WORKTREE / "proof") + "/",
        gate_args=gate_args,
        verify_args=["verify", "--queue", str(queue), str(output)],
    )
    completed = subprocess.run(
        [sys.executable, "-S", "-I", "-c", program],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr[-4000:]
    report = json.loads(completed.stdout.strip().splitlines()[-1])
    assert report["flags"] == [1, 1]
    standard = sysconfig.get_paths()["stdlib"]
    assert all(path == str(WORKTREE) or path.startswith(standard) for path in report["path"]), report["path"]
    assert report["outside"] == [], f"The gate imported beyond the standard library: {report['outside']}"
    assert report["codes"] == [0, 0], completed.stdout
    assert json.loads(summary.read_text())["holds"] is True


def test_the_gate_holds_a_run_that_ran_everything_once_with_every_item_passing_and_the_surface_unchanged(tmp_path):
    result = _run(*_lane(tmp_path))
    assert result["holds"], result
    assert result["sections"]["surface"]["verdict"] == "equal"
    assert result["sections"]["tests"]["items"] == 2


def test_hosted_shard_failure_cannot_write_a_winning_verdict_even_when_other_shards_did_all_the_work(tmp_path):
    output, queue, surface = _lane(tmp_path)
    summary = tmp_path / "verdict.json"
    args = ["--queue", str(queue), "--surface", str(surface), "--summary", str(summary), "--shards-result"]
    for status, directories, holds, items in (
        ("success", [output], True, 2),
        ("failure", [output], False, 2),
        ("failure", [], False, 0),
        ("success", [], False, 0),
    ):
        assert gate.main([*map(str, directories), *args, status]) == (0 if holds else 1)
        result = json.loads(summary.read_text())
        assert result["holds"] is holds
        assert result["sections"]["hostedShards"]["holds"] == (status == "success")
        assert result["sections"]["tests"]["items"] == items
        assert result["sections"]["exactlyOnce"]["holds"] == bool(directories)


def test_a_successful_hosted_matrix_can_read_every_queued_result_from_the_store(tmp_path):
    surface = b'{"items": {}}\n'
    evidence = json.dumps({"check": "bar", "document": "a", "kind": "corpus", "differences": []}).encode()
    committed = tmp_path / "surface.json"
    committed.write_bytes(surface)
    cached = (
        lane_blocks.CachedGroup("surface", {"outcome": "surface-key"}),
        lane_blocks.CachedGroup("corpus:a", {"outcome": "document-key", "bar": "bar-key"}),
    )
    queues = [("main", lane_blocks.Queue((), cached))]
    store = tmp_path / "store"
    index = disk.empty_index()
    index["groups"]["surface-key"] = {
        "items": {"surface/test_surface.py::test_extraction": "passed"},
        "surface": disk.digest_of(surface),
    }
    index["groups"]["document-key"] = {"items": {COLLECTED[0]: "passed"}}
    index["judgments"]["bar-key"] = disk.digest_of(evidence)
    disk.write_snapshot(store, index, {disk.digest_of(value): value for value in (surface, evidence)}.get)

    result = gate.gate([], queues, store=store, committed=committed, shards_result="success")
    assert result["holds"] and result["sections"]["surface"]["verdict"] == "equal"
    assert result["sections"]["exactlyOnce"]["blocks"] == 0
    missing = gate.gate([], queues, store=tmp_path / "empty", committed=committed, shards_result="success")
    assert not missing["holds"] and missing["sections"]["surface"]["verdict"] == "missing"


def test_the_gate_fails_a_failed_item_and_one_whose_setup_or_teardown_failed(tmp_path):
    for outcome in ("failed", "error"):
        result = _run(*_lane(tmp_path / outcome, outcome=outcome))
        assert not result["holds"] and not result["sections"]["tests"]["holds"], outcome
        assert f"{COLLECTED[0]} ({outcome})" in "\n".join(result["sections"]["tests"]["problems"])
        assert result["sections"]["exactlyOnce"]["holds"]
    for outcome in ("skipped", "xfailed"):
        assert _run(*_lane(tmp_path / outcome, outcome=outcome))["sections"]["tests"]["holds"], outcome


def test_the_gate_names_every_failing_item_once_with_each_outcome_it_ended_in(tmp_path):
    """The aggregate is where a run's failures are read, so its tests section names every failing item, past any
    count a log would cut, and each once, however many counted runs failed it (here a document's group and a
    package group that collected the same item), with every outcome it ended in. The plausible failures: a list
    cut at its first few dozen, which hid most of a run's failures, and one item listed once per run."""
    output, queue, committed = _lane(tmp_path)
    nodes = [f"checks/test_bar.py::test[d{index:02}]" for index in range(60)]
    shared = nodes[0]
    package = lane_blocks.Block(lane_blocks.block_id(["proof/checks"]), 1.0, (lane_blocks.QueuedGroup("proof/checks"),))
    record = lane_blocks.group_record(
        group="proof/checks", fresh=False, collected=nodes, outcomes=dict.fromkeys(nodes, "failed"), worker=1
    )
    lane_blocks.write_json(
        lane_blocks.block_dir(output, package.id) / lane_blocks.MANIFEST,
        lane_blocks.manifest(package, phase="main", shard="s1", groups=[record]),
    )
    document = lane_blocks.block_dir(output, lane_blocks.block_id(["corpus:a"])) / lane_blocks.MANIFEST
    manifest = json.loads(document.read_text())
    manifest["groups"][0]["collected"] = [shared]
    manifest["groups"][0]["outcomes"] = {shared: "error"}
    document.write_text(json.dumps(manifest))
    value = json.loads(queue.read_text())
    value["blocks"].append(lane_blocks.queue_json(lane_blocks.Queue((package,)))["blocks"][0])
    queue.write_text(json.dumps(value))

    tests = _run(output, queue, committed)["sections"]["tests"]
    assert not tests["holds"]
    assert tests["problems"][0] == "60 distinct items of the 62 run failed:"
    listed = tests["problems"][1:]
    assert listed == [f"  {shared} (error, failed)"] + [f"  {node} (failed)" for node in nodes[1:]]
    # The job summary lists them all too.
    assert all(line.strip() in gate._markdown({"sections": {"tests": tests}}) for line in listed)


def test_the_gate_fails_a_difference_the_register_does_not_hold(tmp_path):
    difference = {
        "check": "bar",
        "document": "a",
        "artifact": "upload",
        "path": "/x",
        "at": "/x",
        "kind": "changed",
        "before": 1,
        "after": 2,
    }
    result = _run(*_lane(tmp_path, differences=[difference]))
    assert not result["sections"]["register"]["holds"]
    assert result["sections"]["tests"]["holds"]


def _stopped(output, shown):
    """The stops check's evidence of document ``a`` in the run's document block: each a reader and a cause."""
    [directory] = [directory for directory, record in lane_blocks.read_manifests(output) if record["phase"] == "main"]
    record = {"check": "stops", "document": "a", "kind": "corpus", "differences": []}
    record["stops"] = [{"reader": reader, "cause": cause} for reader, cause in shown]
    lane_blocks.write_json(directory / "checks" / "stops" / "corpus-a.json", record)
    return directory / "checks" / "stops" / "corpus-a.json"


def test_the_gate_fails_by_name_a_stop_the_list_does_not_hold_and_a_held_stop_no_run_showed(tmp_path, own_stops):
    output, queue, committed = _lane(tmp_path)
    evidence = _stopped(output, [("preview", "form-held")])
    unheld = _run(output, queue, committed)
    assert not unheld["holds"] and not unheld["sections"]["stops"]["holds"]
    assert unheld["sections"]["register"]["holds"] and unheld["sections"]["tests"]["holds"]
    [problem] = unheld["sections"]["stops"]["problems"]
    assert problem.startswith("a: a run of the Web Apps client in App Preview stops for form-held")
    # The verdict names the document's group for whoever reruns it.
    assert [(entry["group"], entry["why"]) for entry in unheld["failing"]] == [("corpus:a", [problem])]

    entry = {"document": "a", "reader": "preview", "cause": "form-held", "reason": "Because."}
    own_stops.write_text(json.dumps([entry]), encoding="utf-8")
    held = _run(output, queue, committed)
    assert held["holds"] and held["sections"]["stops"]["held"] == 1, held["sections"]["stops"]

    _stopped(output, [])
    [stale] = _run(output, queue, committed)["sections"]["stops"]["problems"]
    assert stale.startswith("a: proof/walk-stops.json holds a stop") and "Remove the entry" in stale
    evidence.unlink()
    [unran] = _run(output, queue, committed)["sections"]["stops"]["problems"]
    assert "no shard ran the stops check on it" in unran

    own_stops.write_text("{}", encoding="utf-8")
    [unread] = _run(output, queue, committed)["sections"]["stops"]["problems"]
    assert "holds a list of entries" in unread


def test_a_run_holds_the_stops_of_the_readers_it_observed_and_says_how_many_it_left(tmp_path, own_stops):
    output, queue, committed = _lane(tmp_path)
    _stopped(output, [("formplayer", "search-refused")])
    entries = [
        {"document": "a", "reader": "formplayer", "cause": "search-refused", "reason": "Because."},
        {"document": "a", "reader": "preview", "cause": "form-held", "reason": "Because."},
    ]
    own_stops.write_text(json.dumps(entries), encoding="utf-8")
    # With every reader the client's entry is the run's to show, and it did not.
    assert not _run(output, queue, committed)["sections"]["stops"]["holds"]
    serve = json.loads((output / lane_blocks.SERVE).read_text())
    lane_blocks.write_json(output / lane_blocks.SERVE, {**serve, "readers": ["formplayer", "android"]})
    queue.write_text(json.dumps({**json.loads(queue.read_text()), "readers": ["formplayer", "android"]}))
    some = _run(output, queue, committed)["sections"]["stops"]
    assert some["holds"] and some["held"] == 1 and some["leftToNightly"] == 1, some
    assert (
        "observed only formplayer, android (PROOF_READERS=formplayer,android), so 1 of the list's 2" in some["notes"][0]
    )


def test_a_run_over_documents_named_by_hand_leaves_the_stops_of_the_documents_it_did_not_name(tmp_path, own_stops):
    """A run over documents named by hand (its queue's ``selection``) runs no other document. Held to the whole
    walk-stops list it would fail on every entry naming one, as "no shard ran the stops check on it"; it holds the
    entries naming its own documents in full, leaves the others and says so."""
    output, queue, committed = _lane(tmp_path)
    _stopped(output, [("preview", "form-held")])
    entries = [
        {"document": "a", "reader": "preview", "cause": "form-held", "reason": "Because."},
        {"document": "b", "reader": "formplayer", "cause": "search-refused", "reason": "Because."},
    ]
    own_stops.write_text(json.dumps(entries), encoding="utf-8")
    [unran] = _run(output, queue, committed)["sections"]["stops"]["problems"]
    assert unran.startswith("b:") and "no shard ran the stops check on it" in unran
    value = json.loads(queue.read_text())
    queue.write_text(json.dumps({**value, "selection": {"documents": ["a"], "left": ["proof/checks"]}}))
    section = _run(output, queue, committed)["sections"]["stops"]
    # The counts are of what this run held and what it left, not of the list.
    assert section["holds"] and (section["held"], section["leftToNightly"]) == (1, 1), section
    assert section["notes"] == [
        "This run checked the documents named by hand, so the 1 stops the list holds on 1 other documents were left"
        " to the nightly and the weekly."
    ]
    # Its own document's entry is held in full: a stop the run no longer shows fails it.
    _stopped(output, [])
    [stale] = _run(output, queue, committed)["sections"]["stops"]["problems"]
    assert stale.startswith("a: proof/walk-stops.json holds a stop")


def test_a_sampled_run_counts_the_stops_of_the_documents_its_sample_left_out_as_left(tmp_path, own_stops):
    """A sampled run leaves the entries naming a document outside its sample to the run that runs it. Its section
    counts them as left and says why, where it once counted every entry of its readers as held."""
    output, queue, committed = _lane(tmp_path)
    _stopped(output, [("preview", "form-held")])
    entries = [
        {"document": "a", "reader": "preview", "cause": "form-held", "reason": "Because."},
        {"document": "b", "reader": "formplayer", "cause": "search-refused", "reason": "Because."},
        {"document": "b", "reader": "preview", "cause": "form-held", "reason": "Because."},
    ]
    own_stops.write_text(json.dumps(entries), encoding="utf-8")
    whole = _run(output, queue, committed)["sections"]["stops"]
    assert not whole["holds"] and (whole["held"], whole["leftToNightly"], whole["notes"]) == (3, 0, [])
    queue.write_text(json.dumps({**json.loads(queue.read_text()), "unsampled": ["b", "c"]}))
    section = _run(output, queue, committed)["sections"]["stops"]
    assert section["holds"] and (section["held"], section["leftToNightly"]) == (1, 2), section
    assert section["notes"] == [
        "This run checked a sample of the corpus, so the 2 stops the list holds on 1 documents it left out were left"
        " to the nightly and the weekly."
    ]


def _surface_block_dir(output):
    [directory] = [directory for directory, record in lane_blocks.read_manifests(output) if record["phase"] == "early"]
    return directory


def test_the_gate_fails_a_surface_that_differs_from_the_committed_one_or_never_ran(tmp_path):
    stale = _run(*_lane(tmp_path / "stale", surface=b'{"items": {"x": 1}}\n'))
    assert stale["sections"]["surface"]["verdict"] == "differs" and not stale["sections"]["surface"]["holds"]
    assert "npm run surface" in stale["sections"]["surface"]["problems"][0]

    output, queue, committed = _lane(tmp_path / "absent", with_surface_block=False)
    absent = _run(output, queue, committed)
    assert absent["sections"]["surface"]["verdict"] == "absent" and absent["sections"]["surface"]["holds"] is False

    # The queue runs the surface block, and no shard's output holds it.
    output, queue, committed = _lane(tmp_path / "unrun")
    shutil.rmtree(_surface_block_dir(output))
    unrun = _run(output, queue, committed)
    assert unrun["sections"]["surface"]["verdict"] == "unrun" and unrun["sections"]["surface"]["holds"] is False

    # The surface block ran and its extraction wrote nothing.
    output, queue, committed = _lane(tmp_path / "missing")
    (_surface_block_dir(output) / "surface" / "surface.json").unlink()
    missing = _run(output, queue, committed)
    assert missing["sections"]["surface"]["verdict"] == "missing" and missing["sections"]["surface"]["holds"] is False
    assert not missing["holds"]


def test_the_gate_fails_a_block_no_shard_ran(tmp_path):
    output, queue, committed = _lane(tmp_path)
    extra = lane_blocks.Block(lane_blocks.block_id(["corpus:b"]), 1.0, (lane_blocks.QueuedGroup("corpus:b"),))
    value = json.loads(queue.read_text())
    value["blocks"].append(lane_blocks.queue_json(lane_blocks.Queue((extra,)))["blocks"][0])
    queue.write_text(json.dumps(value))
    result = _run(output, queue, committed)
    assert not result["sections"]["exactlyOnce"]["holds"]
    assert any(extra.id in problem for problem in result["sections"]["exactlyOnce"]["problems"])


def test_the_verdict_names_each_group_a_problem_is_about_with_why_and_its_items(tmp_path, own_register):
    """What the nightly's issue turns into rerun commands (``proof.lane.report``): a failed item's group with the
    items that failed and every item it holds, a register problem's document or control, a block no shard ran,
    and the surface; a run that holds names none."""
    from proof.checks import registers

    assert _run(*_lane(tmp_path / "holds"))["failing"] == []

    control = next(path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir())
    entry = {"id": "unseen", "defect": 1, "part": "a part", "check": "bar", "artifact": "upload", "path": "/x"}
    own_register.write_text(json.dumps([{**entry, "document": "b", "control": control}]), encoding="utf-8")
    difference = {"check": "bar", "document": "a", "artifact": "upload", "path": "/y", "at": "/y", "kind": "changed"}
    output, queue, committed = _lane(
        tmp_path / "fails",
        outcome="failed",
        surface=b'{"items": {"x": 1}}\n',
        differences=[{**difference, "before": 1, "after": 2}],
    )
    missing = lane_blocks.Block(lane_blocks.block_id(["proof/core"]), 1.0, (lane_blocks.QueuedGroup("proof/core"),))
    value = json.loads(queue.read_text())
    value["blocks"].append(lane_blocks.queue_json(lane_blocks.Queue((missing,)))["blocks"][0])
    queue.write_text(json.dumps(value))
    failing = {entry["group"]: entry for entry in _run(output, queue, committed)["failing"]}
    assert sorted(failing) == ["control:" + control, "corpus:a", "corpus:b", "proof/core", "surface"]
    assert failing["corpus:a"]["failed"] == COLLECTED and failing["corpus:a"]["items"] == COLLECTED
    assert failing["corpus:a"]["why"][0] == "1 of its 1 items failed"
    assert "bar on a" in failing["corpus:a"]["why"][1]
    assert "no shard ran bar on b" in failing["corpus:b"]["why"][0] and failing["corpus:b"]["items"] == []
    assert f"retains its control {control}" in failing["control:" + control]["why"][0]
    assert failing["proof/core"] == {
        "group": "proof/core",
        "why": ["no shard's output holds its block"],
        "failed": [],
        "items": [],
    }
    assert "npm run surface" in failing["surface"]["why"][0]
    assert failing["surface"]["items"] == ["surface/test_flags.py::test"]


def test_a_sampled_run_holds_the_entries_on_documents_it_left_out_on_their_controls_and_a_whole_run_does_not(
    tmp_path, own_register
):
    from proof.checks import registers

    control = next(path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir())
    entry = {"id": "left-out", "defect": 1, "part": "a part", "check": "bar", "artifact": "upload", "path": "/x"}
    own_register.write_text(json.dumps([{**entry, "document": "b", "control": control}]), encoding="utf-8")
    output, queue, committed = _lane(tmp_path)
    [document_dir] = [
        directory for directory, record in lane_blocks.read_manifests(output) if record["phase"] == "main"
    ]
    shown = {"check": "bar", "document": control, "artifact": "upload", "path": "/x", "at": "/x", "kind": "changed"}
    lane_blocks.write_json(
        document_dir / "checks" / "bar" / f"control-{control}.json",
        {"check": "bar", "document": control, "kind": "control", "differences": [{**shown, "before": 1, "after": 2}]},
    )

    # The whole corpus: the entry was never seen on its document.
    whole = _run(output, queue, committed)["sections"]["register"]
    assert not whole["holds"] and whole["notes"] == [] and whole["unsampled"] == 0
    assert any("no shard ran bar on b" in problem for problem in whole["problems"])

    # A sample that left b out: the entry is held on its control alone, and the verdict says so.
    value = json.loads(queue.read_text())
    queue.write_text(json.dumps({**value, "unsampled": ["b", "c"]}))
    sampled = _run(output, queue, committed)
    register = sampled["sections"]["register"]
    assert sampled["holds"] and register["holds"], register
    assert register["unsampled"] == 2 and register["heldOnControlAlone"] == 1
    assert register["notes"] == [
        "This run checked a sample of the corpus, leaving 2 documents out, so 1 of the register's 1 entries name a"
        " document it did not run and were held on their controls alone; the other 0 were held on their documents"
        " and controls."
    ]
    assert "Note: This run checked a sample of the corpus" in gate._markdown(sampled)
    assert "sample" not in sampled

    # A queue that names its sample's seed: the verdict and the summary say which sample was judged.
    queue.write_text(json.dumps({**value, "unsampled": ["b", "c"], "sample": {"seed": "2026-W42", "documents": ["a"]}}))
    seeded = _run(output, queue, committed)
    assert seeded["holds"] and seeded["sample"] == {"seed": "2026-W42", "documents": ["a"]}
    assert seeded["sections"]["register"]["notes"][1] == (
        "The sample is the one the seed 2026-W42 chooses; name that seed to run the same sample again. Its 1"
        " documents: a."
    )
    assert "Note: The sample is the one the seed 2026-W42 chooses" in gate._markdown(seeded)


def test_a_run_over_documents_named_by_hand_holds_their_entries_alone_and_says_it_is_no_verdict_on_the_corpus(
    tmp_path, own_register
):
    """The mechanics dispatch (proof-audit.yml) runs a few documents and their controls. Held to the whole
    register it would fail on every entry it could never show; held as a sample it would need every control. It
    holds the entries naming its documents, fully, and its verdict says what it left."""
    from proof.checks import registers

    control, another = [path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir()][:2]
    entry = {"defect": 1, "part": "a part", "check": "bar", "artifact": "upload", "path": "/x"}
    register = [
        {**entry, "id": "selected", "document": "a", "control": control},
        {**entry, "id": "elsewhere", "document": "b", "control": another, "path": "/elsewhere"},
    ]
    own_register.write_text(json.dumps(register), encoding="utf-8")
    shown = {"check": "bar", "artifact": "upload", "path": "/x", "at": "/x", "kind": "changed", "before": 1, "after": 2}
    output, queue, committed = _lane(tmp_path, differences=[{**shown, "document": "a"}])
    [document_dir] = [
        directory for directory, record in lane_blocks.read_manifests(output) if record["phase"] == "main"
    ]
    lane_blocks.write_json(
        document_dir / "checks" / "bar" / f"control-{control}.json",
        {"check": "bar", "document": control, "kind": "control", "differences": [{**shown, "document": control}]},
    )
    # Held to the whole register, the run fails on the entry naming a document it never ran.
    assert not _run(output, queue, committed)["sections"]["register"]["holds"]
    value = json.loads(queue.read_text())
    selection = {"documents": ["a"], "left": [f"control:{another}", "proof/checks"]}
    queue.write_text(json.dumps({**value, "selection": selection}))
    selected = _run(output, queue, committed)
    section = selected["sections"]["register"]
    assert selected["holds"] and section["outsideSelection"] == 1 and selected["selection"] == selection
    assert section["notes"] == [
        "This run checked the documents named by hand (a) and the controls of the register's entries naming them,"
        " so the other 1 of the register's 2 entries were left to the nightly and the weekly, and 2 groups beside"
        " the other documents were not run (every other control, and the packages that read the corpus). It shows"
        " the lane on those documents, and is no verdict on the corpus."
    ]
    assert "Note: This run checked the documents named by hand (a)" in gate._markdown(selected)
    # An entry naming another document is still a class a selected document's differences may fall in: a
    # difference of its class on a is held by it, and one of no entry's class fails the run.
    evidence_path = document_dir / "checks" / "bar" / "corpus-a.json"
    evidence = json.loads(evidence_path.read_text())

    def also(path):
        found = [*evidence["differences"], {**shown, "path": path, "at": path, "document": "a"}]
        lane_blocks.write_json(evidence_path, {**evidence, "differences": found})
        return _run(output, queue, committed)["sections"]["register"]

    assert also("/elsewhere")["holds"]
    unclassed = also("/nowhere")
    assert not unclassed["holds"] and "no known-defect entry names" in unclassed["problems"][0]
    lane_blocks.write_json(evidence_path, evidence)
    # The entries naming a selected document are held in full: one its control no longer shows fails the run.
    (document_dir / "checks" / "bar" / f"control-{control}.json").unlink()
    unseen = _run(output, queue, committed)["sections"]["register"]
    assert not unseen["holds"] and f"retains its control {control}" in unseen["problems"][0]


def test_a_slice_run_by_hand_is_held_to_the_documents_the_gate_is_told(tmp_path, own_register, capsys):
    """A person proves a change on a slice: a few documents and their controls, run by path and ``-k``. That
    run's own queue names no documents, so held as it stands it fails on every entry of the register naming a
    document it never ran and on the surface it never extracted, and the person reads past a thousand problems
    for theirs. Told the slice's documents (``--documents``), the gate holds the run to them: it holds when the
    slice is clean, and fails by name when an entry naming one of them was not seen on its control, when a
    document it was told never ran, and when the run's queue already names its own documents."""
    from proof.checks import registers

    control, another = [path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir()][:2]
    entry = {"defect": 1, "part": "a part", "check": "bar", "artifact": "upload", "path": "/x"}
    register = [
        {**entry, "id": "of-the-slice", "document": "a", "control": control},
        {**entry, "id": "elsewhere", "document": "b", "control": another, "path": "/elsewhere"},
    ]
    own_register.write_text(json.dumps(register), encoding="utf-8")
    shown = {"check": "bar", "artifact": "upload", "path": "/x", "at": "/x", "kind": "changed", "before": 1, "after": 2}
    output, queue, committed = _lane(tmp_path, differences=[{**shown, "document": "a"}], with_surface_block=False)
    # The run's own queue, as a run on one machine writes it into its output: it names no documents.
    shutil.copyfile(queue, output / "queue.json")
    [document_dir] = [directory for directory, _ in lane_blocks.read_manifests(output)]
    on_control = document_dir / "checks" / "bar" / f"control-{control}.json"
    seen = {"check": "bar", "document": control, "kind": "control", "differences": [{**shown, "document": control}]}
    lane_blocks.write_json(on_control, seen)

    as_it_stands = _run(output, queue, committed)["sections"]
    assert not as_it_stands["register"]["holds"] and as_it_stands["surface"]["verdict"] == "absent"

    told = _run(output, queue, committed, documents=("a",))
    assert told["holds"] and told["selection"] == {"documents": ["a"], "left": []}
    assert told["sections"]["register"]["outsideSelection"] == 1
    assert told["sections"]["register"]["notes"] == [
        "This gate was told the run is a slice of the documents named by hand (a), so it asked to see the"
        " register's entries naming them, on each document and on its control, and left the other 1 of the"
        " register's 2 entries to the nightly and the weekly. It shows the lane on those documents, and is no"
        " verdict on the corpus."
    ]
    surface = told["sections"]["surface"]
    assert surface["verdict"] == "left" and "ran no surface block" in surface["notes"][0]

    # An entry of the slice's own that its control no longer shows fails the run, by the entry's and control's names.
    on_control.unlink()
    unseen = _run(output, queue, committed, documents=("a",))
    [problem] = unseen["sections"]["register"]["problems"]
    assert "of-the-slice" in problem and f"retains its control {control}" in problem
    assert [entry["group"] for entry in unseen["failing"]] == [f"control:{control}"]
    lane_blocks.write_json(on_control, seen)

    # A document the gate is told and the run never ran fails by name, though no entry names it.
    unrun = _run(output, queue, committed, documents=("a", "witness"))
    [problem] = unrun["sections"]["register"]["problems"]
    assert "was to be held to witness, and it ran no group corpus:witness" in problem
    assert [entry["group"] for entry in unrun["failing"]] == ["corpus:witness"]

    # The command a person runs: no queue named (the run's own), the documents by their ids.
    assert gate.main([str(output), "--surface", str(committed), "--documents", "a"]) == 0
    assert "holds: Every difference holds to the register" in capsys.readouterr().out
    assert gate.main([str(output), "--surface", str(committed), "--documents", "only:a"]) == 2
    assert "by their ids, comma-separated" in capsys.readouterr().err
    # A queue the builder made for documents named by hand already says what the run was asked for.
    value = json.loads(queue.read_text())
    queue.write_text(json.dumps({**value, "selection": {"documents": ["a"], "left": []}}))
    assert gate.main([str(output), "--queue", str(queue), "--surface", str(committed), "--documents", "a"]) == 2
    assert "already names the documents it was built for (a)" in capsys.readouterr().err


def _control_block(output, queue, control, *, differences=None, shown=None):
    """A block of the group ``control:<control>`` in the run's output and its queue: its manifest, with what its
    bar check showed (``differences``) and the stops its walks showed (``shown``, each a reader and a cause)."""
    group = f"control:{control}"
    block = lane_blocks.Block(lane_blocks.block_id([group]), 1.0, (lane_blocks.QueuedGroup(group),))
    nodes = [f"checks/test_bar.py::test[control-{control}]"]
    record = lane_blocks.group_record(
        group=group, fresh=False, collected=nodes, outcomes={nodes[0]: "passed"}, worker=1
    )
    directory = lane_blocks.block_dir(output, block.id)
    lane_blocks.write_json(
        directory / lane_blocks.MANIFEST, lane_blocks.manifest(block, phase="main", shard="s1", groups=[record])
    )
    evidence = {"check": "bar", "document": control, "kind": "control"}
    if differences is not None:
        found = [{**difference, "document": control} for difference in differences]
        lane_blocks.write_json(
            directory / "checks" / "bar" / f"control-{control}.json", {**evidence, "differences": found}
        )
    if shown is not None:
        stopped = {**evidence, "check": "stops", "differences": []}
        stopped["stops"] = [{"reader": reader, "cause": cause} for reader, cause in shown]
        lane_blocks.write_json(directory / "checks" / "stops" / f"control-{control}.json", stopped)
    value = json.loads(queue.read_text())
    value["blocks"].append(lane_blocks.queue_json(lane_blocks.Queue((block,)))["blocks"][0])
    queue.write_text(json.dumps(value))
    return directory


SHOWN = {"check": "bar", "artifact": "upload", "path": "/x", "at": "/x", "kind": "changed", "before": 1, "after": 2}


def _fixed(own_register, *entries):
    """A fixed register of ``entries`` beside the run's own known-defect register
    (``proof.checks.registers.fixed_defects_path``)."""
    path = own_register.parent / "fixed-defects.json"
    path.write_text(json.dumps(list(entries)), encoding="utf-8")
    return path


def test_the_gate_holds_each_fixed_entry_on_its_control_counts_them_and_names_the_control_where_one_fails(
    tmp_path, own_register
):
    """Contract (``proof/fixed-defects.json``): a fixed entry is held on its control alone. The gate holds every
    one a run's readers hold, counts what it held and left, fails by name under the control's group where the
    control no longer shows the entry or never ran its check, labels a document's unregistered difference with
    the fixed defect whose class it is in, and notes a live entry sharing a fixed entry's class. The plausible
    failures: a fixed entry no run holds, so the control the fix kept runs and judges nothing; a regression on a
    document passing because a fixed entry owns its class; and a run without the readers failing on a fixed
    served-reader entry it could never show."""
    from proof.checks import registers

    control = next(path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir())
    fixed = {"id": "fixed-bar", "defect": 9, "part": "a part", "check": "bar", "artifact": "upload", "path": "/x"}
    _fixed(own_register, {**fixed, "control": control})
    output, queue, committed = _lane(tmp_path)
    _control_block(output, queue, control, differences=[SHOWN])
    result = _run(output, queue, committed)
    register = result["sections"]["register"]
    assert result["holds"] and (register["fixedHeld"], register["fixedLeft"]) == (1, 0), register
    assert register["notes"] == ["It held 1 of the fixed register's 1 entries, each on its control."]

    # The control no longer shows the entry, and then never ran its check: each fails under the control's group.
    shown_elsewhere = {**SHOWN, "path": "/y", "at": "/y"}
    for name, differences, why in (
        (
            "moved",
            [shown_elsewhere],
            f"The fixed-defect entry fixed-bar's control {control} no longer shows bar upload /x.",
        ),
        ("unrun", None, f"The fixed-defect entry fixed-bar retains its control {control}, and no shard ran bar on it"),
    ):
        output, queue, committed = _lane(tmp_path / name)
        _control_block(output, queue, control, differences=differences)
        failed = _run(output, queue, committed)
        [problem] = failed["sections"]["register"]["problems"]
        assert problem.startswith(why), problem
        assert [(entry["group"], entry["why"]) for entry in failed["failing"]] == [(f"control:{control}", [problem])]

    # A difference of the fixed class on a document is a regression: no entry holds it, and the message names it.
    output, queue, committed = _lane(tmp_path / "back", differences=[{**SHOWN, "document": "a"}])
    _control_block(output, queue, control, differences=[SHOWN])
    [back] = _run(output, queue, committed)["sections"]["register"]["problems"]
    assert "no known-defect entry names" in back
    assert "class of fixed defect 9 (fixed-bar: bar upload /x): the defect is back" in back

    # A live entry of the class beside it holds the document's difference, and the gate says the two share it.
    another = [path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir()][1]
    live = {**fixed, "id": "live-bar", "defect": 20, "document": "a", "control": another}
    own_register.write_text(json.dumps([live]), encoding="utf-8")
    _control_block(output, queue, another, differences=[SHOWN])
    shared = _run(output, queue, committed)["sections"]["register"]
    assert shared["holds"], shared
    assert shared["notes"][1].startswith(
        "1 live entries share a check, a path and artifacts with a fixed entry (live-bar with fixed-bar)."
    )

    # A run without the readers leaves a fixed served-reader entry to the nightly, and holds the rest.
    reader = {**fixed, "id": "fixed-reader", "check": "proof3", "artifact": "formplayer@B", "path": "/runs/*"}
    _fixed(own_register, {**fixed, "control": control}, {**reader, "control": control})
    own_register.write_text("[]\n", encoding="utf-8")
    output, queue, committed = _lane(tmp_path / "without")
    _control_block(output, queue, control, differences=[SHOWN])
    serve = json.loads((output / lane_blocks.SERVE).read_text())
    lane_blocks.write_json(output / lane_blocks.SERVE, {**serve, "readers": False})
    queue.write_text(json.dumps({**json.loads(queue.read_text()), "readers": False}))
    without = _run(output, queue, committed)["sections"]["register"]
    assert without["holds"] and (without["fixedHeld"], without["fixedLeft"]) == (1, 1), without
    assert without["notes"][-1] == (
        "It held 1 of the fixed register's 2 entries, each on its control; 1 whose artifacts only readers this run"
        " did not observe write were left to the nightly run with every reader."
    )


def test_a_slice_holds_the_fixed_entries_and_the_control_stops_of_the_controls_it_ran_and_leaves_the_rest(
    tmp_path, own_register, own_stops
):
    """Contract: a fixed entry and a ``control`` stop entry name no document, so a slice told its documents holds
    each whose control the run ran, strict both ways, and leaves and counts every other; a whole run holds them
    all. The plausible failures: a slice failing on every control it never ran, so no slice can be read; a
    slice passing over a control it ran that no longer shows its fixed entry or its stop; and a whole run passing
    with a control entry's control never run."""
    from proof.checks import registers

    control = next(path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir())
    fixed = {"id": "fixed-bar", "defect": 9, "part": "a part", "check": "bar", "artifact": "upload", "path": "/x"}
    _fixed(own_register, {**fixed, "control": control})
    held_stops = [
        {"document": "a", "reader": "preview", "cause": "form-held", "reason": "Because."},
        {"control": control, "reader": "formplayer", "cause": "search-refused", "reason": "Because."},
    ]
    own_stops.write_text(json.dumps(held_stops), encoding="utf-8")
    output, queue, committed = _lane(tmp_path, with_surface_block=False)
    _stopped(output, [("preview", "form-held")])

    # The slice ran no group of the control: it leaves the fixed entry and the control's stop, and counts both.
    left = _run(output, queue, committed, documents=("a",))
    assert left["holds"], left["sections"]
    register, walk_stops = left["sections"]["register"], left["sections"]["stops"]
    assert (register["fixedHeld"], register["fixedLeft"]) == (0, 1)
    assert "1 name a control this run did not run, and were left to the run that runs it" in register["notes"][-1]
    assert (walk_stops["held"], walk_stops["leftToNightly"]) == (1, 1)
    assert walk_stops["notes"] == [
        "This run checked the documents named by hand, so the 1 stops the list holds on 1 controls it did not run"
        " were left to the nightly and the weekly."
    ]
    # A whole run holds both, and fails on each by the control's name where the control never ran.
    whole = _run(output, queue, committed)
    assert {entry["group"] for entry in whole["failing"]} >= {f"control:{control}"}
    assert any(
        "holds stops of this control, and no shard ran the stops check on it" in p
        for p in whole["sections"]["stops"]["problems"]
    )

    # The slice ran the control: it holds its fixed entry and its stop.
    _control_block(output, queue, control, differences=[SHOWN], shown=[("formplayer", "search-refused")])
    ran = _run(output, queue, committed, documents=("a",))
    assert ran["holds"], ran["sections"]
    assert (ran["sections"]["register"]["fixedHeld"], ran["sections"]["register"]["fixedLeft"]) == (1, 0)
    walk_stops = ran["sections"]["stops"]
    assert (walk_stops["held"], walk_stops["leftToNightly"]) == (2, 0)
    assert walk_stops["notes"] == [
        "It held the stops the list holds on the 1 controls it ran, whichever documents it named."
    ]

    # A control it ran that no longer shows its stop, or shows one no entry holds, fails by the control's group.
    [directory] = [
        d for d, record in lane_blocks.read_manifests(output) if record["groups"][0]["group"] == f"control:{control}"
    ]
    evidence = directory / "checks" / "stops" / f"control-{control}.json"
    record = json.loads(evidence.read_text())
    lane_blocks.write_json(evidence, {**record, "stops": []})
    unshown = _run(output, queue, committed, documents=("a",))
    [problem] = unshown["sections"]["stops"]["problems"]
    assert problem == (
        f"{control}: proof/walk-stops.json holds a stop of Formplayer's walk for search-refused, and no run of the"
        " control stops so now. Remove the entry."
    )
    assert [entry["group"] for entry in unshown["failing"]] == [f"control:{control}"]
    lane_blocks.write_json(
        evidence, {**record, "stops": [{"reader": "webapps", "cause": "case-not-listed"}, *record["stops"]]}
    )
    [unheld] = _run(output, queue, committed, documents=("a",))["sections"]["stops"]["problems"]
    assert unheld.startswith(f"{control}: a run of the Web Apps client stops for case-not-listed")
    assert "add an entry naming the control" in unheld


def test_the_gate_fails_cached_groups_it_has_no_reader_for(tmp_path):
    output, queue, committed = _lane(tmp_path)
    value = json.loads(queue.read_text())
    value["cached"] = [{"group": "corpus:z", "judgments": {"bar": "k"}}]
    queue.write_text(json.dumps(value))
    result = _run(output, queue, committed)
    register = result["sections"]["register"]
    assert not register["holds"] and register["cached"] == 1
    assert "no store reader" in register["problems"][0] or "no store directory" in register["problems"][0]


def _served_lane(tmp_path, own_register, *, readers):
    """A run that shows a bar entry's difference on its document and control, and no reader's: a register of that
    entry and a Formplayer entry on the same document, and the queue and serve.json of the profile."""
    from proof.checks import registers

    control = next(path.name for path in sorted(registers.CONTROLS.iterdir()) if path.is_dir())
    base = {"defect": 1, "part": "a part", "document": "a", "control": control}
    own_register.write_text(
        json.dumps(
            [
                {**base, "id": "bar-upload", "check": "bar", "artifact": "upload", "path": "/x"},
                {**base, "id": "reader", "check": "proof3", "artifact": "formplayer@B", "path": "/runs/*/screen"},
            ]
        ),
        encoding="utf-8",
    )
    shown = {"check": "bar", "artifact": "upload", "path": "/x", "at": "/x", "kind": "changed", "before": 1, "after": 2}
    output, queue, committed = _lane(tmp_path, differences=[{**shown, "document": "a"}])
    [document_dir] = [
        directory for directory, record in lane_blocks.read_manifests(output) if record["phase"] == "main"
    ]
    lane_blocks.write_json(
        document_dir / "checks" / "bar" / f"control-{control}.json",
        {"check": "bar", "document": control, "kind": "control", "differences": [{**shown, "document": control}]},
    )
    serve = json.loads((output / lane_blocks.SERVE).read_text())
    lane_blocks.write_json(output / lane_blocks.SERVE, {**serve, "readers": readers})
    value = json.loads(queue.read_text())
    queue.write_text(json.dumps({**value, **({} if readers is True else {"readers": readers})}))
    return output, queue, committed


def test_a_run_without_the_readers_leaves_the_readers_entries_to_the_nightly_and_holds_every_other(
    tmp_path, own_register
):
    result = _run(*_served_lane(tmp_path / "without", own_register, readers=False))
    register = result["sections"]["register"]
    assert result["holds"] and register["holds"], register
    assert register["readers"] is False and register["leftToNightly"] == 1
    assert register["notes"][0].startswith(
        "This run handed no state to the readers (PROOF_READERS=0, the pull request lane), so 1 of the register's 2"
        " entries, whose artifacts only the served readers write"
    )
    assert register["notes"][0].endswith("were left to the nightly run with every reader; the other 1 were held.")
    # Held to its document as a slice, it counts what it left among the entries naming that document.
    told = _run(*_served_lane(tmp_path / "told", own_register, readers=False), documents=("a",))
    assert told["holds"] and told["sections"]["register"]["notes"][1].startswith(
        "This run handed no state to the readers (PROOF_READERS=0, the pull request lane), so 1 of the 2 entries"
        " naming them, whose artifacts only the served readers write"
    )

    # With the readers the same evidence fails: the Formplayer entry was never seen, on its document or control.
    with_readers = _run(*_served_lane(tmp_path / "with", own_register, readers=True))["sections"]["register"]
    assert not with_readers["holds"] and with_readers["leftToNightly"] == 0
    assert any("reader names proof3 on a, and no shard ran proof3 on a" in p for p in with_readers["problems"])

    # The other entry is held exactly as before: without the readers, an unseen bar entry still fails.
    output, queue, committed = _served_lane(tmp_path / "unseen", own_register, readers=False)
    entries = json.loads(own_register.read_text())
    own_register.write_text(json.dumps([*entries, {**entries[0], "id": "bar-other", "path": "/y"}]))
    unseen = _run(output, queue, committed)["sections"]["register"]
    assert not unseen["holds"] and unseen["leftToNightly"] == 1
    assert any("bar-other" in problem for problem in unseen["problems"])


def test_a_run_of_some_readers_leaves_exactly_the_others_entries_and_says_which(tmp_path, own_register):
    """PROOF_READERS=android: the Formplayer entry is held (its run observed Formplayer), the webapps entry left."""
    output, queue, committed = _served_lane(tmp_path, own_register, readers=["formplayer", "android"])
    entries = json.loads(own_register.read_text())
    reader = entries[1]
    own_register.write_text(json.dumps([entries[0], {**reader, "id": "client", "artifact": "webapps@B"}]))
    register = _run(output, queue, committed)["sections"]["register"]
    assert register["holds"] and register["leftToNightly"] == 1, register
    assert register["readers"] == ["formplayer", "android"]
    assert "observed only formplayer, android (PROOF_READERS=formplayer,android)" in register["notes"][0]
    assert "whose artifacts webapps, connect write" in register["notes"][0]
    # The Formplayer entry is this run's to hold: never seen, it fails here.
    own_register.write_text(json.dumps([entries[0], reader]))
    held = _run(output, queue, committed)["sections"]["register"]
    assert not held["holds"] and held["leftToNightly"] == 0


def test_a_shard_of_the_other_profile_fails_the_run(tmp_path, own_register):
    output, queue, committed = _served_lane(tmp_path, own_register, readers=False)
    serve = json.loads((output / lane_blocks.SERVE).read_text())
    lane_blocks.write_json(output / lane_blocks.SERVE, {**serve, "readers": True})
    register = _run(output, queue, committed)["sections"]["register"]
    assert not register["holds"]
    assert any(
        "ran with every reader" in problem and "built for no reader" in problem for problem in register["problems"]
    )


# Pieces ------------------------------------------------------------------------------------------

PIECES = ("corpus:heavy@maximum", "corpus:heavy@minimum")
PIECE_ITEMS = {name: f"checks/pieces.py::test_observed[{name.partition(':')[2]}]" for name in PIECES}
JUDGED = ["checks/test_bar.py::test[heavy]", "hq/test_branches.py::test[heavy]"]


def _pieces_lane(tmp_path, *, pieces=None, whole=None, shard="s1", output=None):
    """One shard's output over a block of a document in pieces (``pieces``: each piece's record fields, None for
    one that ran and passed; ``whole``: its own group's), and the queue it ran."""
    output = tmp_path / "out" if output is None else output
    groups = (
        *(lane_blocks.QueuedGroup(name, True, (), 50.0) for name in PIECES),
        lane_blocks.QueuedGroup("corpus:heavy", False, PIECES, 2.0),
    )
    block = lane_blocks.Block(lane_blocks.block_id(group.group for group in groups), 102.0, groups)
    records = []
    for index, name in enumerate(PIECES):
        fields = {"outcomes": {PIECE_ITEMS[name]: "passed"}, "worker": index + 1, **((pieces or {}).get(name) or {})}
        records.append(lane_blocks.group_record(group=name, fresh=True, collected=[PIECE_ITEMS[name]], **fields))
    fields = {"outcomes": dict.fromkeys(JUDGED, "passed"), "worker": 3, **(whole or {})}
    records.append(lane_blocks.group_record(group="corpus:heavy", fresh=False, collected=JUDGED, **fields))
    directory = lane_blocks.block_dir(output, block.id)
    lane_blocks.write_json(
        directory / lane_blocks.MANIFEST, lane_blocks.manifest(block, phase="main", shard=shard, groups=records)
    )
    if fields["outcomes"]:
        evidence = {"check": "bar", "document": "heavy", "kind": "corpus", "differences": []}
        lane_blocks.write_json(directory / "checks" / "bar" / "corpus-heavy.json", evidence)
    lane_blocks.write_json(
        output / lane_blocks.SERVE,
        {"exit": 0, "phases": [{"phase": "main", "collected": {"digest": "d"}, "unaccounted": []}]},
    )
    queue = tmp_path / "queue.json"
    lane_blocks.write_json(queue, lane_blocks.queue_json(lane_blocks.Queue((block,))))
    return output, queue, block


def _pieces_verdict(output, queue):
    """The verdict over the pieces' lane, without the surface section, which a lane of one block does not run."""
    outputs = [output] if isinstance(output, Path) else output
    result = gate.gate(outputs, [("main", lane_blocks.load_queue(queue))])
    result["failing"] = [entry for entry in result["failing"] if entry["group"] != gate.SURFACE]
    return result


def test_a_document_in_pieces_holds_where_each_piece_and_its_own_group_ran_once_and_passed(tmp_path):
    output, queue, block = _pieces_lane(tmp_path)
    result = _pieces_verdict(output, queue)
    assert result["sections"]["exactlyOnce"] == {"holds": True, "problems": [], "notes": [], "blocks": 1}
    assert result["sections"]["tests"] == {"holds": True, "problems": [], "notes": [], "items": 4}
    assert result["sections"]["register"]["holds"] and result["failing"] == []
    # Two shards that both ran the block fail it, though they wrote the same: a block runs once.
    other, _, _ = _pieces_lane(tmp_path, shard="s2", output=tmp_path / "other")
    twice = _pieces_verdict([output, other], queue)
    assert not twice["sections"]["exactlyOnce"]["holds"]
    assert f"Block {block.id} ran 2 times" in twice["sections"]["exactlyOnce"]["problems"][0]


def test_a_failed_piece_and_the_group_it_kept_from_running_are_each_named_with_why(tmp_path):
    failure = (
        f"its piece {PIECES[0]} did not pass ({PIECE_ITEMS[PIECES[0]]}: failed), so it was not run: it judges what"
        " its pieces observed, and never observes the document whole in their place"
    )
    output, queue, _ = _pieces_lane(
        tmp_path,
        pieces={PIECES[0]: {"outcomes": {PIECE_ITEMS[PIECES[0]]: "failed"}}},
        whole={"outcomes": {}, "worker": None, "failure": failure},
    )
    result = _pieces_verdict(output, queue)
    assert not result["sections"]["tests"]["holds"] and not result["sections"]["exactlyOnce"]["holds"]
    failing = {entry["group"]: entry for entry in result["failing"]}
    assert sorted(failing) == ["corpus:heavy", PIECES[0]]
    assert failing[PIECES[0]] == {
        "group": PIECES[0],
        "why": ["1 of its 1 items failed"],
        "failed": [PIECE_ITEMS[PIECES[0]]],
        "items": [PIECE_ITEMS[PIECES[0]]],
    }
    whole = failing["corpus:heavy"]
    assert whole["why"] == [f"it did not finish: {failure}", "2 of its 2 collected items did not run"]
    assert whole["failed"] == [] and whole["items"] == JUDGED


def test_a_piece_that_never_ran_fails_the_run_though_its_document_was_judged(tmp_path):
    """The store may hold the document's records from another run, so its own group could pass with a piece
    unrun; the piece is a queued group, and the gate holds it to its one item."""
    output, queue, _ = _pieces_lane(tmp_path, pieces={PIECES[1]: {"outcomes": {}, "failure": "it never ran"}})
    result = _pieces_verdict(output, queue)
    assert not result["sections"]["exactlyOnce"]["holds"] and result["sections"]["tests"]["holds"]
    [entry] = result["failing"]
    assert entry["group"] == PIECES[1] and entry["failed"] == [] and entry["items"] == [PIECE_ITEMS[PIECES[1]]]
    assert entry["why"] == ["it did not finish: it never ran", "1 of its 1 collected items did not run"]


# A base made in HQ the corpus set aside -----------------------------------------------------------------------------

ASIDE = lane_blocks.SetAside("hq-search", "account", "The corpus sets the base hq-search aside.")
AUTHORING = "proof/matrix/test_retained.py[hq-search]"
AUTHORING_ITEM = "matrix/test_retained.py::test_the_hq_apps_nova_reads_are_hqs_own[hq-search]"


def _set_aside_lane(tmp_path, *, wrote, with_set_aside=True):
    """The plain lane with the base ``hq-search`` set aside by its corpus, and a block of the group that authors it
    again, which wrote the base under ``wrote`` (``hq-apps``, ``hq-apps-unread``, or None for nothing)."""
    output, queue, committed = _lane(tmp_path)
    blocks = list(lane_blocks.load_queue(queue).blocks)
    authoring = lane_blocks.Block(lane_blocks.block_id([AUTHORING]), 20.0, (lane_blocks.QueuedGroup(AUTHORING),))
    blocks.append(authoring)
    outcome = "failed" if wrote != lane_blocks.AUTHORED_TREE else "passed"
    record = lane_blocks.group_record(
        group=AUTHORING, fresh=False, collected=[AUTHORING_ITEM], outcomes={AUTHORING_ITEM: outcome}, worker=3
    )
    directory = lane_blocks.block_dir(output, authoring.id)
    lane_blocks.write_json(
        directory / lane_blocks.MANIFEST, lane_blocks.manifest(authoring, phase="main", shard="s1", groups=[record])
    )
    if wrote is not None:
        made = directory / wrote / "hq-search"
        made.mkdir(parents=True)
        (made / ("expected.json" if wrote == lane_blocks.AUTHORED_TREE else "reading.json")).write_text("{}\n")
    aside = (ASIDE,) if with_set_aside else ()
    lane_blocks.write_json(queue, lane_blocks.queue_json(lane_blocks.Queue(tuple(blocks), set_aside=aside)))
    return output, queue, committed


def test_a_run_whose_corpus_set_a_base_aside_fails_by_the_group_that_authors_it_again_saying_what_the_run_shows(
    tmp_path,
):
    """Contract: a base the emission set aside is no document of the run, so a green run cannot lack it: the gate
    fails on it, named to ``proof/matrix/test_retained.py[<base>]``, and says whether the run's new copy came in
    (adopt it), was refused too (fix the reader or the builder) or was never made. The plausible failures: a run
    that passes with a base quietly missing from its corpus, and a failure that sends the person to the wrong
    step."""
    clean = _run(*_set_aside_lane(tmp_path / "none", wrote=lane_blocks.AUTHORED_TREE, with_set_aside=False))
    assert clean["sections"]["bases"] == {"holds": True, "problems": [], "notes": [], "setAside": []}

    came_in = _run(*_set_aside_lane(tmp_path / "in", wrote=lane_blocks.AUTHORED_TREE))
    assert not came_in["holds"] and not came_in["sections"]["bases"]["holds"]
    assert came_in["sections"]["tests"]["holds"], "the authoring group passed; the base section alone fails"
    [problem] = came_in["sections"]["bases"]["problems"]
    assert problem.startswith("The corpus set the base hq-search aside (Nova's reading of proof/hq-apps/hq-search/")
    assert "the new copy came in" in problem and "python3 -m proof.matrix.adopt" in problem
    assert {entry["group"] for entry in came_in["failing"]} == {AUTHORING}

    unread = _run(*_set_aside_lane(tmp_path / "unread", wrote=lane_blocks.UNREAD_TREE))
    [problem] = unread["sections"]["bases"]["problems"]
    assert "did not read the new copy either" in problem and "hq-apps-unread/hq-search" in problem

    never = _run(*_set_aside_lane(tmp_path / "never", wrote=None))
    [problem] = never["sections"]["bases"]["problems"]
    assert f"No block of this run authored it again ({AUTHORING} did not run, or wrote nothing)" in problem


def test_a_queue_names_the_bases_its_corpus_set_aside_and_refuses_a_list_that_is_not_one(tmp_path):
    queue = lane_blocks.Queue((), set_aside=(ASIDE,))
    assert lane_blocks.parse_queue(lane_blocks.queue_json(queue)).set_aside == (ASIDE,)
    assert "setAside" not in lane_blocks.queue_json(lane_blocks.Queue(()))
    for bad, why in (
        ([{"base": "hq-search", "reading": "slow", "notice": "n"}], "which is none of account"),
        ([{"base": "hq-search", "reading": "account"}], "with no notice"),
        ([{"base": "a b", "reading": "account", "notice": "n"}], "names no base"),
        ([{"base": "x", "reading": "account", "notice": "n"}] * 2, "sets x aside twice"),
    ):
        value = {**lane_blocks.queue_json(queue), "setAside": bad}
        with pytest.raises(lane_blocks.QueueError, match=why):
            lane_blocks.parse_queue(value)
    corpus = tmp_path / "corpus"
    corpus.mkdir()
    (corpus / "index.json").write_text(json.dumps({"documents": []}))
    assert lane_blocks.set_aside_bases(corpus) == ()
    (corpus / "index.json").write_text(
        json.dumps({"documents": [], "setAside": [{"base": "hq-search", "reading": "account", "notice": "n"}]})
    )
    assert lane_blocks.set_aside_bases(corpus) == (lane_blocks.SetAside("hq-search", "account", "n"),)
