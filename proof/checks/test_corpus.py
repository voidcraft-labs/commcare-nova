"""The checks read the corpus in its layout, and refuse one they cannot read.

Contract (the corpus-and-checks contract, "The corpus on disk"): ``corpus.load``
reads ``index.json`` and each document's directory, resolving each export's
configuration from ``configurations.json`` into the configuration HQ's
seams take, with Nova's verdict beside every export and the wire layout and
languages in ``document.json``. The plausible failures: a document silently
dropped (an index naming a directory that is not there), an export checked
under a configuration nobody defined or one Nova's publish refuses, a
configuration or verdict read loosely (a key misspelled, so a flag or
privilege the document needs is off), and an edit's entities placed without
the layout Nova emitted. A corpus the queue builder sampled
(``proof.store.queue.sampled``) is checked over its sample alone and still
reads, by id, every document it emitted; the plausible failure is a test
that names a document the sample left out failing every sampled run.

The emission never starts HQ, so a configuration's privileges are what the
lane derives from the apps Nova sends (``configurations.privileges_for``)
plus those the document names. The plausible failures there: the derivation
reading another capture than the minimum configuration's create and D′'s
update (so a privilege the content needs is off), a privilege the document
names lost, and a process that never booted HQ silently reading a
configuration with no privileges at all.

The plan privileges Nova's publish asks a person to confirm are derived from
the document (``planPrivileges`` in each verdict, D's and D′'s), and the
oracle derives the same set from HQ's own model of the apps those publishes
sent; on every corpus document the two are equal. The plausible failures: a
Nova rule that misses content HQ gates (a publish lands where HQ fails the
build or drops the content), and one that asks for a privilege no HQ reader
needs (a publish waits on a confirmation nothing needs).

A first publish is read in the layout its create's sidecar marks
(``corpus._captured``, ``Export``): the two-import layout (``"layout": 2``)
gives the shell as ``create`` and the import that fills it as ``content``,
and a sidecar without the key, which a control retained before the two
imports holds, gives one ``create`` that is its own ``content``. The
plausible failures: a reader of state A's app that reads the shell, a legacy
control read as two imports (so its every group fails), a marker the checks
do not know read as either layout, and a marked directory without its
content read as legacy.

The input manifest (``inputs.json``) is what the lane keys every
observation by, so a digest that is not the bytes the checks read would let
a stale record stand in for a changed input; it is recomputed here from the
files with Python's own ``hashlib`` and ``zipfile``.

A migration witness's A is retained under ``proof/migrations/<id>/``
(``proof.checks.controls.retain_migration_a``): every directory there is an
emitted witness's, every witness has one, and each holds its first publish's
two imports under each configuration its ``configurations.json`` names and
nothing beyond them; and every identity move names witnesses the corpus
emitted. The plausible failures: a witness republished over no retained A (its
A would be the current code's, so proof 1 compares nothing a migration
moves), a retained A left behind its witness, a file kept beside the set that
no reader reads, and a move scoped to a document that is no witness.

The corpus holds each shape a reader or a check reads, so a fixture change
cannot leave one with nothing of that shape to read: some document holds each
query-repeat placement, model iteration and the count placement, and some
advanced module holds a load and an open action. The plausible failure: a
document that held the only count-placement repeat rewritten to read no
answer, or the only advanced module's carried create rewritten so no link
carries it, so the native family and the editor saves never meet that shape
again. The observation is the app the corpus sends HQ, its JSON and its
XForms.

The corpus holds the documents its sources name: its fixed floor (the
producers', workforce, expander and targeted documents, those Nova admits)
matches the declared fixed count below. Those documents are emitted alongside
the requested fuzz sample. The plausible failure: a source that silently
stops emitting a document (a maker dropped from ``TARGETED_DOCUMENTS``, a
refusal by the gate the emission records instead of failing), which every
other test would pass by reading less.

The accepted case is a real corpus document copied as it was emitted; each
refusal changes one thing in a copy of it.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import zipfile

import pytest
from lxml import etree

from proof.checks import cases, configurations, controls, corpus, registers
from proof.hq.configuration import DEFAULT_COMMCARE_VERSION

# The fields of HQ's source a captured update is built over (``proof/corpus/publish.ts::AssumedSource``).
ASSUMED_SOURCE_FIELDS = frozenset(
    {
        "doc_type",
        "build_spec.version",
        "profile",
        "translations",
        "add_ons",
        "langs",
        "auto_gps_capture",
        "cloudcare_enabled",
    }
)


@pytest.fixture
def copied(tmp_path):
    # These layout controls change both phases of a first publish, its republish, and its maximum configuration.
    source = cases.load_corpus().document("arithmetic")
    shutil.copytree(source.root, tmp_path / source.id)
    (tmp_path / "index.json").write_text(json.dumps({"seed": 1, "sample": 0, "documents": [{"id": source.id}]}))
    return tmp_path, source.id


def test_a_document_is_read_with_every_export_and_its_configuration(copied):
    root, document_id = copied
    document = corpus.load(root).document(document_id)
    assert document.exports, "the document is exported under at least its minimum configuration"
    for name, export in document.exports.items():
        assert export.configuration.name == name
        assert export.create.upload().body and export.content.upload().body and export.republish.upload().body
    # A `.ccz` installs an app on Android, so the corpus writes a local archive exactly where D declares Android
    # and Nova's download makes one for its project space; where it refuses one (workers-sent-elsewhere), the
    # document states the refusal in its place, which the bar holds to A (bar.local_outcome).
    android = corpus.ANDROID in document.platforms()
    made = android and document.local_refusal is None
    assert (document.local_ccz is not None) == made
    assert (document.local_again_ccz is not None) == made
    assert [language["tag"] for language in document.wire_languages], "every document has a language"


def test_a_sampled_corpus_checks_its_sample_and_reads_every_document_it_emitted(tmp_path):
    from proof.store import queue

    names = ("one", "two", "three")
    for name in names:
        (tmp_path / name).mkdir()
    index = {"seed": 1, "sample": 0, "documents": [{"id": name, "source": f"producer:{name}"} for name in names]}
    (tmp_path / "index.json").write_text(json.dumps(index))
    assert corpus.load(tmp_path).unsampled == ()

    kept = queue.sampled(tmp_path, 1)
    left = sorted(set(names) - set(kept))
    loaded = corpus.load(tmp_path)
    assert [document.id for document in loaded.documents] == kept
    assert sorted(document.id for document in loaded.unsampled) == left
    assert sorted(document.id for document in loaded.emitted) == sorted(names)
    assert loaded.document(left[0]).source == f"producer:{left[0]}"
    # A sample of the sample still lists every document the corpus emitted.
    queue.sampled(tmp_path, 1)
    assert sorted(document.id for document in corpus.load(tmp_path).emitted) == sorted(names)
    # A document the sample left out is read from its directory, so the directory must be there.
    shutil.rmtree(tmp_path / left[0])
    with pytest.raises(corpus.CorpusLayoutError, match=f"lists {left[0]}, and"):
        corpus.load(tmp_path)


def _corpus_document(document_id):
    found = [document for document in cases.load_corpus().emitted if document.id == document_id]
    if not found:
        pytest.fail(f"The corpus holds no {document_id}, which this test reads.")
    return found[0]


@pytest.mark.parametrize(
    ("document_id", "expected"),
    [
        # A lookup workbook pushed and forms reading tables, and Save to Case blocks.
        ("lookup-app", ["CLOUDCARE", "LOOKUP_TABLES", "VELLUM_SAVE_TO_CASE"]),
        # A survey writing the worker's record.
        ("case-worker-survey", ["CLOUDCARE", "USERCASE"]),
        # A case list and its forms, which need only what every app does: Web Apps.
        ("case-list-local", ["CLOUDCARE"]),
    ],
)
def test_a_configuration_grants_the_privileges_hq_derives_from_what_nova_sends(hq, document_id, expected):
    document = _corpus_document(document_id)
    for name, export in document.exports.items():
        assert configurations.privileges_for(document.root, name) == expected, name
        assert list(export.configuration.privileges) == expected, name
        assert set(export.configuration.hq().privileges) == set(expected), name


# The privileges Nova's publish asks a person to confirm (``lib/commcare/planPrivileges.ts::requiredPlanPrivileges``),
# by their ``corehq/privileges.py`` constants. Web Apps is among them for an app that declares it: Nova asks for the
# plan feature and the lane grants it from the body's ``cloudcare_enabled`` (``configurations._needs_cloudcare``).
PLAN_PRIVILEGES = frozenset(
    {
        "CLOUDCARE",
        "USERCASE",
        "LOOKUP_TABLES",
        "CHILD_CASES",
        "FORM_LINK_WORKFLOW",
        "VELLUM_SAVE_TO_CASE",
        "LOCATIONS",
        "DATA_FORWARDING",
        "APP_DEPENDENCIES",
        "GEOCODER",
        "CUSTOM_ICON_BADGES",
        "LOCKED_ADMIN_QUESTIONS",
        "TEMPLATED_INTENTS",
        "CUSTOM_INTENTS",
    }
)


def _nova_plan_privileges(document):
    """The plan privileges Nova's publish asks to be confirmed for D and for D′, unioned: each verdict's
    ``planPrivileges`` (``proof/corpus/publish.ts::NovaPublishVerdict``)."""
    verdicts = [document.verdict]
    if document.edit is not None:
        verdicts.append(json.loads((document.edit.root / "verdict.json").read_text(encoding="utf-8")))
    found = set()
    for verdict in verdicts:
        named = verdict.get("planPrivileges") if isinstance(verdict, dict) else None
        if not isinstance(named, list):
            pytest.fail(f"{document.root} holds a verdict with no planPrivileges list; emit the corpus again.")
        found |= set(named)
    return found


@pytest.mark.parametrize("document", cases.document_params())
def test_nova_asks_for_the_plan_privileges_hqs_own_model_of_the_app_needs(hq, document):
    """Nova's derivation from the document, over D's create and D′'s update, names exactly the plan privileges the
    lane's oracle derives from HQ's own model of what the minimum configuration's publishes sent. On a document made
    in HQ those are Nova's publishes over A alone, never A itself: the app HQ made can need what Nova's publish no
    longer holds (``configurations.published_privileges``). A Nova rule that misses content HQ gates, or asks for a
    privilege no HQ reader needs, fails on the document that shows it."""
    nova = _nova_plan_privileges(document)
    assert nova <= PLAN_PRIVILEGES, sorted(nova - PLAN_PRIVILEGES)
    assert sorted(nova) == sorted(set(configurations.published_privileges(document.root)) & PLAN_PRIVILEGES)


def test_a_configuration_keeps_the_privileges_its_document_names(hq, copied):
    root, document_id = copied
    path = _configurations(root, document_id)
    value = json.loads(path.read_text())
    value["maximum"]["namedPrivileges"] = ["GEOCODER"]
    path.write_text(json.dumps(value))
    document = corpus.load(root).document(document_id)
    content = configurations.privileges_for(document.root, "minimum")
    assert "GEOCODER" not in content
    assert configurations.privileges_for(document.root, "maximum") == sorted({*content, "GEOCODER"})


def test_privileges_are_refused_for_an_unknown_configuration_or_a_lost_capture(hq, copied):
    root, document_id = copied
    directory = root / document_id
    assert configurations.privileges_for(directory, "minimum") is not None
    with pytest.raises(configurations.PrivilegeInputError, match="nobody-defined-this"):
        configurations.privileges_for(directory, "nobody-defined-this")
    lost = root / "lost"
    shutil.copytree(directory, lost)
    (lost / "export" / "minimum" / "create.json").unlink()
    with pytest.raises(configurations.PrivilegeInputError, match="create.json"):
        configurations.privileges_for(lost, "minimum")
    # A first publish in two imports whose content is gone: the shell holds no menu to derive a privilege from.
    no_content = root / "no-content"
    shutil.copytree(directory, no_content)
    assert corpus.load(root).document(document_id).exports["minimum"].two_imports
    (no_content / "export" / "minimum" / "content.json").unlink()
    with pytest.raises(configurations.PrivilegeInputError, match="content.json"):
        configurations.privileges_for(no_content, "minimum")


def test_a_process_that_never_booted_hq_reads_no_privileges(copied, monkeypatch):
    """Without HQ the corpus holds no derived privileges, so reading them is refused rather than empty."""
    root, document_id = copied
    configuration = corpus.load(root).document(document_id).configurations["minimum"]
    monkeypatch.setattr(corpus, "hq_booted", lambda: False)
    assert configuration.named_privileges == ()
    with pytest.raises(corpus.CorpusLayoutError, match="privileges_for"):
        _ = configuration.privileges


def test_every_configuration_builds_at_the_harness_version():
    """``proof/corpus/configurations.ts::CORPUS_COMMCARE_VERSION`` is the harness's own."""
    versions = {
        configuration.commcare_version
        for document in cases.load_corpus().emitted
        for configuration in document.configurations.values()
    }
    assert versions == {DEFAULT_COMMCARE_VERSION}


