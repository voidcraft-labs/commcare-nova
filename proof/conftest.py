"""The harness's session-wide services (proof/README.md).

pytest owns the lifetime of each service the checks share, whichever package
they are in: one Core runner JVM for the whole session (``core_runner``), one
Formplayer for the whole session (``formplayer_runner``: its JVM, its
database on the lane's Postgres and its Redis, started the first time a test
or a document's observation asks for it, ``lane_services``), one editor driver (node and
Chromium) for the whole session (``editor_driver``), and HQ booted once per
process (``hq``). A service that fails to start fails
every check that needs it; nothing is skipped.

Under the lane's fork server (``proof.lane.serve``) each worker is one
session: HQ was booted, its template database restored and the Core runner
compiled by the server before it forked, so ``hq`` returns the server's boot
report, and each worker's Core runner starts from the server's compiled
classes (``PROOF_CORE_CLASSES``). The Core runner and the editor driver are
each worker's own.

- ``hq``: HQ booted once for the session (``proof.hq.boot``). At the end of
  the session it drops the databases this process made
  (``proof.hq.database.drop_template``): never a template the lane's server
  restored.
- ``network``: every test fails if HQ reached for the network during it,
  even where HQ caught the refusal itself, unless the test provoked that
  refusal on purpose (``network.expect``).
- ``record_timing`` / ``timed``: what the HQ side costs (the boot, the
  restore of HQ's migrated database, each database's clone and drop, the
  Core runner's and the editor driver's starts, and what HQ's own checks
  time), printed at the end of the session and written to
  ``$PROOF_OUT/hq-timings.json`` when ``PROOF_OUT`` names a directory.

Each group's items run together (``proof.checks.sharding.order_by_group``);
under the lane, the worker's plugin decides which groups run.

A test marked ``under_determinism`` states what holds only where the same inputs give
the same bytes: under HQ's determinism (``proof.hq.determinism``) and a
seeded emission. The weekly unseeded run leaves both real
(``PROOF_HQ_DETERMINISM=0``, ``PROOF_ENTROPY=real``) to compare what it
observes with a seeded run's, and there no request is answered alike twice
and no update sends its republish's bytes, so those tests are skipped.

A test marked ``reader`` starts a served reader (``proof.lane.readers``), the
readers it starts the mark's arguments (none for every one): every test whose
fixtures reach one that starts one (``readers.FIXTURES``) is marked here, and
a test that starts one itself is marked by hand. A run that leaves out a
reader a test starts (``PROOF_READERS``) deselects the test, and there the
session's services refuse to start that reader, so a test left unmarked that
starts one fails. A run with the readers holds each test marked by hand to
asking for one (``proof.observe.services.asked``), so no test leaves the pull
request lane for a reader it never starts.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest

from proof.core.artifacts import BASIC_APP
from proof.core.client import AppHandle, CoreRunner
from proof.editors.client import EditorDriver
from proof.formplayer.client import FormplayerRunner
from proof.hq.boot import GUARD, BootReport, boot

# The name the lane's worker plugin registers under (proof.lane.plugin.LanePlugin).
LANE_PLUGIN = "proof-lane"
_HQ_TIMINGS: dict[str, list[float]] = {}


def record_timing(name: str, seconds: float) -> None:
    """Record one HQ-side cost for the session's summary."""
    _HQ_TIMINGS.setdefault(name, []).append(round(seconds, 3))


@contextmanager
def timed(name: str):
    started = time.perf_counter()
    try:
        yield
    finally:
        record_timing(name, time.perf_counter() - started)


@pytest.fixture(scope="session")
def core_runner() -> Iterator[CoreRunner]:
    """One runner JVM for the session, joined when the session ends."""
    with CoreRunner() as runner:
        if runner.timings.compile is not None:
            record_timing("core_runner_compile", runner.timings.compile)
        record_timing("core_runner_start", runner.timings.starts[0])
        yield runner


@pytest.fixture(scope="module")
def basic_app(core_runner: CoreRunner) -> Iterator[AppHandle]:
    """An installed Core control app with its own locale catalog."""
    report = core_runner.admit(BASIC_APP)
    assert report["admitted"], report["problems"]
    app = report["app"]
    try:
        yield app
    finally:
        if core_runner.holds(app):
            core_runner.release(app)


