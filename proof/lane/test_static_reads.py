"""A run without the readers still holds every reader test to the fixtures and corpus files its source names.

Contracts (``proof.lane.static_reads``, ``proof/conftest.py``):

- The root conftest's collection stops, naming the test and the name, where
  any item asks for a fixture no conftest where it stands defines, directly
  or through another fixture, the items a run without the readers deselects
  too. ``request``, a direct parametrization's argument and a fixture a
  sibling package's own conftest defines for that package's tests resolve as
  pytest resolves them, so none is named. The plausible failure: an Android
  test asking for ``evidence``, which only Formplayer's and the Web Apps
  client's conftests define, collected and deselected on every pull request
  and stopping at its setup on the first night that runs it.
- A fixture asked for by ``request.getfixturevalue("<name>")``, in the
  test's module or in one of its fixtures, is held the same way, and one
  whose name the source does not spell (a name held in a variable, the
  method kept in a name) stops the collection where it is written. The
  plausible failure: the same missing fixture asked for at run time, which
  the fixture closure never names.
- Every file a test of a served reader's package reads beside a corpus
  document is one the document holds, and the check names both of every
  such read: a document taken by a literal id or a module constant, through
  the helpers of the readers' packages as well (the module's own, one
  imported by name or through its module, a method of the test's class),
  in ``async`` tests and class methods too. Every other use of a document's
  directory in those modules is refused where it is written: kept in a
  name, handed to a call, joined by a method, read by a fixture of a
  conftest.py, or reached through a helper's own argument; a module it
  cannot parse is refused, not skipped. A document
  handed to the lane's shared modules outside the readers' packages is not
  followed, as the module's docstring says. The plausible failures: a test
  reading ``restore.xml`` beside a document that declares none (its
  targeted source's ``files``), and a read spelled so the analysis cannot
  attribute it passing unseen.
"""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap

from proof.lane import static_reads

_FIXTURES_SESSION = {
    "conftest.py": """
import pytest

from proof.conftest import pytest_collection_modifyitems  # noqa: F401 - the root conftest's collection hook


def pytest_configure(config):
    config.addinivalue_line("markers", "reader: starts a served reader")


@pytest.fixture
def shared():
    return 1


@pytest.fixture
def chosen(request):
    return request.param
""",
    "formplayer/__init__.py": "",
    "formplayer/conftest.py": """
import pytest


@pytest.fixture
def evidence():
    return print
""",
    "formplayer/test_planted_formplayer.py": """
import pytest


@pytest.mark.parametrize("value", [1, 2])
@pytest.mark.parametrize("chosen", ["a"], indirect=True)
def test_resolves(evidence, shared, request, value, chosen):
    pass
""",
    "android/__init__.py": "",
    "android/conftest.py": """
import pytest


@pytest.fixture
def android_walk_evidence():
    return print


@pytest.fixture
def leaning(nowhere_beneath):
    return nowhere_beneath


@pytest.fixture
def by_value(request):
    return request.getfixturevalue("nowhere_by_value")
""",
    "android/test_planted_android.py": """
import pytest


def test_resolves_its_own(android_walk_evidence, shared):
    pass


@pytest.mark.reader
def test_asks_a_sibling_packages_fixture(evidence):
    pass


def test_asks_through_a_fixture(leaning):
    pass
""",
    "android/test_planted_value.py": """
def test_asks_by_value(request):
    request.getfixturevalue("evidence")
""",
    "android/test_planted_value_through_a_fixture.py": """
def test_asks_by_value_through_a_fixture(by_value):
    pass
""",
    "android/test_planted_value_held.py": """
def test_asks_by_a_name_it_holds(request):
    name = "android_walk_evidence"
    request.getfixturevalue(name)
""",
    "android/test_planted_value_kept.py": """
def test_keeps_the_method(request):
    get = request.getfixturevalue
    get("android_walk_evidence")
""",
    "formplayer/test_planted_value_resolves.py": """
def test_asks_its_own_by_value(request):
    request.getfixturevalue("evidence")
    request.getfixturevalue("shared")
""",
}