def _digest(path):
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def _entries_digest(path):
    with zipfile.ZipFile(path) as archive:
        entries = sorted(
            (info.filename, hashlib.sha256(archive.read(info)).hexdigest())
            for info in archive.infolist()
            if not info.is_dir()
        )
    text = json.dumps([list(entry) for entry in entries], separators=(",", ":"), ensure_ascii=False)
    return "entries-sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def test_the_input_manifest_names_the_bytes_each_part_reads():
    corpus_root = cases.load_corpus().root
    listed = json.loads((corpus_root / "inputs.json").read_text())["documents"]
    documents = cases.load_corpus().emitted
    assert set(listed) == {document.id for document in documents}
    edited = 0
    stopped = 0
    authored = 0
    media_documents = set()
    for document in documents:
        assert listed[document.id] == _digest(document.root / "inputs.json"), document.id
        manifest = document.inputs
        assert manifest["document"] == document.id
        assert set(manifest["configurations"]) == set(document.exports), document.id
        for name, parts in manifest["configurations"].items():
            for part, inputs in parts.items():
                for role, entry in inputs.items():
                    assert entry["digest"] == _digest(document.root / entry["path"]), (document.id, name, part, role)
            export = document.exports[name]
            if document.hq_authored:
                # A document made in HQ has no first publish: part a reads the app HQ made, and the files A is made
                # again from, in its place, and its privileges read that app and Nova's republish over it.
                authored += 1
                assert parts["a"]["authored.app"]["path"] == "authored/app.json", (document.id, name)
                assert parts["a"]["privileges.authored.app"]["path"] == "authored/app.json", (document.id, name)
                assert parts["a"]["seed"]["path"] == "authored/seed.json", (document.id, name)
                # Every file the unit makes A again from is a role part a reads, as the emission named it: a file the
                # emission's manifest leaves out (proof/corpus/inputs.ts) would leave A's key blind to it.
                from proof.observe.publish import authored_files

                for role, path in authored_files(document.root).items():
                    assert parts["a"].get(role, {}).get("path") == path, (document.id, name, role)
                assert not [
                    role
                    for role in parts["a"]
                    if role.startswith(("create.", "content.", "privileges.create.", "privileges.content."))
                ], (document.id, name)
                if export.republish_stopped is None:
                    assert parts["a"]["privileges.republish.request.body"]["path"] == "export/minimum/republish.body"
            else:
                assert parts["a"]["create.request.body"]["path"] == f"export/{name}/create.body"
                assert parts["a"]["privileges.create.request.body"]["path"] == "export/minimum/create.body"
            # A first publish in two imports is read whole by part a: the shell and the content.
            first = "content." if export.two_imports else "create."
            if export.two_imports:
                assert parts["a"]["content.request.body"]["path"] == f"export/{name}/content.body"
                assert parts["a"]["privileges.content.request.body"]["path"] == "export/minimum/content.body"
                assert "create.media.body" not in parts["a"] and "create.lookups.body" not in parts["a"]
            if export.republish_stopped is not None:
                # A republish Nova stopped before it sent anything is read by part b as its recorded outcome alone.
                stopped += 1
                assert set(parts["b"]) == {"outcome.json"}, (document.id, name)
                assert parts["b"]["outcome.json"]["path"] == f"export/{name}/outcome.json"
            else:
                assert parts["b"]["request.body"]["path"] == f"export/{name}/republish.body"
            if export.content is not None and export.content.lookups is not None:
                assert parts["a"][f"{first}lookups.body"]["path"] == (
                    f"export/{name}/{export.content.lookups.body_path.name}"
                )
            if export.republish is not None and export.republish.lookups is not None:
                assert parts["b"]["lookups.body"]["path"] == f"export/{name}/{export.republish.lookups.body_path.name}"
            # Each physical media body and sidecar belongs to exactly the part that replays it.
            def assert_uploads(captured, part, root, prefix):
                uploads = captured.media_uploads() if captured else ()
                if not uploads:
                    assert f"{prefix}media.body" not in part
                for index, (request, _) in enumerate(uploads):
                    role = "media" if index == 0 else f"media-{index + 1}"
                    assert part[f"{prefix}{role}.body"]["path"] == f"{root}/{request.body_path.name}"
                    assert part[f"{prefix}{role}.json"]["path"] == f"{root}/{request.body_path.with_suffix('.json').name}"
                    media_documents.add(document.id)

            assert_uploads(export.content, parts["a"], f"export/{name}", first)
            assert_uploads(export.republish, parts["b"], f"export/{name}", "")
            if name in (document.edit.exports if document.edit else {}):
                edited += 1
                assert parts["b_edit"]["request.body"]["path"] == f"edit/export/{name}/update.body"
                assert parts["b_edit"]["document"]["path"] == "edit/document.json"
                update = document.edit.exports[name].update
                assert_uploads(update, parts["b_edit"], f"edit/export/{name}", "")
            else:
                assert "b_edit" not in parts
        for role, entry in manifest["local"].items():
            assert entry["digest"] == _entries_digest(document.root / entry["path"]), (document.id, role)
        # The HQ import file, which no check reads and the HQ package's import-page tests do.
        packages = {
            "import-file": {"path": "import-file.zip", "digest": _entries_digest(document.import_file)}
        }
        if document.edit is not None and document.edit.import_file is not None:
            packages["edit-import-file"] = {
                "path": "edit/import-file.zip", "digest": _entries_digest(document.edit.import_file)
            }
        assert manifest["importFile"] == packages, document.id
        if document.edit is not None:
            assert manifest["judge"]["batch"]["digest"] == _digest(document.root / "edit" / "batch.json")
    assert edited > 0, "some document's edit is published, so b_edit was compared"
    assert stopped > 0, "some document's republish is stopped, so its outcome-only part b was compared"
    assert authored > 0, "some document is made in HQ, so the roles that stand for its first publish were compared"
    assert media_documents, "some document's publish sends media, so its upload's roles were compared"