def _formplayer_started(runner: FormplayerRunner) -> None:
    if runner.timings.compile is not None:
        record_timing("formplayer_runner_compile", runner.timings.compile)
    record_timing("formplayer_database", runner.timings.database[0])
    record_timing("formplayer_redis_start", runner.timings.redis[0])
    record_timing("formplayer_start", runner.timings.starts[0])


@pytest.fixture(scope="session", autouse=True)
def lane_services() -> Iterator[None]:
    """The session's Formplayer, which a document's observation is served to from inside its unit: started the
    first time an observation or a test asks (``proof.observe.services.formplayer``), joined when the session
    ends. A session that never asks starts none."""
    from proof.observe import services

    with services.session(on_start=_formplayer_started):
        yield


@pytest.fixture(scope="session")
def formplayer_runner(lane_services) -> FormplayerRunner:
    """The session's one Formplayer (its JVM, its database and its Redis), the one observations are served to."""
    from proof.observe import services

    return services.formplayer()


@pytest.fixture(scope="session")
def editor_driver() -> Iterator[EditorDriver]:
    """One editor driver (node and Chromium) for the session, joined when the session ends."""
    with EditorDriver() as driver:
        record_timing("editor_driver_start", driver.timings.starts[0])
        yield driver


@pytest.fixture(scope="session")
def hq(request) -> Iterator[BootReport]:
    """HQ, booted once for the process; the databases this process made are dropped when the session ends."""
    from proof.hq import database

    started = time.perf_counter()
    report = boot()
    if request.config.pluginmanager.get_plugin(LANE_PLUGIN) is None:
        # Under the lane the server booted HQ and records what it cost (serve.json).
        record_timing("boot", time.perf_counter() - started)
    try:
        yield report
    finally:
        database.drop_template()


class NetworkWatch:
    """The network reaches the guard saw during one test."""

    def __init__(self):
        self._start = len(GUARD.attempts)
        self._expected = []

    def refused(self):
        return [attempt for attempt in GUARD.attempts[self._start :] if not attempt.allowed]

    def expect(self, attempt):
        """Mark a refusal the test provoked on purpose."""
        self._expected.append(attempt)


@pytest.fixture(autouse=True)
def network():
    """Fails the test if HQ reached for the network, even where HQ caught the refusal."""
    watch = NetworkWatch()
    yield watch
    unexpected = [attempt for attempt in watch.refused() if attempt not in watch._expected]
    assert not unexpected, "HQ reached for the network during this test, which the harness refused:\n" + "\n".join(
        f"  {a.kind} {a.address} from {' <- '.join(reversed(a.where[-4:]))}" for a in unexpected
    )


def pytest_collection_modifyitems(config, items):
    """Each group's items together, groups in the order they first appear (``proof.checks.sharding``), the
    ``under_determinism`` tests skipped where HQ's determinism is off or the corpus was emitted unseeded, and the
    tests that start a served reader marked ``reader`` and, in a run without the readers, deselected. First, every
    item is held to asking only for fixtures pytest can find where it stands (``proof.lane.static_reads``), the
    deselected ones too, whose setup no run without the readers would reach."""
    from proof.checks.sharding import order_by_group
    from proof.hq import determinism
    from proof.lane import readers, static_reads

    static_reads.refuse_unresolved_fixtures(items)

    if not determinism.ENABLED or _emitted_unseeded():
        unseeded = pytest.mark.skip(
            reason="HQ's determinism is off (PROOF_HQ_DETERMINISM=0) or the corpus was emitted with real draws"
            " (PROOF_ENTROPY=real), so nothing done twice gives the same bytes."
        )
        for item in items:
            if item.get_closest_marker("under_determinism") is not None:
                item.add_marker(unseeded)
    named = readers.named()
    needs = {}
    for item in items:
        started = [readers.FIXTURES[name] for name in getattr(item, "fixturenames", ()) if name in readers.FIXTURES]
        mark = item.get_closest_marker(readers.MARK)
        if started:
            # A test whose fixtures start one reader and that reads another's record too (a whole observation's,
            # say) names the others by hand: it runs where the run names them all.
            also = readers.with_brought(mark.args) if mark is not None and mark.args else frozenset()
            needs[item.nodeid] = frozenset().union(*started) | also
            item.add_marker(getattr(pytest.mark, readers.MARK)(*sorted(needs[item.nodeid])))
        elif mark is not None:
            item.stash[_MARKED_BY_HAND] = True
            needs[item.nodeid] = readers.with_brought(mark.args) if mark.args else readers.EVERY
    deselected = [item for item in items if not needs.get(item.nodeid, frozenset()) <= named]
    if deselected:
        config.hook.pytest_deselected(items=deselected)
        items[:] = [item for item in items if needs.get(item.nodeid, frozenset()) <= named]
    items[:] = order_by_group(items)