def test_the_collection_names_each_fixture_a_test_asks_for_that_its_package_does_not_define(tmp_path):
    session = tmp_path / "session"
    for name, text in _FIXTURES_SESSION.items():
        path = session / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    completed = subprocess.run(
        [sys.executable, "-m", "pytest", "--rootdir", str(session), "-p", "no:cacheprovider", "--collect-only", "-q",
         str(session)],
        cwd=session,
        env={**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "PYTEST_ADDOPTS": ""},
        capture_output=True,
        text=True,
        check=False,
        timeout=300,
    )
    said = completed.stdout + completed.stderr
    assert completed.returncode == 4, said
    named = sorted(line.strip() for line in said.splitlines() if " asks for " in line)
    assert named == [
        "android/test_planted_android.py::test_asks_a_sibling_packages_fixture asks for 'evidence'",
        "android/test_planted_android.py::test_asks_through_a_fixture asks for 'nowhere_beneath'",
        "android/test_planted_value.py::test_asks_by_value asks for 'evidence'",
        "android/test_planted_value_through_a_fixture.py::test_asks_by_value_through_a_fixture asks for"
        " 'nowhere_by_value'",
    ], said
    unspelled = sorted(
        (line.strip().partition(" reaches the one at ")[0], line.strip().rpartition("/")[2])
        for line in said.splitlines()
        if " reaches the one at " in line
    )
    assert unspelled == [
        ("android/test_planted_value_held.py::test_asks_by_a_name_it_holds", "test_planted_value_held.py:4"),
        ("android/test_planted_value_kept.py::test_keeps_the_method", "test_planted_value_kept.py:3"),
    ], said


# A planted proof/ tree: a reader package's test module, a helper module of that package, a conftest.py of the
# package and the root, and a module of the lane's own outside the readers' packages. A line the check refuses
# ends with "# refused".
_READS_TREE = {
    "__init__.py": "",
    "conftest.py": """
import pytest


@pytest.fixture
def restored_by_the_root(android_documents):
    return (android_documents["targeted-root-fixture"].root / "restore.xml").read_bytes()


@pytest.fixture
def listed_by_the_root(document):
    return sorted(document.root.iterdir())  # refused
""",
    "observe/__init__.py": "",
    "observe/shared.py": """
def authored(document):
    directory = document.root / "authored"
    return _media(document.root), directory
""",
    "android/__init__.py": "",
    "android/conftest.py": """
import pytest


@pytest.fixture
def restore_of(document):
    return (document.root / "restore.xml").read_bytes()
""",
    "android/helpers.py": """
def restored(document):
    return (document.root / "restore.xml").read_bytes()


def listed(document):
    return sorted(document.root.iterdir())  # refused
""",
    "android/test_planted_unreadable.py": """
def test_unreadable(android_documents):
    (android_documents["targeted-unreadable"].root / "restore.xml"  # refused
""",
    "android/test_planted_reads.py": """
import os
from pathlib import Path

import pytest

from proof.android import helpers
from proof.android.helpers import listed, restored
from proof.observe import shared

DOCUMENT = "targeted-by-constant"
RESTORE = "restore.xml"
KEPT = shared.documents["targeted-at-load"].root  # refused


def _restored(document):
    return (document.root / "restore.xml").read_bytes()


def _handed(held):
    return _restored(held)


def _first(held):
    return (held[0].root / "restore.xml").read_bytes()


def test_by_literal(android_documents):
    document = android_documents["targeted-by-literal"]
    _restored(document)


def test_by_constant_through_two_helpers(webapps_documents):
    _handed(webapps_documents[DOCUMENT])


def test_directly(android_documents):
    (android_documents["targeted-direct"].root / "hq-side.json").read_text()


def test_by_constant_file_and_segments(android_documents):
    document = android_documents["targeted-segments"]
    (document.root / RESTORE).read_bytes()
    (document.root / "authored" / "app.json").read_bytes()


def test_by_imported_helper(android_documents):
    restored(android_documents["targeted-imported"])


def test_by_module_attribute(android_documents):
    helpers.restored(android_documents["targeted-attribute"])


async def test_async(android_documents):
    (android_documents["targeted-async"].root / "restore.xml").read_bytes()


class TestGrouped:
    def _read(self, document):
        return (document.root / "restore.xml").read_bytes()

    def test_method(self, android_documents):
        self._read(android_documents["targeted-method"])


def test_asking_is_no_read(android_documents):
    assert (android_documents["targeted-probed"].root / "restore.xml").exists()


def test_handed_to_the_lanes_own_module(android_documents):
    shared.authored(android_documents["targeted-shared"])


@pytest.mark.parametrize("document_id", ["targeted-a", "targeted-b"])
def test_by_parameter(android_documents, document_id):
    document = android_documents[document_id]
    _restored(document)


def test_by_a_name_the_test_binds_twice(android_documents):
    document = android_documents["targeted-one"]
    document = android_documents["targeted-two"]
    (document.root / "restore.xml").read_bytes()


def test_by_a_file_name_the_source_does_not_spell(android_documents, name):
    (android_documents["targeted-named"].root / name).read_bytes()


def test_by_a_helper_that_subscripts_its_argument(android_documents):
    _first([android_documents["targeted-listed"]])


def test_by_its_fixture(document):
    (document.root / "restore.xml").read_bytes()


def test_keeps_the_directory(android_documents):
    root = android_documents["targeted-kept"].root  # refused
    (root / "restore.xml").read_bytes()


def test_joins_by_a_method(android_documents):
    android_documents["targeted-joined"].root.joinpath("restore.xml").read_bytes()  # refused


def test_hands_the_directory_to_a_call(android_documents):
    Path(android_documents["targeted-path"].root, "restore.xml").read_bytes()  # refused
    os.listdir(android_documents["targeted-listdir"].root)  # refused


def test_hands_a_document_to_a_helper_that_escapes(android_documents):
    listed(android_documents["targeted-escaping"])
""",
}