def _configurations(root, document_id):
    return root / document_id / "configurations.json"


def _app_file(captured):
    from proof.hq.operations import upload_field

    return json.loads(upload_field(captured.upload(), "app_file"))


def test_a_first_publish_is_read_in_the_layout_its_create_marks(copied):
    from proof.hq import operations

    root, document_id = copied
    # A corpus document: the shell, then the content that fills it, which names the workbook and the media.
    for name, export in corpus.load(root).document(document_id).exports.items():
        assert export.two_imports, name
        assert export.content is not export.create
        assert _app_file(export.create)["modules"] == []
        assert export.create.lookups is None and export.create.media is None
        assert _app_file(export.content)["modules"], name
        assert "app_id" not in operations.upload_field_names(export.create.upload())
        assert export.content.meta["placeholderAppId"] == operations.PLACEHOLDER_APP_ID
        assert set(export.content.assumed_source) == ASSUMED_SOURCE_FIELDS
        # The shell holds no profile and no add-ons: the content's overlays write both.
        assert export.content.assumed_source["profile"] == {}
        assert export.content.assumed_source["add_ons"] == {}
        assert set(export.republish.assumed_source) == ASSUMED_SOURCE_FIELDS
    # A control retained before the two imports: one create, which is its own content, and the profile its
    # updates were built over.
    control = next(document for document in corpus.load_controls() if document.id == "navigation-base")
    for name, export in control.exports.items():
        assert not export.two_imports, name
        assert export.content is export.create
        assert _app_file(export.content)["modules"], name
        assert export.republish.assumed_source == {"profile": export.republish.meta["assumedSourceProfile"]}
    # A marker the checks do not know is refused by name, and so is a marked directory without its content.
    directory = root / document_id / "export" / "minimum"
    sidecar = json.loads((directory / "create.json").read_text())
    (directory / "create.json").write_text(json.dumps({**sidecar, "layout": 3}))
    with pytest.raises(corpus.CorpusLayoutError, match='"layout": 3'):
        _ = corpus.load(root).document(document_id).exports
    (directory / "create.json").write_text(json.dumps(sidecar))
    (directory / "content.json").unlink()
    with pytest.raises(corpus.CorpusLayoutError, match="content.json"):
        _ = corpus.load(root).document(document_id).exports