# An item marked ``reader`` by hand rather than by its fixtures: a run with the readers holds it to asking for one.
_MARKED_BY_HAND = pytest.StashKey[bool]()
# What ``proof.observe.services.asked`` counted when a hand-marked item's setup began.
_ASKED_AT_SETUP = pytest.StashKey[int]()
# Each fixture whose own setup asked for a served reader, by where it is defined and its name: a test that reads a
# wider fixture set up before it (a module's observation, say) asks through it.
_ASKING_FIXTURES: set[tuple[str, str]] = set()


@pytest.hookimpl(wrapper=True)
def pytest_fixture_setup(fixturedef, request):
    from proof.observe import services

    before = services.asked()
    try:
        return (yield)
    finally:
        if services.asked() > before:
            _ASKING_FIXTURES.add((fixturedef.baseid, fixturedef.argname))


@pytest.hookimpl(wrapper=True)
def pytest_runtest_setup(item):
    if item.stash.get(_MARKED_BY_HAND, False):
        from proof.observe import services

        item.stash[_ASKED_AT_SETUP] = services.asked()
    return (yield)


@pytest.hookimpl(wrapper=True)
def pytest_runtest_call(item):
    result = yield
    if _ASKED_AT_SETUP in item.stash:
        from proof.observe import services

        fixtures = [definitions[-1] for definitions in item._fixtureinfo.name2fixturedefs.values() if definitions]
        through = any((fixture.baseid, fixture.argname) in _ASKING_FIXTURES for fixture in fixtures)
        assert through or services.asked() > item.stash[_ASKED_AT_SETUP], (
            f"{item.nodeid} is marked reader by hand, and neither it nor a fixture it reads asked for a served reader"
            " (Formplayer, the Web Apps client's browser, a device, Connect: proof.observe.services): a run without"
            " the readers leaves it out for nothing. Take the mark off, so the pull request lane runs it."
        )
    return result


def _emitted_unseeded() -> bool:
    """Whether the corpus this run reads was emitted with real draws (its index's ``entropy``); False where no
    corpus is named or emitted yet, which a run emitting its own seeds."""
    named = os.environ.get("PROOF_CORPUS")
    if not named:
        return False
    try:
        index = json.loads(Path(named, "index.json").read_text())
    except (OSError, ValueError):
        return False
    return index.get("entropy") == "real"


def pytest_terminal_summary(terminalreporter):
    if terminalreporter.config.option.collectonly:
        return
    from proof.hq.database import CLONE_SECONDS, DROP_SECONDS, RESTORE_SECONDS

    for name, values in (
        ("hq_schema_restore", RESTORE_SECONDS),
        ("database_clone", CLONE_SECONDS),
        ("database_drop", DROP_SECONDS),
    ):
        if values:
            _HQ_TIMINGS[name] = list(values)
    from proof.observe import services

    if services.ANDROID_SECONDS:
        # What each device request took (a JVM of its own, every walk of one served state on one device), and
        # the processor seconds its JVM used, which hold whatever else the machine was running.
        _HQ_TIMINGS["android_request"] = list(services.ANDROID_SECONDS)
        _HQ_TIMINGS["android_request_cpu"] = list(services.ANDROID_CPU_SECONDS)
    if not _HQ_TIMINGS:
        return
    terminalreporter.section("HQ harness timings (seconds)")
    for name, values in sorted(_HQ_TIMINGS.items()):
        terminalreporter.write_line(f"{name}: {values}")
    out = os.environ.get("PROOF_OUT")
    if out:
        Path(out, "hq-timings.json").write_text(json.dumps(_HQ_TIMINGS, indent="\t", sort_keys=True) + "\n")
