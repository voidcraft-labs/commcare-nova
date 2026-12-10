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
- Every file a test of a served reader's package reads beside a corpus
  document is one the document holds, and the check names both of every
  such read: a document taken by a literal id or a module constant, through
  the module's own helpers as well. The plausible failures: a test reading
  ``restore.xml`` beside a document that declares none (its targeted
  source's ``files``), and a read the analysis cannot attribute passing
  unseen.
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
    ], said


_READS_MODULE = textwrap.dedent('''
    import pytest

    DOCUMENT = "targeted-by-constant"


    def _restored(document):
        return (document.root / "restore.xml").read_bytes()


    def _handed(held):
        return _restored(held)


    def test_by_literal(android_documents):
        document = android_documents["targeted-by-literal"]
        _restored(document)


    def test_by_constant_through_two_helpers(webapps_documents):
        _handed(webapps_documents[DOCUMENT])


    def test_directly(android_documents):
        (android_documents["targeted-direct"].root / "hq-side.json").read_text()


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


    def test_reads_nothing(android_documents):
        android_documents["targeted-unread"]
''')


def test_the_analysis_names_the_document_and_file_of_each_read_and_none_where_the_source_does_not(tmp_path):
    module = tmp_path / "test_planted_reads.py"
    module.write_text(_READS_MODULE, encoding="utf-8")
    found = sorted(
        (read.where.rpartition("::")[2], read.document, read.file) for read in static_reads.corpus_reads(module)
    )
    assert found == sorted([
        ("test_by_literal", "targeted-by-literal", "restore.xml"),
        ("test_by_constant_through_two_helpers", "targeted-by-constant", "restore.xml"),
        ("test_directly", "targeted-direct", "hq-side.json"),
        ("test_by_parameter", None, "restore.xml"),
        ("test_by_a_name_the_test_binds_twice", None, "restore.xml"),
        ("test_by_a_file_name_the_source_does_not_spell", "targeted-named", None),
    ])


def test_every_reader_test_reads_only_files_its_corpus_document_holds():
    from proof.checks import corpus

    documents = {document.id: document for document in corpus.load(corpus.corpus_root()).emitted}
    reads = [read for path in static_reads.reader_test_modules() for read in static_reads.corpus_reads(path)]
    assert reads, "The analysis found no corpus read in any reader package, which they hold, so it reads nothing."
    problems = []
    for read in reads:
        at = f"{read.where} (line {read.line})"
        if read.document is None or read.file is None:
            problems.append(
                f"{at} reads a file beside a corpus document whose "
                + ("id" if read.document is None else "file name")
                + " its source does not spell, so no run without the readers can tell whether the document holds"
                " it. Take the document by a literal id or a module constant and name the file literally."
            )
        elif read.document not in documents:
            problems.append(f"{at} reads {read.file} beside {read.document}, which the corpus does not hold.")
        elif not (documents[read.document].root / read.file).is_file():
            problems.append(
                f"{at} reads {read.file} beside {read.document}, which holds no such file. Declare it in the"
                " document's own source (a targeted document's files), or read the cases the lane serves every"
                " other test of the document (proof.observe.casedata.document_case_database)."
            )
    assert not problems, "\n".join(problems)