def test_an_index_naming_a_missing_document_is_refused(copied):
    root, document_id = copied
    (root / "index.json").write_text(json.dumps({"documents": [{"id": document_id}, {"id": "missing.document"}]}))
    with pytest.raises(corpus.CorpusLayoutError, match="missing.document"):
        corpus.load(root)


def test_a_misspelled_configuration_key_is_refused(copied):
    root, document_id = copied
    path = _configurations(root, document_id)
    value = json.loads(path.read_text())
    value["minimum"]["namedPrivilege"] = value["minimum"].pop("namedPrivileges")
    path.write_text(json.dumps(value))
    with pytest.raises(corpus.CorpusLayoutError, match="namedPrivilege"):
        _ = corpus.load(root).document(document_id).exports


def test_an_export_under_an_undefined_configuration_is_refused(copied):
    root, document_id = copied
    export = next((root / document_id / "export").iterdir())
    export.rename(export.with_name("nobody-defined-this"))
    with pytest.raises(corpus.CorpusLayoutError, match="nobody-defined-this"):
        _ = corpus.load(root).document(document_id).exports


def test_an_export_without_its_create_is_refused(copied):
    root, document_id = copied
    export = next((root / document_id / "export").iterdir())
    (export / "create.json").unlink()
    with pytest.raises(corpus.CorpusLayoutError, match="create"):
        _ = corpus.load(root).document(document_id).exports


def test_an_export_under_a_configuration_nova_refuses_is_refused(copied):
    """Decision 19: a configuration lacking a flag Nova's publish requires is never checked."""
    root, document_id = copied
    verdict_path = root / document_id / "verdict.json"
    verdict = json.loads(verdict_path.read_text())
    verdict.setdefault("minimumConfiguration", {}).setdefault("flags", []).append("NOT_IN_ANY_CONFIGURATION")
    verdict_path.write_text(json.dumps(verdict))
    with pytest.raises(corpus.CorpusLayoutError, match="decision 19"):
        _ = corpus.load(root).document(document_id).exports


def test_an_export_without_novas_verdict_is_refused(copied):
    """Decision 19 needs Nova's verdict beside every export, so an export without one is not checked."""
    root, document_id = copied
    verdict_path = root / document_id / "verdict.json"
    verdict = json.loads(verdict_path.read_text())
    del verdict["minimumConfiguration"]["caseSearchEnabled"]
    verdict_path.write_text(json.dumps(verdict))
    with pytest.raises(corpus.CorpusLayoutError, match="minimumConfiguration"):
        _ = corpus.load(root).document(document_id).exports
    verdict_path.unlink()
    with pytest.raises(corpus.CorpusLayoutError, match="verdict.json"):
        _ = corpus.load(root).document(document_id).exports


def test_the_wire_layout_is_read_from_the_document_and_refused_without_it(copied):
    root, document_id = copied
    document = corpus.load(root).document(document_id)
    assert document.wire_modules and all(module["uuid"] for module in document.wire_modules)
    assert document.wire_languages and all(language["code"] for language in document.wire_languages)
    path = root / document_id / "document.json"
    value = json.loads(path.read_text())
    del value["wire"]
    path.write_text(json.dumps(value))
    with pytest.raises(corpus.CorpusLayoutError, match="wire.modules"):
        _ = corpus.load(root).document(document_id).wire_modules
    with pytest.raises(corpus.CorpusLayoutError, match="wire.languages"):
        _ = corpus.load(root).document(document_id).wire_languages


def _write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def test_a_documents_platforms_are_its_declaration_and_a_control_without_one_reads_as_both(tmp_path):
    """A document's platforms are its ``appSettings.runsOnlyOn``, both where it names none; a control's are what its
    ``derived.json`` retains, both where it retains none, as it was published. The plausible failures: a control read
    as narrower than it was published, and a typo read as both."""

    def document(name, settings):
        _write_json(tmp_path / name / "document.json", {"doc": {"appSettings": settings}})
        return corpus.Document(id=name, source="test", root=tmp_path / name)

    assert document("both", {"showSavedForms": False}).platforms() == corpus.BOTH
    assert document("android", {"runsOnlyOn": "android"}).platforms() == {corpus.ANDROID}
    with pytest.raises(corpus.CorpusLayoutError, match="declares the app's platforms as 'tablet'"):
        document("tablet", {"runsOnlyOn": "tablet"}).platforms()

    def control(name, platforms=None):
        held = dict.fromkeys(corpus.DERIVED_KEYS)
        if platforms is not None:
            held["platforms"] = platforms
        _write_json(tmp_path / name / corpus.DERIVED, {"D": held})
        return corpus.Document(id=name, source="control", root=tmp_path / name, kind="control")

    assert control("web-apps-control", ["web-apps"]).platforms() == {corpus.WEB_APPS}
    assert control("older-control").platforms() == corpus.BOTH
    for refused in ([], ["tablet"], "android"):
        with pytest.raises(corpus.CorpusLayoutError, match="a control retains a non-empty list"):
            control("refused-control", refused).platforms()


def _verdict(tmp_path, **minimum):
    path = tmp_path / "verdict.json"
    _write_json(path, {"minimumConfiguration": {"flags": [], "caseSearchEnabled": False, **minimum}})
    return path


def _sync_on():
    return corpus.Configuration(
        name="minimum",
        flags=(),
        named_privileges=(),
        commcare_version=DEFAULT_COMMCARE_VERSION,
        commtrack=False,
        sync_cases_on_form_entry=True,
        case_search_enabled=False,
    )


def test_a_configuration_with_sync_on_lacks_what_a_verdict_requiring_it_off_names(tmp_path):
    """A verdict requiring sync cases on form entry off names it as lacking under a configuration with it on; a
    verdict saying nothing of it requires nothing, and one holding anything but false is refused by name."""
    assert corpus.lacking(_sync_on(), _verdict(tmp_path, syncCasesOnFormEntry=False)) == [
        "sync cases on form entry off"
    ]
    assert corpus.lacking(_sync_on(), _verdict(tmp_path)) == []
    with pytest.raises(corpus.CorpusLayoutError, match="holds syncCasesOnFormEntry True"):
        corpus.lacking(_sync_on(), _verdict(tmp_path, syncCasesOnFormEntry=True))


