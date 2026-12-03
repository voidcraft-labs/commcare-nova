"""Helpers for the HQ package's own tests.

HQ's boot (``hq``), the network watch (``network``) and the HQ timings
(``timed``) are the whole harness's, in ``proof/conftest.py``; ``timed`` is
imported here for the tests that time HQ's operations. This module adds what
only HQ's own tests read: HQ's suite-test app, a Nova-shaped upload of it, a
form validator that counts what HQ sends it, and the corpus documents the
package's tests read (``DOCUMENTS``, through ``documents``).

``DOCUMENTS`` names every corpus document a test of this package reads, which
is what a stored outcome of the package is keyed by
(``proof.store.queue.PACKAGE_DATA``), as the other packages name theirs.
The tests read the corpus's own emission (the capture's two imports and the
HQ import file); a control, which may hold the legacy layout, is read only by
``test_fuzzy_sort_keys.py``, which publishes it as the lane publishes any
control (``proof.observe.publish.create``).
"""

from __future__ import annotations

import json
import os
from contextlib import contextmanager
from pathlib import Path

import pytest

from proof.conftest import timed  # noqa: F401  (HQ's tests time their operations with it)

# Every corpus document a test of this package reads, by id, and no other: the seven whose branches
# ``test_branches.py`` holds, the four the publish, import file and retained read tests publish, the one whose
# local archive ``test_publish.py``'s archive tests read (``case-list-local``, which runs on both platforms, where
# ``case-list-inline`` runs in Web Apps only and has no local archive), the two more
# the drift groups of ``test_retained_reads.py`` publish, the two whose lists ``test_fuzzy_sort_keys.py``
# searches (``test_date_pattern_characters.py`` publishes ``case-list-inline``, named above), the six more
# the publish gates' tests publish (``test_version_floor.py``, ``test_plan_features.py``, ``test_flag_probe.py``
# and ``test_logos.py``, which also read ``lookup-app``, ``search-parent`` and ``media-rich``, named above), and
# the eight migration witnesses whose A the migration groups of ``test_retained_reads.py`` publish
# (``MIGRATION_WITNESSES``).
DOCUMENTS = (
    "targeted-calculation-text-names",
    "lookup-app",
    "hq-lookup-data",
    "hq-lookup-types",
    "hq-lookups",
    "media-rich",
    "location-multirung",
    "search-parent",
    "nested-menu-registration-children",
    "localization-bilingual",
    "connect-deliver-custom",
    "navigation-base",
    "targeted-form-links-hidden-and-fallback",
    "case-list-inline",
    "case-list-local",
    "targeted-hq-side-lookup",
    "targeted-indexed-lookup",
    "targeted-hq-side-owned",
    "search-registration-link",
    "targeted-hq-side-state",
    "case-operation-query",
    "targeted-shared-property-sort",
    "prompt-widgets",
    "case-worker-followup",
    "worker-district-code",
    "location-direct",
    "case-capture-followup",
    "media-only",
    "targeted-search-workflow",
    "targeted-migration-search-workflow",
    "targeted-migration-case-writes",
    "targeted-migration-attachment",
    "targeted-migration-extension-children",
    "targeted-migration-query-repeats",
    "targeted-migration-form-links",
    "targeted-migration-groups-preloads",
    "targeted-migration-repeat-counts",
)


class _Named(dict):
    def __missing__(self, document_id):
        pytest.fail(
            f"An HQ test read the corpus document {document_id}, which proof/hq/conftest.py::DOCUMENTS does not"
            " name, so a change to it would not invalidate the package's stored outcome. Add it to DOCUMENTS."
        )


@pytest.fixture(scope="module")
def native_capture(captures):
    """Read a request from the publish-test apps in the native product that the package key names."""
    from proof.checks.corpus import _captured

    def read(document, name):
        return _captured(captures / document / "minimum", name)

    return read


def load_corpus():
    """The corpus the run checks (``proof.checks.cases.load_corpus``), for a test of this package that collects its
    parameters from it (``test_branches.py``): every corpus read of the package goes through this module, which
    keys the package's outcome (``DOCUMENTS``)."""
    from proof.checks.cases import load_corpus as loaded

    return loaded()


@pytest.fixture(scope="session")
def documents():
    """The corpus documents ``DOCUMENTS`` names, by id; a test of a document the corpus lacks, or one
    ``DOCUMENTS`` does not name, fails."""
    from proof.checks import corpus

    found = {document.id: document for document in corpus.load(corpus.corpus_root()).emitted}
    missing = sorted(set(DOCUMENTS) - set(found))
    if missing:
        pytest.fail(
            f"The corpus holds no {missing}, which proof/hq/conftest.py::DOCUMENTS names as the documents HQ's own"
            " tests read. Name documents the corpus holds."
        )
    return _Named({document_id: found[document_id] for document_id in DOCUMENTS})


# The migration witnesses (``proof/targeted/documents/migrations.ts``): targeted documents whose A is the export of
# the app from before a migration, retained under ``proof/migrations/<id>/``. Together they hold every placement
# class of a case block Nova's first publish wrote before step 5, so HQ's reads of their A hold how HQ keeps each
# one.
MIGRATION_WITNESSES = (
    "targeted-migration-search-workflow",
    "targeted-migration-case-writes",
    "targeted-migration-attachment",
    "targeted-migration-extension-children",
    "targeted-migration-query-repeats",
    "targeted-migration-form-links",
    "targeted-migration-groups-preloads",
    "targeted-migration-repeat-counts",
)
MIGRATIONS = Path(__file__).resolve().parent.parent / "migrations"


