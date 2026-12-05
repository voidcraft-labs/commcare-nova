"""A corpus document published into a check's HQ state, and served to Formplayer by HQ's own views.

``published`` publishes a document as Nova's publish leaves it in HQ (A:
Nova's create, with the lookup workbook and media Nova's push sends beside
it, applied through HQ's own import, ``proof.hq.operations``) and builds it,
as the spelling rules' tests do. ``served`` then serves that app as HQ
serves one to Web Apps (``proof.formplayer.hq.serve``: a worker HQ made, the
worker's cases saved through HQ's receiver, a build HQ released, and every
request Formplayer makes of HQ answered by the view HQ's URLconf names), so
what this package's tests read of Formplayer is what Formplayer makes of
HQ's own answers. A state a person's save leaves is made by HQ's own pages
and views (``saved_page``, ``saved_profile``), never written by hand; a form
source no Nova export holds, which a test writes by hand to show what a
reader does with it, is written as the spelling rules' tests write one
(``form_written``): ``with_the_media_slots`` writes the form Nova emitted
before defect 16 took media off a hint, a validation message and a group's or
repeat's label, and ``with_missing_media`` takes a published app's files away
as an app made in HQ can hold them: a multimedia map entry gone, or a file
deleted from the project space while its entry stays.

``build_id`` names an archive HQ does not hold (Nova's local export) by its
content, and ``core_sessions`` runs Core's sessions over a build, as proof 3
runs them, for a test that holds Formplayer beside Core.
"""

from __future__ import annotations

import hashlib
import io
import json
import tempfile
import zipfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from proof.observe.build import arrange, build_state

# Zip entries carry a date; one fixed date keeps an archive's bytes the same on every run.
ZIP_DATE = (2026, 1, 15, 10, 30, 0)