def test_web_apps_is_granted_where_the_app_nova_sends_declares_it_or_says_nothing():
    """An app Nova sends needs Web Apps where its body carries ``cloudcare_enabled`` true or says nothing (every
    publish before step 4), and not where it carries false (an app declaring Android only)."""

    def needs(source):
        return configurations._needs_cloudcare(configurations.AppContent(app=None, source=source, lookup_push=False))

    assert needs({"cloudcare_enabled": True}) and needs({})
    assert not needs({"cloudcare_enabled": False})


def test_the_corpus_holds_each_declaration_and_a_narrowing_edit():
    """Some document declares each of both, Web Apps only and Android only; some document's D′ declares fewer platforms
    than its D; and no D or D′ declares an empty set. The plausible failure: a fixture change that leaves a reader's
    policy branch with no document to read."""
    documents = cases.load_corpus().emitted
    declared = {document.platforms() for document in documents}
    assert {corpus.BOTH, frozenset({corpus.WEB_APPS}), frozenset({corpus.ANDROID})} <= declared
    edited = [document for document in documents if document.edit is not None]
    assert any(document.platforms(edit=True) < document.platforms() for document in edited)
    assert all(document.platforms() for document in documents)
    assert all(document.platforms(edit=True) for document in edited)


def _witnesses():
    """The ids of the migration witnesses the corpus emitted."""
    return {document.id for document in cases.load_corpus().emitted if document.migration_witness}


def test_every_migration_witness_has_its_retained_a():
    """Contract: every directory under ``proof/migrations/`` is an emitted witness's, every witness has one, and each
    holds exactly the retained A its witness names. Catches a witness republished over no retained A, which would
    compare today's export with itself, and a retained A left behind by a witness the corpus no longer holds."""
    problems = controls.migration_a_problems(controls.MIGRATIONS_DIR, _witnesses())
    assert problems == [], "\n".join(problems)


def test_every_identity_move_names_a_witness_of_the_corpus():
    moves = registers.load_identity_moves(witnesses=_witnesses())
    assert all(move.documents <= _witnesses() for move in moves)


def test_physical_media_sidecars_retain_each_body_counter_and_manifest_input_in_order(tmp_path):
    from proof.observe.unit import _request

    directory = tmp_path / "export"
    directory.mkdir()
    for name in ("content", "batch-two", "batch-one"):
        (directory / f"{name}.body").write_bytes(name.encode())
        (directory / f"{name}.json").write_text(json.dumps({"contentType": "multipart/form-data"}))
    sidecar = directory / "content.json"
    meta = {"contentType": "multipart/form-data", "mediaBatches": [
        {"body": "batch-two.body", "saveCounter": {"before": 2, "after": 3}},
        {"body": "batch-one.body", "saveCounter": {"before": 3, "after": 4}},
    ]}
    sidecar.write_text(json.dumps(meta))
    assert [(body.upload().body, counter) for body, counter in corpus._captured(directory, "content").media_uploads()] == [
        (b"batch-two", (2, 3)), (b"batch-one", (3, 4))
    ]
    assert _request(tmp_path, "export", "content") == {
        "request.body": "export/content.body", "request.json": "export/content.json",
        "media.body": "export/batch-two.body", "media.json": "export/batch-two.json",
        "media-2.body": "export/batch-one.body", "media-2.json": "export/batch-one.json",
    }
    del meta["mediaBatches"][1]["saveCounter"]
    sidecar.write_text(json.dumps(meta))
    with pytest.raises(corpus.CorpusLayoutError, match="save counter"):
        corpus._captured(directory, "content")


def test_a_sidecars_save_counter_is_read_as_its_peer_counted_and_refused_in_any_other_shape(tmp_path):
    """Contract (``Captured.save_counter``, ``media_save_counter``): a sidecar names its capture peer's save counter
    around the write as ``{"before": <counter> or null, "after": <counter>}`` (``proof/corpus/publish.ts::
    SaveCounterMove``), read as ``(before, after)``, and a sidecar written before the counter was recorded names
    none. Failures it catches: a malformed record read as a counter (so ``proof.observe.publish`` holds HQ to a
    number the peer never answered) and an old capture refused for lacking one."""
    body = tmp_path / "content.body"
    body.write_text("content")

    def captured(**meta):
        return corpus.Captured(body, {"contentType": "multipart/form-data", "layout": 2, **meta})

    assert captured(saveCounter={"before": 1, "after": 2}).save_counter == (1, 2)
    assert captured(saveCounter={"before": None, "after": 1}).save_counter == (None, 1)
    assert captured(mediaSaveCounter={"before": 2, "after": 3}).media_save_counter == (2, 3)
    assert captured().save_counter is None and captured().media_save_counter is None
    for refused in (
        {"before": 1},
        {"before": 0, "after": 1},
        {"before": 1, "after": True},
        {"before": 1, "after": 2, "acknowledged": 2},
        [1, 2],
    ):
        with pytest.raises(corpus.CorpusLayoutError, match="saveCounter"):
            _ = captured(saveCounter=refused).save_counter


def _emitted_witness(root, source="targeted-migration:5, a migration"):
    """A corpus document of one configuration whose first publish is two imports, the content naming its workbook,
    as the emission writes it; a witness where ``source`` is targeted-migration's."""
    directory = root / "corpus" / "targeted-migration-one"
    single = {"flags": [], "namedPrivileges": [], "commcareVersion": "2.57.0", "commtrack": False}
    single |= {"syncCasesOnFormEntry": True, "caseSearchEnabled": False}
    files = {
        "configurations.json": json.dumps({"minimum": single, "maximum": single, "singleFlag": {}}),
        "verdict.json": "{}",
        "local.ccz": "",
    }
    for configuration in ("minimum", "maximum"):
        export = f"export/{configuration}"
        files |= {
            f"{export}/create.json": json.dumps({"contentType": "multipart/form-data", "layout": 2}),
            f"{export}/create.body": "shell",
            f"{export}/create.ownership.json": "[]",
            f"{export}/content.json": json.dumps({"contentType": "multipart/form-data", "lookups": "lookups.body"}),
            f"{export}/content.body": "content",
            f"{export}/content.ownership.json": "[]",
            f"{export}/lookups.json": json.dumps({"contentType": "multipart/form-data"}),
            f"{export}/lookups.body": "workbook",
            f"{export}/republish.json": json.dumps({"contentType": "multipart/form-data"}),
            f"{export}/republish.body": "republish",
            f"{export}/outcome.json": "{}",
        }
    for path, text in files.items():
        (directory / path).parent.mkdir(parents=True, exist_ok=True)
        (directory / path).write_text(text)
    return corpus.Document(id=directory.name, source=source, root=directory)