def _planted(tmp_path):
    root = tmp_path / "proof"
    for name, text in _READS_TREE.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(text), encoding="utf-8")
    return root


def test_the_analysis_names_the_document_and_file_of_each_read_and_none_where_the_source_does_not(tmp_path):
    root = _planted(tmp_path)
    analysis = static_reads.analyze(static_reads.held_modules(root), root)
    found = sorted((read.where.rpartition("::")[2], read.document, read.file) for read in analysis.reads)
    assert found == sorted([
        ("restored_by_the_root", "targeted-root-fixture", "restore.xml"),
        ("restore_of", None, "restore.xml"),
        ("test_by_literal", "targeted-by-literal", "restore.xml"),
        ("test_by_constant_through_two_helpers", "targeted-by-constant", "restore.xml"),
        ("test_directly", "targeted-direct", "hq-side.json"),
        ("test_by_constant_file_and_segments", "targeted-segments", "restore.xml"),
        ("test_by_constant_file_and_segments", "targeted-segments", "authored/app.json"),
        ("test_by_imported_helper", "targeted-imported", "restore.xml"),
        ("test_by_module_attribute", "targeted-attribute", "restore.xml"),
        ("test_async", "targeted-async", "restore.xml"),
        ("TestGrouped.test_method", "targeted-method", "restore.xml"),
        ("test_by_parameter", None, "restore.xml"),
        ("test_by_a_name_the_test_binds_twice", None, "restore.xml"),
        ("test_by_a_file_name_the_source_does_not_spell", "targeted-named", None),
        ("test_by_a_helper_that_subscripts_its_argument", None, "restore.xml"),
        ("test_by_its_fixture", None, "restore.xml"),
    ])


def test_the_analysis_refuses_each_use_of_a_documents_directory_it_cannot_hold_where_it_is_written(tmp_path):
    root = _planted(tmp_path)
    analysis = static_reads.analyze(static_reads.held_modules(root), root)
    marked = sorted(
        (f"proof/{name}", number)
        for name, text in _READS_TREE.items()
        for number, line in enumerate(textwrap.dedent(text).splitlines(), start=1)
        if line.endswith("# refused")
    )
    refused = sorted({(refusal.where, refusal.line) for refusal in analysis.refusals})
    assert refused == marked, [static_reads.refusal_said(refusal) for refusal in analysis.refusals]
    # The refusal through a helper names the test that hands it the document, and each says what to write.
    [through] = [refusal for refusal in analysis.refusals if refusal.where.endswith("android/helpers.py")]
    assert "test_hands_a_document_to_a_helper_that_escapes" in through.said, through
    assert all("Spell the read as" in static_reads.refusal_said(refusal) for refusal in analysis.refusals)
    # A module the check cannot parse is refused, never skipped as though it read nothing.
    [unreadable] = [refusal for refusal in analysis.refusals if refusal.where.endswith("test_planted_unreadable.py")]
    assert "cannot be read as Python" in unreadable.said, unreadable


def test_every_reader_test_reads_only_files_its_corpus_document_holds():
    from proof.checks import corpus

    documents = {document.id: document for document in corpus.load(corpus.corpus_root()).emitted}
    analysis = static_reads.analyze(static_reads.held_modules())
    reads = analysis.reads
    assert reads, "The analysis found no corpus read in any reader package, which they hold, so it reads nothing."
    problems = [static_reads.refusal_said(refusal) for refusal in analysis.refusals]
    for read in reads:
        at = f"{read.where} (line {read.line}, read at {read.read_at})"
        if read.document is None or read.file is None:
            problems.append(
                f"{at} reads a file beside a corpus document whose "
                + ("id" if read.document is None else "file name")
                + " its source does not spell, so no run without the readers can tell whether the document holds"
                " it. Take the document by a literal id or a module constant and name the file literally."
            )
        elif read.document not in documents:
            problems.append(f"{at} reads {read.file} beside {read.document}, which the corpus does not hold.")
        elif not (documents[read.document].root / read.file).exists():
            problems.append(
                f"{at} reads {read.file} beside {read.document}, which holds no such file. Declare it in the"
                " document's own source (a targeted document's files), or read the cases the lane serves every"
                " other test of the document (proof.observe.casedata.document_case_database)."
            )
    assert not problems, "\n".join(problems)