def zipped(directory: Path) -> bytes:
    """A directory's files as one archive, entries in name order, each dated alike."""
    held = io.BytesIO()
    with zipfile.ZipFile(held, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(p for p in Path(directory).rglob("*") if p.is_file()):
            info = zipfile.ZipInfo(path.relative_to(directory).as_posix(), ZIP_DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, path.read_bytes())
    return held.getvalue()


def build_id(app_id: str, archive: bytes) -> str:
    """The id Formplayer is given for an archive HQ does not hold: the app's id and the archive's digest.

    Formplayer keeps each app it installs by the id it was asked for
    (``FormplayerStorageFactory``, one database per project space, worker and
    app id) and never downloads that id again, as each of HQ's builds has an
    id of its own. So two archives of one app must be asked for under two
    ids, or the second session would run the first's install.
    """
    return f"{app_id}-{hashlib.sha256(archive).hexdigest()[:16]}"


@dataclass
class Published:
    """A corpus document published into a check's HQ state and built (A)."""

    document: object
    export: object
    unit: object
    app_id: str
    build: object

    def module_id(self, index: int) -> str:
        """The unique id HQ holds for the app's menu at ``index``, which names its pages."""
        from proof.hq import operations

        return operations.held_app(self.unit, self.app_id).modules[index].unique_id


@contextmanager
def published(document, core_runner, configuration="minimum", *, configure=None):
    """``document`` as Nova's first publish leaves it in HQ under ``configuration``, built."""
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.hq.seams import build_seams
    from proof.observe import publish

    if document.authored is not None:
        raise AssertionError(
            f"{document.id} is an app made in CommCare HQ, which Nova never published first: its A is the app HQ made"
            " (proof/observe/publish.py::create_authored), and published() makes Nova's first publish. The"
            " Formplayer tests read the documents proof/formplayer/conftest.py::DOCUMENTS names, each one Nova"
            " published."
        )
    export = document.exports[configuration]
    hq_configuration = export.configuration.hq()
    if configure is not None:
        hq_configuration = configure(hq_configuration)
    with hq_check(hq_configuration) as (unit, _):
        # One operation, its digest the document's: what HQ draws while it applies the publish (the app's id,
        # each media file's) is then this document's own and the same on every run.
        with unit.operation("formplayer:publish", document.id.encode()):
            # Nova's first publish: the shell and the content that fills it, after the workbook it pushes.
            app_id, refusal, lookups = publish.create(unit, export)
            assert refusal is None, refusal
            assert lookups is None or lookups["errors"] == [], lookups
            for request, _ in export.content.media_uploads():
                media = operations.apply_media_upload(unit, app_id, request.upload())
                assert media.status == 200, media.response
        with build_seams():
            outcome, _ = build_state(operations.held_app(unit, app_id), unit.record, "A")
        assert outcome.files is not None, (outcome.errors, outcome.raised)
        yield Published(document, export, unit, app_id, outcome)


class SaveRefused(AssertionError):
    """HQ's page or view did not save what a test asked a person's save of."""


def saved_page(published: Published, driver, page, target=None):
    """HQ's editor page saved without changing a value, as a person saves it (``proof.editors.pages``): HQ's page
    view renders it in ``driver``'s Chromium, the page's own JavaScript makes the save request, and HQ's save
    view applies it to the published app. Call it inside a fork of the unit, which puts the app back."""
    from proof.editors import pages

    unit = published.unit
    saved = pages.fresh_section_save(driver, unit, page, published.app_id, target, unit=unit)
    if saved.save is None or saved.save.status != 200:
        raise SaveRefused(
            f"HQ's {page.name} page did not save: it sent"
            f" {'nothing' if saved.save is None else f'a save HQ answered {saved.save.status}'}"
            f" (its alerts: {saved.alerts}, its dialog: {saved.unsent})."
        )
    return saved


def saved_profile(published: Published, properties: dict | None = None, *, custom_properties: dict | None = None):
    """The profile settings ``properties`` saved through HQ's own settings view
    (``views/settings.py::edit_commcare_profile``, the request HQ's App Settings page posts with a person's
    changed values), decorators and all. Call it inside a fork of the unit, which puts the app back."""
    from django.urls import resolve, reverse

    from proof.hq import requests as hq_requests

    unit = published.unit
    path = reverse("edit_commcare_profile", args=[unit.domain, published.app_id])
    settings = {"properties": properties or {}}
    if custom_properties is not None:
        settings["custom_properties"] = custom_properties
    body = json.dumps(settings).encode("utf-8")
    with unit.operation("formplayer:settings-save", body):
        request = hq_requests.raw_post(unit, path, body, "application/json")
        match = resolve(path)
        response = match.func(request, *match.args, **match.kwargs)
    if response.status_code != 200 or json.loads(response.content).get("status") != "ok":
        raise SaveRefused(
            f"HQ's edit_commcare_profile answered {response.status_code} {response.content[:400]!r} for {settings}."
        )


def form_written(holder, write):
    """A ``change`` for ``served`` (and for ``proof.webapps.hq.Project.released``) that writes form sources by hand:
    ``write`` maps each form's place (``"<module>.<form>"``) to its source's text to the text to store, written as
    ``proof.rules.conftest.Published._write`` writes a form, through HQ's app and its save. The stored document the
    release is made from is then read again, so the release is of the written forms. ``holder`` holds the app
    (its ``unit`` and ``app_id``: a ``Published`` or a ``Project``)."""

    def change(stored):
        from proof.hq import operations

        app = operations.held_app(holder.unit, holder.app_id)
        for position, rewrite in sorted(write.items()):
            m, f = (int(part) for part in position.split("."))
            form = app.modules[m].forms[f]
            form.source = rewrite(form.source)
        app.save()
        stored.clear()
        stored.update(operations.held_app(holder.unit, holder.app_id).to_json())

    return change


def with_a_starting_value(path, value):
    """A form rewrite for ``form_written`` that gives the node at ``path`` the starting value ``value`` (XPath text)
    as CommCare HQ's form builder writes a Default Value: a ``setvalue`` on ``xforms-ready`` at the end of the
    form's model. The lane writes by hand, past Nova's gate, a value Nova refuses."""

    def write(source):
        from lxml import etree

        tree = etree.fromstring(source.encode() if isinstance(source, str) else source)
        model, = tree.xpath("//*[local-name()='model']")
        setvalue = etree.SubElement(model, "{http://www.w3.org/2002/xforms}setvalue")
        setvalue.set("event", "xforms-ready")
        setvalue.set("ref", path)
        setvalue.set("value", value)
        return etree.tostring(tree, encoding="unicode")

    return write


def with_initial_instance_text(path, value):
    """A form rewrite that writes text directly in a node of the primary instance."""
    def write(source):
        from lxml import etree

        tree = etree.fromstring(source.encode() if isinstance(source, str) else source)
        node, = tree.xpath("//*[local-name()='model']/*[local-name()='instance' and not(@id)]")
        for step in path.strip("/").split("/"):
            node, = node.xpath("./*[local-name()=$name]", name=step)
        node.text = value
        return etree.tostring(tree, encoding="unicode")

    return write


# The forms Nova emitted before defect 16, by document id (``<id>.form.xml``).
MEDIA_SLOTS = Path(__file__).parent / "media_slots"


def with_the_media_slots(holder):
    """A ``change`` (``form_written``) that writes, over the published app's one form, the form as Nova emitted it
    before defect 16 took the media slots no runtime shows out of the model, kept as
    ``media_slots/<document id>.form.xml``. Each kept form differs from the form Nova emits now by the image values
    of a hint, a validation message and, on ``targeted-media-slots``, a group's label, so the question's own label
    media stays Nova's export. ``holder`` is a ``Published`` or a ``proof.webapps.hq.Project``."""
    kept = (MEDIA_SLOTS / f"{holder.document.id}.form.xml").read_text(encoding="utf-8")
    return form_written(holder, {"0.0": lambda _source: kept})


# The files ``targeted-missing-media`` names, by the name their path ends in (each path is
# ``jr://file/commcare/<the file's SHA-256><extension>``): the three whose map entries ``with_missing_media`` takes
# out (the question's image, the menu's, list's and Register action's picture, and the one sound), and the one whose
# entry stays while its file is deleted (the question ``photo``'s image).
MISSING_MEDIA_UNMAPPED = (
    "50a8af47cc2e68f022bfb93e26be925081df6d21b3d4c276cdabdbd8d31de83d.png",
    "30ab512e6539a83342a9415c6e7ddc7358a0ffd2aefe5369c86b9efb591e3984.png",
    "4aebda3a657a0d8f532d11ceacb1679081d7bdf7d7d301a53f1096af3580be91.wav",
)
MISSING_MEDIA_DELETED = "c5f74c6dda51d3941b4d17d05991f900debbf387ff748eda65d2f03dda227b2e.png"
UNMAPPED_GENERATED_ICON = f"jr://file/commcare/image/data/{MISSING_MEDIA_UNMAPPED[0]}"


def with_missing_media(holder, *, delete_file=True):
    """A ``change`` (for ``served`` and ``proof.webapps.hq.Project.released``) that takes the files of
    ``targeted-missing-media`` away from the published app, as an app made in CommCare HQ can hold them: each
    path of ``MISSING_MEDIA_UNMAPPED`` loses its entry in the app's multimedia map, and, with ``delete_file``, the
    media document of ``MISSING_MEDIA_DELETED``'s entry is deleted from the project space by HQ's own model while
    the entry stays. The app is saved through HQ's app, and the stored document the release is made from is read
    again. ``holder`` holds the app (its ``unit`` and ``app_id``)."""

    def change(stored):
        from corehq.apps.hqmedia.models import CommCareMultimedia

        from proof.hq import operations

        app = operations.held_app(holder.unit, holder.app_id)
        paths = {path.rsplit("/", 1)[-1]: path for path in app.multimedia_map}
        named = (*MISSING_MEDIA_UNMAPPED, MISSING_MEDIA_DELETED)
        absent = [name for name in named if name not in paths]
        if absent:
            raise AssertionError(
                f"The published app's multimedia map holds no path ending in {absent}, which targeted-missing-media"
                f" names: it holds {sorted(paths)}. The document's files changed; write their names here again."
            )
        for name in MISSING_MEDIA_UNMAPPED:
            del app.multimedia_map[paths[name]]
        if delete_file:
            kept = app.multimedia_map[paths[MISSING_MEDIA_DELETED]]
            CommCareMultimedia.get_doc_class(kept.media_type).get(kept.multimedia_id).delete()
        app.save()
        stored.clear()
        stored.update(operations.held_app(holder.unit, holder.app_id).to_json())

    return change


def override_navigation_badges(stored):
    """HQ reads the generated badge wording beside each control's own text."""
    menu = stored["modules"][0]
    assert menu["custom_icons"][0]["text"]["en"] == "New"
    assert menu["forms"][5]["custom_icons"][0]["text"]["en"] == "Équipe"
    stored.setdefault("translations", {}).setdefault("en", {}).update({
        "modules.m0.badge": "Urgent",
        "forms.m0f5.badge": "Ready",
    })


def generated_menu_icon(holder, scenario):
    """A released locale replaces the ordinary Visits icon with the Remarks image."""
    from lxml import etree

    from proof.hq import operations

    image_name, icon_name, _ = MISSING_MEDIA_UNMAPPED
    key = "modules.m0.icon"

    def change(stored):
        paths = {path.rsplit("/", 1)[-1]: path for path in stored["multimedia_map"]}
        image = paths[image_name]
        assert stored["modules"][0]["media_image"]["en"] == paths[icon_name]
        if scenario == "ordinary":
            return

        def remove_original_carrier(source):
            root = etree.fromstring(source.encode())
            (carrier,) = root.xpath("//*[local-name()='value' and @form='image' and text()=$image]", image=image)
            carrier.getparent().remove(carrier)
            return etree.tostring(root, encoding="unicode")

        form_written(holder, {"0.0": remove_original_carrier})(stored)
        app = operations.held_app(holder.unit, holder.app_id)
        assert image in app.multimedia_map
        form_carrier_language = {"same-language": "en", "other-language": "fr"}.get(scenario)
        if form_carrier_language:
            app.langs = ["en", "fr"]
            app.modules[0].forms[0].media_image = {form_carrier_language: image}
        override = UNMAPPED_GENERATED_ICON if scenario == "unmapped" else image
        if scenario == "unmapped":
            del app.multimedia_map[image]
        app.set_translations("en", {**app.translations.get("en", {}), key: override})
        app.save()
        app = operations.held_app(holder.unit, holder.app_id)
        assert app.translations["en"][key] == override
        assert (override in app.multimedia_map) == (scenario != "unmapped")
        assert (override in app.all_media_paths()) == bool(form_carrier_language)
        assert (override in app.all_media_paths(lang="en")) == (form_carrier_language == "en")
        stored.clear()
        stored.update(app.to_json())

    return change


def translated_menu_icon_mount(holder, address, *, package_media_file):
    """The App Strings editor can name an Android reference mount verbatim."""
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    key = "modules.m0.icon"

    def change(stored):
        app = operations.held_app(holder.unit, holder.app_id)
        if package_media_file:
            ordinary = app.modules[0].media_image["en"]
            translated = "jr://file/commcare/media/" + address.removeprefix("jr://media/")
            app.multimedia_map[translated] = app.multimedia_map[ordinary]
            app.modules[0].forms[0].media_image["en"] = translated
            app.save()
        author = Authoring(holder.unit, {}, holder.document.id, operation=holder.unit.operation)
        _pages.save_ui_translations(author, holder.app_id, {"en": {key: address}})
        saved = operations.held_app(holder.unit, holder.app_id)
        assert saved.translations["en"][key] == address
        stored.clear()
        stored.update(saved.to_json())

    return change


@contextmanager
def served(published: Published, runner, *, label="A", change=None, database=None):
    """The published app (as it stands where this is entered) served to ``runner`` by HQ's own views
    (``proof.formplayer.hq.serve``): the worker HQ made, their cases saved through HQ's receiver (``database``,
    or the document's case database), and a build HQ released."""
    from proof.formplayer import hq as formplayer_hq

    with formplayer_hq.serve(
        published.unit,
        published.document,
        published.app_id,
        runner=runner,
        label=label,
        change=change,
        database=database,
    ) as held:
        yield held


def web(runner, served, *, app_id=None, **options):
    """The Web Apps client's requests for one run of a served state (inside ``served.run()``): the worker HQ
    signed in, with their data cleared and Formplayer's caches empty, as every run of a walk starts."""
    from proof.formplayer.webapps import WebApps

    client = WebApps(
        runner,
        served.hq,
        domain=served.domain,
        username=served.username,
        app_id=app_id or served.build_id,
        session_key=served.hq.session_key,
        **options,
    )
    client.post("/clear_user_data", {"domain": served.domain, "username": served.username, "restoreAs": None})
    runner.forget_caches()
    return client


def walked(runner, served, script=None, *, app_id=None, archives=()):
    """Formplayer's walk of a served state (``proof.formplayer.walk``), each run a fork of the unit with the worker
    signed in, marked as a served state's record marks it."""
    from proof.formplayer.observe import marked
    from proof.formplayer.walk import Walk

    trace = Walk.of(served, runner=runner, app_id=app_id).run(script)
    return marked(trace, served=served, app_id=app_id, archives=archives, runner=runner)


def core_sessions(core_runner, files, restore, *, script=None, after_submit=False):
    """Core's sessions over a build, as proof 3 runs them (``proof.observe.sessions.run_sessions``), optionally with
    what Core's session needs after each submission. Its searches are answered by no HQ (every case of the searched
    type, no filter), so a build whose sessions search is refused: Formplayer's own searches are HQ's answers, and
    the two would differ by what the stand-in found."""
    from proof.observe.sessions import admitted, searched

    with tempfile.TemporaryDirectory(prefix="proof-formplayer-core-") as directory:
        with admitted(core_runner, arrange(files, directory)) as report:
            assert report.get("admitted") and report.get("app") is not None, report
            trace = core_runner.session(report["app"], restore=restore, script=script, after_submit=after_submit)
    assert not searched(trace), (
        "Core's sessions here sent a case search, which nothing answers as HQ's search view would. Name a document"
        " whose sessions search nothing, or give the sessions HQ's answers (proof.observe.sessions.HqSearches)."
    )
    return trace