def test_a_retained_a_with_a_stray_file_a_missing_content_or_no_directory_fails_by_name(tmp_path):
    """The retained A holds exactly the first publish's imports a witness's configurations name; a stray file, a
    missing content and a witness with no directory each fail naming the path, and a document that is no witness is
    refused retention."""
    witness = _emitted_witness(tmp_path)
    migrations = tmp_path / "migrations"
    retained = controls.retain_migration_a(witness, migrations)
    kept = sorted(path.relative_to(retained).as_posix() for path in retained.rglob("*") if path.is_file())
    each = ["content.body", "content.json", "content.ownership.json", "create.body", "create.json"]
    each += ["create.ownership.json", "lookups.body", "lookups.json"]
    exported = [f"export/{name}/{file}" for name in ("maximum", "minimum") for file in each]
    assert kept == ["configurations.json", *exported]
    assert controls.migration_a_problems(migrations, {witness.id}) == []
    # A witness the corpus emitted whose A is not retained.
    problems = controls.migration_a_problems(migrations, {witness.id, "targeted-migration-two"})
    assert problems == [
        f"targeted-migration-two is a migration witness, and {migrations / 'targeted-migration-two'} does not exist,"
        " so its A is not retained. Retain it from an emitted corpus (python3 -m proof.checks.controls <corpus>"
        " targeted-migration-two --migration-a)."
    ]
    # A retained A whose witness the corpus no longer emits.
    assert controls.migration_a_problems(migrations, set()) == [
        f"{retained} is the retained A of no migration witness the corpus emitted. Remove it, or emit the witness it"
        " was retained from."
    ]
    # A stray file beside the set.
    (retained / "document.json").write_text("{}")
    assert controls.migration_a_problems(migrations, {witness.id}) == [
        f"{retained / 'document.json'} is beyond what a witness's A retains (configurations.json and each"
        " configuration's create and content, their ownership, and the workbook and media a sidecar names). Remove it."
    ]
    (retained / "document.json").unlink()
    # A configuration without its content.
    (retained / "export" / "maximum" / "content.json").unlink()
    problems = controls.migration_a_problems(migrations, {witness.id})
    assert problems[0] == (
        f"{retained / 'export' / 'maximum'} holds no content, the first publish's imports under maximum that"
        " configurations.json names."
    )
    # Only a witness's A is retained so.
    other = _emitted_witness(tmp_path / "other", source="targeted:5, a migration")
    with pytest.raises(controls.ControlsError, match="is no migration witness of .*Retain a fixed entry's pre-fix"):
        controls.retain_migration_a(other, migrations)


VELLUM = "http://commcarehq.org/xforms/vellum"
# The count placement's wrapper holds its query's ids in a node of this name, then the repeat's id
# (lib/commcare/xform/queryRepeatNames.ts::queryRepeatBaseNames).
COUNT_PLACEMENT_IDS = "nova_query_ids_"


def _sent_app(document):
    """The app the content of the document's first publish carries, or None where it sends none."""
    from proof.hq.operations import upload_field

    export = next(iter(document.exports.values()), None)
    if export is None or export.content is None:
        return None
    return json.loads(upload_field(export.content.upload(), "app_file"))


def _sent_forms(app):
    """Each XForm the app carries (``_attachments``), parsed."""
    for name, source in sorted((app.get("_attachments") or {}).items()):
        if isinstance(source, dict):  # a Couch attachment stub carries its data inline
            source = source.get("data")
        if name.endswith(".xml") and isinstance(source, str) and source:
            yield etree.fromstring(source.encode("utf-8"), etree.XMLParser(resolve_entities=False, no_network=True))


def _query_repeat_placements(app):
    """The query-repeat placements the app's forms' data holds: model iteration where a node is HQ's form builder's
    Repeat with its ``ids`` (``vellum:role="Repeat"``), the count placement where a wrapper holds its ids node."""
    found = set()
    for form in _sent_forms(app):
        data = next(iter(form.iterfind("{*}head/{*}model/{*}instance/*")), None)
        for node in () if data is None else data.iter():
            if not isinstance(node.tag, str):
                continue
            if node.get(f"{{{VELLUM}}}role") == "Repeat" and node.get("ids") is not None:
                found.add("query repeat in model iteration")
            if etree.QName(node).localname.startswith(COUNT_PLACEMENT_IDS):
                found.add("query repeat in the count placement")
    return found


def _advanced_actions(app):
    """The advanced actions the app's modules hold: a load (``load_update_cases``) and an open action
    (``open_cases``) of a form of an ``AdvancedModule`` (HQ's ``AdvancedFormActions``)."""
    found = set()
    for module in app.get("modules") or ():
        if module.get("doc_type") != "AdvancedModule":
            continue
        for form in module.get("forms") or ():
            actions = form.get("actions") or {}
            if actions.get("load_update_cases"):
                found.add("an advanced module's load")
            if actions.get("open_cases"):
                found.add("an advanced module's open action")
    return found


def _search_workflows(app):
    """The search workflows the app's searching modules hold, as HQ reads them: a module searches where its
    ``search_config`` holds a property or a default property (``util.py::module_offers_search``), its forms read the
    search where ``inline_search`` and ``auto_launch`` are both on (``module_uses_inline_search``), and its workflow
    is the Case List page's selector over ``auto_launch`` and ``default_search``
    (``case_search_properties.html``: Search First, Skip to Default Case Search Results, and the legacy list
    first). List first counts only in an app whose ``cloudcare_enabled`` is false, which Nova writes for an app
    that declares Android only."""
    found = set()
    for module in app.get("modules") or ():
        search = module.get("search_config") or {}
        if not (search.get("properties") or search.get("default_properties")):
            continue
        if not search.get("auto_launch"):
            if app.get("cloudcare_enabled") is False:
                found.add("list first where Android alone is declared")
            continue
        found.add("skip to results" if search.get("default_search") else "search first")
        if search.get("inline_search"):
            found.add("forms reading the search")
    return found


def _form_links(app):
    """The after-submit shapes the app's forms hold, as HQ reads them: a self-link, a link whose ``form_id`` is its
    own form's ``unique_id`` (a form that starts itself again), and an otherwise, a built-in
    ``post_form_workflow_fallback`` beside the links of a form whose ``post_form_workflow`` is ``form``
    (``suite_xml/post_process/workflow.py::EndOfFormNavigationWorkflow._get_fallback_frame``)."""
    found = set()
    for module in app.get("modules") or ():
        for form in module.get("forms") or ():
            if form.get("post_form_workflow") != "form":
                continue
            links = form.get("form_links") or ()
            if any(link.get("form_id") == form.get("unique_id") for link in links):
                found.add("a self-link")
            if links and form.get("post_form_workflow_fallback"):
                found.add("an otherwise")
    return found


