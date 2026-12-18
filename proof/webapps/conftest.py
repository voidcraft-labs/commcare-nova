"""Fixtures for the Web Apps driver's own tests (the session's services are ``proof/conftest.py``'s).

``DOCUMENTS`` names every corpus document these tests read, which is what a
stored outcome of this package is keyed by (``proof.store.queue.PACKAGE_DATA``),
as the Formplayer runner's tests name theirs.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

# Every corpus document a test of this package reads, by id, and no other.
DOCUMENTS = (
    "hq-case-lists",
    "hq-question-display",
    "hq-lookups",
    "hq-service-visits",
    "hq-media",
    "hq-advanced",
    "hq-search",
    "hq-empty-search",
    "targeted-question-calendar",
    "prompt-periods",
    "prompt-period-spellings",
    "prompt-period-held",
    "case-capture-multiple",
    "case-capture-repeat",
    "case-list-browse",
    "case-list-inline",
    "case-operation-conditional",
    "case-operation-key",
    "case-operation-query",
    "localization-bilingual",
    "media-language-files",
    "media-only",
    "navigation-base",
    "no-matches-basic",
    "prompt-checkboxes",
    "prompt-widgets",
    "search-browse",
    "targeted-menu-badges",
    "targeted-worker-messages",
    "targeted-web-form-activity",
    "targeted-form-behavior-pragmas",
    "targeted-repeat-invitations",
    "targeted-face-photo",
    "search-named-parent",
    "search-grouped-prompts",
    "targeted-capture-widgets",
    "targeted-custom-tile",
    "targeted-empty-list-no-english",
    "targeted-form-link-hidden-target",
    "targeted-case-choice-values",
    "targeted-case-map",
    "targeted-case-list-icon-action",
    "targeted-case-list-device-lookup",
    "targeted-reached-choice-columns",
    "targeted-relative-case-dates",
    "targeted-hidden-column",
    "targeted-independent-case-order",
    "targeted-hidden-from-menu",
    "targeted-label-content",
    "targeted-listed-forms",
    "targeted-media-slots",
    "targeted-menu-layouts",
    "targeted-missing-media",
    "targeted-multi-select-destinations",
    "targeted-number-keypad",
    "targeted-platform-declaration",
    "targeted-search-no-title",
    "targeted-search-workflow",
    "targeted-styled-value",
    "targeted-survey-menu",
    "targeted-tile-group-filter",
    "targeted-tile-hidden-order",
    "tile-detail-layout",
    "tile-detail-tabs",
    "tile-named-layout",
    "tile-named-headings",
    "tile-persistent-external",
    "tile-persistent-inline",
    "tile-persistent-line",
)
# Every retained control (``proof/controls/``) a test of this package reads, by id, and no other.
CONTROLS = ("case-operation-query",)


class _Named(dict):
    def __missing__(self, document_id):
        pytest.fail(
            f"A Web Apps test read the corpus document {document_id}, which proof/webapps/conftest.py::DOCUMENTS"
            " does not name, so a change to it would not invalidate the package's stored outcome. Add it to"
            " DOCUMENTS."
        )


@pytest.fixture(scope="session")
def webapps_documents():
    """The corpus documents ``DOCUMENTS`` names, by id; a test of a document the corpus lacks fails."""
    from proof.checks import corpus

    found = {document.id: document for document in corpus.load(corpus.corpus_root()).emitted}
    missing = sorted(set(DOCUMENTS) - set(found))
    if missing:
        pytest.fail(
            f"The corpus holds no {missing}, which proof/webapps/conftest.py::DOCUMENTS names as the documents"
            " the Web Apps tests read. Name documents the corpus holds."
        )
    return _Named({document_id: found[document_id] for document_id in DOCUMENTS})


@pytest.fixture(scope="session")
def webapps_controls():
    """The retained controls ``CONTROLS`` names, by id; a test of a control ``proof/controls/`` lacks fails."""
    from proof.checks import corpus

    found = {control.id: control for control in corpus.load_controls() if control.id in CONTROLS}
    missing = sorted(set(CONTROLS) - set(found))
    if missing:
        pytest.fail(
            f"proof/controls holds no {missing}, which proof/webapps/conftest.py::CONTROLS names as the controls"
            " the Web Apps tests read. Name controls proof/controls holds."
        )
    return found


@pytest.fixture
def evidence(request):
    """Writes what a test observed into the run's output (``webapps/<test>/<name>.json``), for a person to read."""

    def write(name, value):
        directory = Path(os.environ.get("PROOF_OUT") or "/tmp") / "webapps" / request.node.name
        directory.mkdir(parents=True, exist_ok=True)
        (directory / f"{name}.json").write_text(
            json.dumps(value, indent=1, sort_keys=True, ensure_ascii=False), encoding="utf-8"
        )

    return write