def retained_migration_a(document):
    """The witness's A under its minimum configuration, and whether it is the retained one.

    A is always the corpus document's own minimum export: where
    ``proof/migrations/<id>/`` holds it, the corpus writer copied the retained
    bodies and configurations into the document, and where it holds none yet,
    A is the document's own first publish, the bytes ``python3 -m
    proof.checks.controls <corpus> <id> --migration-a`` retains.
    """
    return document.exports["minimum"], (MIGRATIONS / document.id).is_dir()


# The retained controls a test of this package reads (``test_fuzzy_sort_keys.py``).
CONTROLS = ("case-operation-query", "targeted-shared-property-sort")


@pytest.fixture(scope="session")
def hq_controls():
    """The retained controls ``CONTROLS`` names, by id; a test of a control ``proof/controls/`` lacks fails."""
    from proof.checks import corpus

    found = {control.id: control for control in corpus.load_controls() if control.id in CONTROLS}
    missing = sorted(set(CONTROLS) - set(found))
    if missing:
        pytest.fail(
            f"proof/controls holds no {missing}, which proof/hq/conftest.py::CONTROLS names as the controls"
            " the HQ tests read. Retain them."
        )
    return found


HQ_ROOT = Path(os.environ.get("PROOF_HQ", "/opt/hq"))
# An app HQ's own suite tests build (one basic module, two forms with
# update_case actions), read as HQ's import API receives an app file.
HQ_TEST_APP = HQ_ROOT / "corehq/apps/app_manager/tests/data/suite/app.json"


class CountingValidator:
    """Formplayer's own form validation (``proof.hq.seams.formplayer_validation``), counting the forms HQ sends
    it."""

    def __init__(self):
        self.calls = 0

    def __call__(self, xml):
        from proof.hq.seams import formplayer_validation

        self.calls += 1
        return formplayer_validation(xml)


def hq_test_app() -> dict:
    return json.loads(HQ_TEST_APP.read_text())


def hq_test_app_with_menu_ids() -> dict:
    """HQ's suite-test app with an id on each menu, as every app Nova publishes holds one.

    A stable id here also keeps two publishes of this fixture from acquiring different menu ids during
    validation (Application.ensure_module_unique_ids).
    """
    app = hq_test_app()
    for index, module in enumerate(app["modules"]):
        module["unique_id"] = f"{index + 1:032x}"
    return app


def nova_shaped_upload(app_json: dict, app_name: str, app_id: str | None = None):
    """A multipart body shaped as Nova's ``importApp`` sends it.

    Fields in Nova's order (``waf_padding`` of 16384 "x", ``app_name``,
    ``app_id`` on an update only, then ``app_file`` named ``app.json`` with
    type ``application/json``), framed by an undici-style boundary.
    """
    from proof.hq.operations import Upload

    boundary = "----formdata-undici-049938641344"
    fields = [("waf_padding", None, b"x" * 16384), ("app_name", None, app_name.encode())]
    if app_id is not None:
        fields.append(("app_id", None, app_id.encode()))
    fields.append(("app_file", "app.json", json.dumps(app_json).encode()))
    body = b""
    for name, filename, content in fields:
        body += f"--{boundary}\r\n".encode()
        disposition = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disposition += f'; filename="{filename}"\r\nContent-Type: application/json'
        body += disposition.encode() + b"\r\n\r\n" + content + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    return Upload(body, f"multipart/form-data; boundary={boundary}")


def nova_shaped_media_upload(zip_bytes: bytes):
    """Send the ZIP emitted by Nova in the bulk media endpoint's multipart shape."""
    from proof.hq.operations import Upload

    boundary = "----formdata-undici-0123456789"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="waf_padding"\r\n\r\n'.encode()
        + b"x" * 16384
        + f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="bulk_upload_file";'
        f' filename="multimedia.zip"\r\nContent-Type: application/zip\r\n\r\n'.encode()
        + zip_bytes
        + f"\r\n--{boundary}--\r\n".encode()
    )
    return Upload(body, f"multipart/form-data; boundary={boundary}")


@contextmanager
def captured_queries(connection):
    """Django's ``CaptureQueriesContext`` over ``connection``, with its query log emptied first.

    The context captures the log's entries between its start and its end, and the log keeps at most
    ``connection.queries_limit`` of them, dropping the oldest. With HQ's speed seams off (``PROOF_HQ_SPEED=0``) and
    DEBUG on, every query of the process is logged, so after a document's observation the log is full, its length
    no longer moves, and the context captures nothing: an assertion that no query ran would pass whatever ran. A
    capture that itself fills the log is refused for the same reason.
    """
    from django.test.utils import CaptureQueriesContext

    connection.queries_log.clear()
    with CaptureQueriesContext(connection) as captured:
        yield captured
    if len(connection.queries_log) >= connection.queries_limit:
        raise AssertionError(
            f"The capture over {connection.alias} filled Django's query log ({connection.queries_limit} queries), so"
            " what it captured is not every query that ran. Capture a smaller block."
        )