# Each shape some emitted document must hold, and what reads it of a document's sent XForms or app. Each later
# shape a step adds a reader for joins this table.
CORPUS_SHAPES = {
    "query repeat in model iteration": _query_repeat_placements,
    "query repeat in the count placement": _query_repeat_placements,
    "an advanced module's load": _advanced_actions,
    "an advanced module's open action": _advanced_actions,
    "search first": _search_workflows,
    "skip to results": _search_workflows,
    "list first where Android alone is declared": _search_workflows,
    "forms reading the search": _search_workflows,
    "a self-link": _form_links,
    "an otherwise": _form_links,
}


def test_the_corpus_holds_each_search_workflow_and_each_placement():
    """Contract: some emitted document holds each shape of ``CORPUS_SHAPES``, so no reader or check is left with
    nothing of a shape to read. Catches a fixture change that takes the last document of a shape out of the corpus,
    which every check would then pass by reading nothing."""
    wanted = set(CORPUS_SHAPES)
    found = set()
    readers = set(CORPUS_SHAPES.values())
    for document in cases.load_corpus().emitted:
        app = _sent_app(document)
        if app is None:
            continue
        for read in readers:
            found |= read(app) & wanted
        if found == wanted:
            break
    missing = sorted(wanted - found)
    assert not missing, (
        f"No document the corpus emitted holds {', '.join(missing)}, so nothing in the lane reads that shape. Give"
        " a targeted document the shape (proof/targeted/), or keep it in the document that last held it."
    )


def test_every_republish_over_a_persons_saves_was_sent_as_its_document_states():
    """Contract: each document whose ``hq-side.json`` states that Nova's republish over a person's saves goes through
    (``proceeds``), goes through after recording a review that found nothing (``records``) or brings the saves in
    (``brings-in``) holds a republish whose sidecar says the same (``Document.republished_as_stated``), and the
    corpus holds each of the three, and a ``brings-in`` document whose review lists a change of the next publish
    (``Document.next_publish``, which the checks of the next publish accept, ``proof.checks.changes``). Catches a
    ``proceeds`` document whose publish stopped and was answered by a review, a ``records`` document sent with no
    review or with another reason, a ``brings-in`` document sent after another bring-in or none, or after a review
    that listed other changes of the next publish than it states, which the per-document checks would read as an
    ordinary republish, and a corpus where no document holds the judge of those changes to a change it shows."""
    held, listed = set(), set()
    for document in cases.load_corpus().emitted:
        statement = (document.hq_side or {}).get("republish")
        if statement in ("proceeds", "records", "brings-in"):
            document.republished_as_stated()
            held.add(statement)
            listed.update(document.next_publish)
    assert held == {"proceeds", "records", "brings-in"}, (
        f"The corpus states a republish that {sorted(held)} over a person's saves, and not one of each of proceeds,"
        " records and brings-in. Keep a targeted document of each (proof/targeted/documents/hqSideState.ts,"
        " hqChanges.ts)."
    )
    assert "media-files-renamed" in listed, (
        "No document that brings its saves in states that Nova's review lists media-files-renamed for the next"
        " publish, so the rows proof/first-publish-changes.json holds for it hold nothing. Keep"
        " targeted-hq-changes-media (proof/targeted/documents/hqChanges.ts) stating it."
    )


# The documents the corpus's fixed floor emits: its producers', workforce, expander and targeted documents that
# Nova admits, and one a base CommCare HQ made (``proof/hq-apps/``). Every pull request that adds or removes a
# document writes the count its sources then give.
# The HQ service-visit app exercises the edited form, its case and a later HQ change; the base of HQ's generated
# sort wording (hq-calculated-sort-wording) is the first reading of the app HQ made for that wording.
FIXED_DOCUMENTS = 563


def test_the_corpus_emits_every_document_its_sources_name():
    """Contract: the corpus emits its fixed floor whole, beside the fuzz sample it was asked for, so the count is
    the floor plus the sample's size. Catches a source that silently stops
    emitting a document, which every other test would pass by reading less."""
    corpus = cases.load_corpus()
    emitted = len(corpus.emitted)
    assert emitted - int(corpus.sample) == FIXED_DOCUMENTS, (
        f"The corpus emitted {emitted} documents beside a fuzz sample of {corpus.sample}, so its fixed floor holds"
        f" {emitted - int(corpus.sample)}, not the {FIXED_DOCUMENTS} its sources name. Find the document a source"
        " stopped emitting, or write the count a change of the sources gives."
    )


# A document made in CommCare HQ -----------------------------------------------------------------------------------


def _as_hq_authored(root, document_id):
    """The copied corpus document laid out as a document made in CommCare HQ (``hq-authored:<base>``): A is the app its
    first publish filled (``authored/app.json``), with no media, a case seed and its first-publish ids; its export
    holds the republish over A and no first publish, under one configuration."""
    directory = root / document_id
    minimum = directory / "export" / "minimum"
    create = configurations._two_imports(minimum)
    app, _ = configurations._captured_app(minimum, "content" if create else "create")
    for step in ("create", "content"):
        for suffix in (".json", ".body"):
            (minimum / f"{step}{suffix}").unlink(missing_ok=True)
    for child in (directory / "export").iterdir():
        if child.name != "minimum":
            shutil.rmtree(child)
    held = json.loads((directory / "configurations.json").read_text())
    (directory / "configurations.json").write_text(
        json.dumps({"minimum": held["minimum"], "maximum": held["minimum"], "singleFlag": {}})
    )
    _write_json(directory / "authored" / "app.json", app)
    _write_json(directory / "authored" / "media.json", [])
    _write_json(directory / "authored" / "seed.json", {"catalog": [], "values": {}, "userData": [], "worker": {}})
    _write_json(
        directory / corpus.FIRST_PUBLISH,
        {"changes": [{"id": "forms-and-settings-rewritten", "places": [""]}]},
    )
    (root / "index.json").write_text(
        json.dumps({"seed": 1, "sample": 0, "documents": [{"id": document_id, "source": "hq-authored:planted"}]})
    )
    return app


def test_an_hq_authored_document_is_read_with_no_first_publish(copied):
    """A document made in HQ has no first publish: each export holds the republish over A and nothing in place of
    ``create`` and ``content``, and ``authored`` gives the app HQ made, its media and its seed. The plausible failure:
    every such document refused for its missing ``create.json``, or read with a first publish it never had."""
    root, document_id = copied
    app = _as_hq_authored(root, document_id)
    document = corpus.load(root).document(document_id)
    assert document.hq_authored and not document.migration_witness
    (name, export), *rest = document.exports.items()
    assert (name, rest) == ("minimum", [])
    assert export.create is None and export.content is None and not export.two_imports
    assert export.republish is not None or export.republish_stopped is not None
    assert document.authored.app_json() == app
    assert document.authored.media_rows() == [] and document.authored.tables is None
    assert document.case_seed["catalog"] == []
    assert document.first_publish == ("forms-and-settings-rewritten",)
    assert document.first_publish_places == (("forms-and-settings-rewritten", ("",)),)
    # The ids alone, or a change with no list of places, are refused by name: a change is judged at its places.
    for refused in (
        {"ids": ["forms-and-settings-rewritten"]},
        {"changes": [{"id": "forms-and-settings-rewritten"}]},
        {"changes": [{"id": "hidden-values-added", "places": []}, {"id": "hidden-values-added", "places": []}]},
    ):
        _write_json(document.root / corpus.FIRST_PUBLISH, refused)
        with pytest.raises(corpus.CorpusLayoutError, match="first-publish.json"):
            _ = corpus.load(root).document(document_id).first_publish_places
    _write_json(
        document.root / corpus.FIRST_PUBLISH,
        {"changes": [{"id": "forms-and-settings-rewritten", "places": [""]}]},
    )
    # A base that maps no media holds no media.json (proof/matrix/retain.py writes it only for one that does).
    (document.root / "authored" / "media.json").unlink()
    unmapped = corpus.load(root).document(document_id).authored
    assert unmapped.media is None and unmapped.media_rows() == []
    (document.root / "authored" / "app.json").unlink()
    with pytest.raises(corpus.CorpusLayoutError, match="authored/app.json"):
        _ = corpus.load(root).document(document_id).authored
    # Any other document has none of these.
    other = corpus.Document(id="nova", source="producer:x", root=root / "nova")
    assert other.authored is None and other.case_seed is None and other.first_publish == ()


def test_an_hq_authored_document_s_part_a_is_keyed_by_the_app_hq_made(copied):
    """Part ``a`` of a document made in HQ reads the app HQ made, its case seed and, where the base maps media, its
    media rows, in place of a first publish's requests, and its privileges read that app (``unit.input_files``), so
    a change to ``authored/app.json`` keys A anew. The plausible failure: a part key that does not name
    ``authored/app.json``, so a base authored again is judged over the A observed before it."""
    from proof.observe import unit

    root, document_id = copied
    _as_hq_authored(root, document_id)
    document = corpus.load(root).document(document_id)
    (name, parts), *rest = unit.input_files(document)["configurations"].items()
    assert (name, rest) == ("minimum", [])
    a = parts["a"]
    assert a["authored.app"] == a["privileges.authored.app"] == "authored/app.json"
    assert a["seed"] == "authored/seed.json" and a["authored.media"] == "authored/media.json"
    assert not [
        role for role in a if role.startswith(("create.", "content.", "privileges.create.", "privileges.content."))
    ]
    before = unit.computed_inputs(document)["configurations"]["minimum"]["a"]
    path = document.root / "authored" / "app.json"
    app = json.loads(path.read_text(encoding="utf-8"))
    _write_json(path, {**app, "name": f"{app.get('name')} again"})
    after = unit.computed_inputs(corpus.load(root).document(document_id))["configurations"]["minimum"]["a"]
    assert sorted(role for role in before if before[role] != after[role]) == ["authored.app", "privileges.authored.app"]
    # A base that maps no media holds no media.json, and part a names none.
    (document.root / "authored" / "media.json").unlink()
    unmapped = unit.input_files(corpus.load(root).document(document_id))["configurations"]["minimum"]["a"]
    assert "authored.media" not in unmapped and unmapped["authored.app"] == "authored/app.json"


def test_an_hq_authored_document_s_privileges_are_a_s_and_its_republish_s(hq, copied):
    """The privileges of a document made in HQ are what the app HQ made needs and what Nova's republish over it needs,
    since B can need what A does not (a D that declares Web Apps over an A with the setting off needs ``CLOUDCARE``).
    The plausible failures: privileges derived from A alone, and a document refused for having no ``create.json``."""
    root, document_id = copied
    app = _as_hq_authored(root, document_id)
    directory = root / document_id
    sources, pushed = [app], False
    for relative, name in configurations.AUTHORED_PRIVILEGE_CAPTURES:
        if (directory / relative / f"{name}.json").exists():
            sent, lookups = configurations._captured_app(directory / relative, name)
            sources.append(sent)
            pushed = pushed or lookups
    assert len(sources) > 1, "the republish over A is among the apps the privileges are derived from"
    expected = configurations.required_privileges(sources, lookup_push=pushed)
    assert configurations.privileges_for(directory, "minimum") == expected
    lost = root / "lost"
    shutil.copytree(directory, lost)
    for suffix in (".json", ".body"):
        (lost / "export" / "minimum" / f"republish{suffix}").unlink()
    with pytest.raises(configurations.PrivilegeInputError, match="republish.json"):
        configurations.privileges_for(lost, "minimum")


def test_the_manifest_check_at_a_reads_the_app_hq_made(copied):
    """The manifest check reads A of a document made in HQ from the observation's ``authored`` upload, the app HQ
    made as its source read serves it, and refuses records that hold none. The plausible failure: a manifest check
    that judges B alone on such a document, so a base holding a refused value passes."""
    from types import SimpleNamespace

    from proof.checks import manifest_usage
    from proof.observe import manifest as observed_manifest

    root, document_id = copied
    _as_hq_authored(root, document_id)
    document = corpus.load(root).document(document_id)
    # The observation keeps the app HQ made under ``authored`` and sends no first publish in its place, and its key
    # names the file.
    keys = [key for key, _, _ in observed_manifest.uploads_of(document)]
    assert not [key for key in keys if key.endswith(("/create", "/content"))], keys
    assert observed_manifest.inputs(document, "local")["authored"]["path"] == "authored/app.json"
    records = SimpleNamespace(
        local={"hooks": {"manifest": {"uploads": {"minimum/republish": "r"}, "archives": {}}}}, blobs=None
    )
    with pytest.raises(manifest_usage.ObservationMissing, match="authored"):
        manifest_usage.export_uses(document, records, manifest_usage.load_manifest())
    served = manifest_usage.as_served({"_id": "x", "_rev": "1", "domain": "d", "version": 3, "name": "App"})
    assert served == {"name": "App"}


def test_an_hq_authored_document_runs_every_check_but_sensitivity():
    """``eligibility.eligible``: a document made in HQ runs every check but sensitivity, the checks of that source
    alone run on it and nowhere else, and a witness runs none of them. The plausible failure: a check silently left
    out of the hop, or parity, the stored-app comparison and the first-publish judge run on a Nova-born document."""
    from proof.checks import eligibility
    from proof.checks.differences import CHECKS

    made_in_hq = "hq-authored:hq-plain"
    assert {check for check in CHECKS if not eligibility.eligible(check, made_in_hq)} == {"sensitivity"}
    assert {check for check in CHECKS if not eligibility.eligible(check, "producer:a")} == {
        "parity",
        "source",
        "changes",
    }
    witness = {check for check in CHECKS if not eligibility.eligible(check, "targeted-migration:5, a migration")}
    assert witness == {"proof2", "proof3", "proof5", "sensitivity", "parity", "source", "changes"}
    assert eligibility.form_xml_unjudged(made_in_hq) and not eligibility.form_xml_unjudged("producer:a")
