"""What CommCare Android shows of a media reference with no file, on each slot a worker can meet one on.

Contract (``proof/android/README.md``, "Checks"): the test reads HQ's build of ``targeted-missing-media``, published
as the corpus captured it (``proof.rules.conftest.published``, the ``minimum`` export), with its files taken away
as an app made in CommCare HQ can hold them (``proof.formplayer.apps.with_missing_media``: the question
``remarks``'s image, the one sound, and the picture the menu "Visits", the case list's image column and its Register
action share lose their multimedia map entries), released and served by HQ's own views
(``proof.formplayer.hq.serve``), and installed from HQ's download of the release (``observe.release_archive``). A
reference with no entry has no media resource in the build, so the device installs the app and holds no file for
it. The file of ``photo``'s image keeps its entry and stays: an archive missing a file its build names is one the
device refuses to install (``proof/android/predicates.py``), which would leave nothing of the rest to read, so that
reference is Web Apps' alone (``proof/webapps/test_missing_media.py``), and here it is the counterpart, a question
whose image the device holds.

The device opens the survey "Visit" and the form "Review" from their commands, as the ``app`` request's
``commands`` set them on a session (the case list "Patients" before "Review"), with each screen's views as
Android laid them out; a command's session starts past every menu, so the menus are read apart, by the ``nav``
request's paths (``proof.android.navigation.nav``): the app's first menu as a worker opens it, and the menu
"Visits" chosen from it as a worker taps it. Then:

- the question ``remarks``'s screen shows Android's missing-image prompt (``MediaLayout.setupImage``, which calls
  ``showMissingMediaView`` with ``image_download_prompt``) and an audio button (``MediaLayout.setupStandardAudio``
  shows it for any reference); ``photo``'s screen shows no prompt;
- the select ``answer``'s screen shows one audio button, its first choice's, the second choice naming no sound;
- the case list's image cell draws Android's archive icon for a case whose status maps to the picture
  (``EntityView.setupImageLayout`` draws ``ic_menu_archive`` where no bitmap is found), and the transparent fill
  for a case whose status maps to no picture (its counterpart, the same cell with nothing to draw); the case
  database holds both (``proof/observe/casedata.py`` gives ``care_status`` text values and the two it maps);
- the first menu's item "Visits" names the menu's icon and the menu "Visits"'s item "Visit" the form's sound,
  and the device holds no file for either.

Plausible failures: a missing file Android draws nothing for where Nova refuses the reference (no prompt, no
button, no archive icon, which a cell holding the transparent fill would be), and a prompt shown where the device
holds the file. What the device draws on a menu's tile,
a form's tile and the Register action is not in the walk's record (a menu item is recorded by its texts and the
media it names, and the list's actions by their names), so this test holds that the device names those references
and holds no file for them, and does not hold what it draws there.
"""

from __future__ import annotations

from contextlib import contextmanager

import pytest

from proof.formplayer import apps

pytestmark = pytest.mark.reader("android")

DOCUMENT = "targeted-missing-media"
VISITS = "m0"
VISIT = "m0-f0"
REVIEW = "m2-f0"
# The ``nav`` request's paths: the app's first menu, and the menu "Visits" chosen from it.
FIRST_MENU = "path:"
VISITS_MENU = f"path:{VISITS}"
FORM_ENTRY = "FormEntryActivity"
# ``image_download_prompt`` (commcare-android ``app/res/values/strings.xml``), the text
# ``MediaLayout.showMissingMediaView`` shows for a question's image the device holds no file for.
IMAGE_MISSING = "Image file is missing for this question, Click the download button above to download"
AUDIO_BUTTON = "AudioPlaybackButton"
# What a case list's image cell draws (``proof/android/src/nova/proof/android/Views.java::drawable``): Android's
# archive icon where the device holds no file for the value's picture, and ``R.color.transparent`` where the value
# maps to no picture.
ARCHIVE_ICON = "resource:ic_menu_archive"
NO_PICTURE = "color:#00000000"


@contextmanager
def _served(document):
    """HQ's release of ``document`` with its files taken away, served by HQ's own views, and the archive a
    worker installs of it."""
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.rules.conftest import published

    with (
        published(document, None) as app,
        formplayer_hq.serve(
            app.unit, document, app.app_id, change=apps.with_missing_media(app, delete_file=False)
        ) as served,
    ):
        yield served, observe.release_archive(served)


def _app(served, archive, label, **steer):
    """The ``app`` request's answer."""
    from proof.android import observe
    from proof.observe.record import Blobs

    blobs = Blobs()
    found = observe.app(served, blobs, label=label, archive=archive, **steer)
    return blobs.get_json(found["answer"])


def _menus(served, archive, label):
    """Each menu the ``nav`` request's paths reach, by path: its step's ``menu``, the items it lists."""
    from proof.android.navigation import nav
    from proof.observe.record import Blobs

    blobs = Blobs()
    found = nav(served, blobs, label=label, archive=archive, paths=[[], [VISITS]])
    answer = blobs.get_json(found["answer"])
    assert answer["install"] == "Installed", answer
    menus = {}
    for name, record in answer["navs"].items():
        assert "raised" not in record, (name, record)
        steps = record["steps"]
        assert steps and steps[-1]["screen"] == "MenuActivity" and steps[-1]["menu"]["items"], (name, steps)
        menus[name] = steps[-1]["menu"]
    return menus


def _shown(view):
    """Every view a laid-out view shows: itself and its children, leaving out any view that is gone or invisible
    and everything under it."""
    if not view or "visibility" in view:
        return []
    found = [view]
    for child in view.get("children", ()):
        found.extend(_shown(child))
    return found


def _screen(walk, reference):
    """The views the one form screen whose question is at ``reference`` shows."""
    screens = [
        screen
        for step in walk.get("steps", [])
        if step.get("screen") == FORM_ENTRY and "form" in step
        for screen in step["form"].get("screens", [])
        if any(question["reference"] == reference for question in screen.get("questions", ()))
    ]
    assert screens, (reference, walk.get("steps"))
    return [_shown(screen.get("view") or {}) for screen in screens]


def _named(media, name):
    """Whether a menu item's media names the file ``name`` and the device holds none for it."""
    return media is not None and media["uri"].endswith(f"/{name}") and media["held"] is False


def test_android_prompts_for_a_questions_missing_image_and_offers_the_missing_sounds(android_documents, hq):
    image, icon, sound = apps.MISSING_MEDIA_UNMAPPED
    with _served(android_documents[DOCUMENT]) as (served, archive):
        answer = _app(
            served,
            archive,
            "missing-media",
            commands=[VISIT, REVIEW],
            questions={"/data/remarks": ["proof"], "/data/answer": ["yes"], "/data/photo": ["proof"]},
            views=True,
        )
        menus = _menus(served, archive, "missing-media-menus")

    visit = answer["walks"][VISIT]
    for shown in _screen(visit, "/data/remarks[1]"):
        texts = [view["text"] for view in shown if view.get("text")]
        assert IMAGE_MISSING in texts, texts
        assert [view["class"] for view in shown].count(AUDIO_BUTTON) == 1, shown
    for shown in _screen(visit, "/data/answer[1]"):
        assert [view["class"] for view in shown].count(AUDIO_BUTTON) == 1, shown
    for shown in _screen(visit, "/data/photo[1]"):
        assert IMAGE_MISSING not in [view.get("text") for view in shown], shown

    lists = [step["list"] for step in answer["walks"][REVIEW].get("steps", []) if step.get("list")]
    assert lists and all(listed["rows"] for listed in lists), lists
    drawn = []
    for listed in lists:
        for row in listed["rows"]:
            cells = [view for view in _shown(row) if "drawable" in view]
            assert len(cells) == 1, row
            drawn.append(cells[0]["drawable"])
        assert "Register" in listed.get("actions", []), listed.get("actions")
    assert ARCHIVE_ICON in drawn and NO_PICTURE in drawn, drawn
    assert set(drawn) == {ARCHIVE_ICON, NO_PICTURE}, drawn

    # The first menu lists "Visits" under its icon, and "Visits" lists "Visit" with its sound; the device holds
    # neither file.
    assert menus[FIRST_MENU]["id"] is None and menus[VISITS_MENU]["id"] == VISITS, menus
    first = {item["id"]: item for item in menus[FIRST_MENU]["items"]}
    assert VISITS in first and _named(first[VISITS]["image"], icon), first
    visits = {item["id"]: item for item in menus[VISITS_MENU]["items"]}
    assert VISIT in visits and _named(visits[VISIT]["audio"], sound), visits
    items = [
        *(item for menu in menus.values() for item in menu["items"]),
        *(
            item
            for walk in answer["walks"].values()
            for step in walk.get("steps", [])
            if step.get("menu") and step["menu"].get("items")
            for item in step["menu"]["items"]
        ),
    ]
    assert image not in str([item for item in items if item["image"] is not None]), items


@pytest.mark.parametrize("scenario", ["ordinary", "orphan", "unmapped", "other-language", "same-language"])
def test_generated_navigation_icon_needs_a_file_in_the_full_release(
    hq, android_documents, android_walk_evidence, scenario
):
    from io import BytesIO
    from zipfile import ZipFile

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.formplayer import hq as formplayer_hq
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    image, icon, _ = apps.MISSING_MEDIA_UNMAPPED
    expected_name = icon if scenario == "ordinary" else image
    expected_file = scenario not in ("orphan", "unmapped")
    document = android_documents[DOCUMENT]
    with published(document, None) as app:
        with formplayer_hq.serve(
            app.unit, document, app.app_id, change=apps.generated_menu_icon(app, scenario)
        ) as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                locale = parse_app_strings(files.read("en/app_strings.txt").decode())
                assert locale["modules.m0.icon"].endswith("/" + expected_name)
                if scenario == "unmapped":
                    assert locale["modules.m0.icon"] == apps.UNMAPPED_GENERATED_ICON
                assert any(name.endswith("/" + expected_name) for name in files.namelist()) == expected_file
            blobs = Blobs()
            observed = nav(served, blobs, label=f"generated-icon-{scenario}", archive=archive, paths=[[]])
            answer = blobs.get_json(observed["answer"])

    android_walk_evidence(answer)
    assert answer["install"] == "Installed", answer
    assert answer["signIn"].startswith("Success("), answer
    walk = answer["navs"][FIRST_MENU]
    assert "raised" not in walk, walk
    (visit,) = [item for item in walk["steps"][-1]["menu"]["items"] if item["id"] == VISITS]
    assert visit["image"]["uri"].endswith("/" + expected_name), visit
    if scenario == "unmapped":
        assert visit["image"]["uri"] == apps.UNMAPPED_GENERATED_ICON, visit
    assert visit["image"]["held"] == expected_file, visit


@pytest.mark.parametrize("address", [
    "not-an-installation-file", "/hq/multimedia/file/missing.png", "jr://unmapped/icon.png",
    "./icon.png",
], ids=["bare-name", "root-relative", "unknown-mount", "relative-without-context"])
def test_hq_saves_a_generated_icon_address_android_cannot_resolve(
    hq, android_documents, android_walk_evidence, address,
):
    from io import BytesIO
    from zipfile import ZipFile

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    key = "modules.m0.icon"
    document = android_documents[DOCUMENT]
    with published(document, None) as app:
        def change(stored):
            author = Authoring(app.unit, {}, document.id, operation=app.unit.operation)
            _pages.save_ui_translations(author, app.app_id, {"en": {key: address}})
            saved = operations.held_app(app.unit, app.app_id)
            assert saved.translations["en"][key] == address
            stored.clear()
            stored.update(saved.to_json())

        with formplayer_hq.serve(app.unit, document, app.app_id, change=change) as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                assert parse_app_strings(files.read("en/app_strings.txt").decode())[key] == address
            blobs = Blobs()
            observed = nav(served, blobs, label="unresolved-generated-icon", archive=archive, paths=[[]])
            answer = blobs.get_json(observed["answer"])

    android_walk_evidence(answer)
    assert answer["install"] == "Installed", answer
    assert answer["signIn"].startswith("Success("), answer
    walk = answer["navs"][FIRST_MENU]
    if address.startswith("./"):
        assert walk["raised"]["class"] == "java.lang.RuntimeException", walk
        assert walk["raised"]["message"] == "Attempted to retrieve local reference with no context", walk
        assert "MenuAdapter.setupImageView" in walk["raised"]["stack"], walk
        return
    assert "raised" not in walk, walk
    (visit,) = [item for item in walk["steps"][-1]["menu"]["items"] if item["id"] == VISITS]
    assert visit["image"] is None or (
        visit["image"]["uri"] == address
        and visit["image"]["held"] in (False, "raised InvalidReferenceException")
    ), visit


@pytest.mark.parametrize(("address", "packaged"), [
    ("jr://media/site/menu.png", True),
    ("jr://media/site/menu.png", False),
    ("jr://asset/site/menu.png", False),
    ("jr://archive/unused-root/site/menu.png", False),
], ids=["media-with-file", "media-without-file", "apk", "archive"])
def test_translated_menu_icon_reference_mount_in_installed_android(
    hq, android_documents, android_walk_evidence, address, packaged,
):
    from io import BytesIO
    from zipfile import ZipFile

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.formplayer import hq as formplayer_hq
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents[DOCUMENT]
    with published(document, None) as app:
        change = apps.translated_menu_icon_mount(app, address, package_media_file=packaged)
        with formplayer_hq.serve(app.unit, document, app.app_id, change=change) as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                assert parse_app_strings(files.read("en/app_strings.txt").decode())["modules.m0.icon"] == address
                assert ("commcare/media/site/menu.png" in files.namelist()) is packaged
            blobs = Blobs()
            result = nav(served, blobs, label="translated-icon-reference-mount", archive=archive, paths=[[]])
            answer = blobs.get_json(result["answer"])
    android_walk_evidence(answer)
    assert answer["install"] == "Installed", answer
    walk = answer["navs"][FIRST_MENU]
    assert "raised" not in walk, walk
    [item] = [item for item in walk["steps"][-1]["menu"]["items"] if item["id"] == VISITS]
    held = "raised NullPointerException" if address.startswith("jr://asset/") else packaged
    assert item["image"] == {"uri": address, "held": held}, item


@pytest.mark.parametrize(("address", "packaged", "raises"), [
    ("jr://media/site/visit-status.png", True, False),
    ("jr://media/site/visit-status.png", False, False),
    ("http://127.0.0.1:1/case-image.png", False, False),
    ("https://127.0.0.1:1/case-image.png", False, False),
    ("./case-image.png", False, True),
], ids=["installed", "missing", "http-missing", "https-missing", "relative"])
def test_translated_case_image_mount_uses_the_installed_file(
    hq, android_documents, android_walk_evidence, address, packaged, raises,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from lxml import etree

    from corehq.apps.app_manager import id_strings
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe import casedata
    from proof.rules.conftest import published

    path = "jr://file/commcare/media/site/visit-status.png"
    document = android_documents[DOCUMENT]
    original = casedata.document_case_database(document)
    [template, *_] = [case for case in original.cases if case.case_type == "patient"]
    database = replace(original, cases=tuple(
        replace(template, case_id=f"mount-{status}", name=f"Mount {status}",
                properties=(("care_status", status),))
        for status in ("active", "closed", "other")
    ))
    with published(document, None) as app:
        keys = []
        def change(stored):
            native = operations.held_app(app.unit, app.app_id)
            if packaged:
                menu = native.get_module(0)
                native.multimedia_map[path] = native.multimedia_map[menu.media_image["en"]]
                menu.forms[0].media_image["en"] = path
                native.save()
            patient = native.get_module(2)
            [column] = [
                column for column in patient.case_details.short.get_columns()
                if column.field == "care_status"
            ]
            [item] = [item for item in column.enum if "active" in item.key]
            key = id_strings.detail_column_enum_variable(patient, "case_short", column, item.key_as_variable)
            keys.append(key)
            author = Authoring(app.unit, {}, document.id, operation=app.unit.operation)
            _pages.save_ui_translations(author, app.app_id, {"en": {key: address}})
            saved = operations.held_app(app.unit, app.app_id)
            assert saved.translations["en"][key] == address
            stored.clear()
            stored.update(saved.to_json())

        with formplayer_hq.serve(app.unit, document, app.app_id, change=change, database=database) as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                [key] = keys
                suite = etree.fromstring(files.read("suite.xml"))
                assert suite.xpath(".//template[@form='image']//variable/locale[@id=$key]", key=key), key
                assert f"{key}={address}" in files.read("en/app_strings.txt").decode().splitlines()
                assert ("commcare/media/site/visit-status.png" in files.namelist()) is packaged
            answer = _app(served, archive, "translated-case-image-mount", commands=[REVIEW], views=True)
        android_walk_evidence(answer)
        assert answer["install"] == "Installed", answer
        walk = answer["walks"][REVIEW]
        if raises:
            assert walk["raised"]["class"] == "java.lang.RuntimeException", walk
            assert walk["raised"]["message"] == "Attempted to retrieve local reference with no context", walk
            assert "EntityView" in walk["raised"]["stack"], walk
            return
        assert "raised" not in walk, walk
        by_case = {}
        for step in walk["steps"]:
            for row in step.get("list", {}).get("rows", []):
                shown = _shown(row)
                [name] = [item["text"] for item in shown if item.get("text", "").startswith("Mount ")]
                [drawable] = [item["drawable"] for item in shown if "drawable" in item]
                by_case[name] = drawable
        assert by_case == {
            "Mount active": "BitmapDrawable" if packaged else ARCHIVE_ICON,
            "Mount closed": "BitmapDrawable",
            "Mount other": NO_PICTURE,
        }


@pytest.mark.parametrize(("address", "installed"), [
    ("jr://media/site/visit.mp3", "jr://file/commcare/media/site/visit.mp3"),
    ("JR://FILE/commcare/audio/visit.mp3", "jr://file/commcare/audio/visit.mp3"),
    ("jr://file/commcare/audio/./visit.mp3", "jr://file/commcare/audio/visit.mp3"),
    ("./visit.mp3", "jr://file/commcare/audio/visit.mp3"),
], ids=["mount", "mixed-file-prefix", "internal-relative-segment", "unbound-relative-path"])
def test_translated_menu_audio_can_reach_an_ordinary_installed_recording(
    hq, android_documents, android_walk_evidence, address, installed,
):
    from io import BytesIO
    from zipfile import ZipFile

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents[DOCUMENT]
    key = "modules.m0.audio"
    with published(document, None) as app:
        def change(stored):
            held = operations.held_app(app.unit, app.app_id)
            menu = held.modules[0]
            ordinary = menu.forms[0].media_audio["en"]
            menu.media_audio["en"] = ordinary
            menu.forms[0].media_audio["en"] = installed
            held.multimedia_map[installed] = held.multimedia_map[ordinary]
            held.save()
            author = Authoring(app.unit, {}, document.id, operation=app.unit.operation)
            _pages.save_ui_translations(author, app.app_id, {"en": {key: address}})
            saved = operations.held_app(app.unit, app.app_id)
            assert saved.translations["en"][key] == address
            stored.clear()
            stored.update(saved.to_json())

        with formplayer_hq.serve(app.unit, document, app.app_id, change=change) as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                assert parse_app_strings(files.read("en/app_strings.txt").decode())[key] == address
                assert installed.removeprefix("jr://file/") in files.namelist()
            blobs = Blobs()
            result = nav(served, blobs, label="translated-audio-reference-alias", archive=archive, paths=[[]])
            answer = blobs.get_json(result["answer"])
    android_walk_evidence(answer)
    assert answer["install"] == "Installed", answer
    walk = answer["navs"][FIRST_MENU]
    if address.startswith("./"):
        assert walk["raised"]["class"] == "java.lang.RuntimeException", walk
        assert walk["raised"]["message"] == "Attempted to retrieve local reference with no context", walk
        assert "MenuAdapter.setupAudioButton" in walk["raised"]["stack"], walk
        return
    assert "raised" not in walk, walk
    [item] = [item for item in walk["steps"][-1]["menu"]["items"] if item["id"] == VISITS]
    assert item["audio"] == {"uri": address, "held": True}, item


def test_other_language_carrier_only_packages_a_generated_icon_when_the_profile_includes_it(
    hq, android_documents, android_walk_evidence
):
    from dataclasses import replace

    from corehq import privileges
    from corehq.apps.accounting import utils as accounting

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.hq.seams import build_seams
    from proof.hq.test_installation_profiles import offline_download, profile_payload
    from proof.observe.record import Blobs
    from proof.observe import publish
    from proof.rules.conftest import Published

    image, _, _ = apps.MISSING_MEDIA_UNMAPPED
    document = android_documents[DOCUMENT]
    export = document.exports["maximum"]
    base_configuration = export.configuration.hq()
    configuration = replace(base_configuration, privileges=base_configuration.privileges | {"BUILD_PROFILES"})
    with hq_check(configuration) as (unit, _):
        app_id, refusal, lookups = publish.create(unit, export)
        assert refusal is None, refusal
        assert lookups is None or lookups["errors"] == [], lookups
        for request, _ in export.content.media_uploads():
            media = operations.apply_media_upload(unit, app_id, request.upload())
            assert media.status == 200, media.response
        app = Published(document, export, unit, app_id)
        change = apps.generated_menu_icon(app, "other-language")

        def named_profiles(stored):
            change(stored)
            stored["build_profiles"] = {
                "both": profile_payload("English and French", ["en", "fr"]),
                "english": profile_payload("English", ["en"]),
            }

        with formplayer_hq.serve(
            app.unit, document, app.app_id, change=named_profiles
        ) as served:
            assert accounting.domain_has_privilege(app.unit.domain, privileges.BUILD_PROFILES)
            build = operations.held_app(app.unit, served.build_id)
            for profile, carries_file in (("both", True), ("english", False)):
                with build_seams(), app.unit.committing():
                    files = offline_download(app.unit, build, profile)
                locale = parse_app_strings(files["en/app_strings.txt"].decode())
                icon = locale["modules.m0.icon"]
                assert icon.startswith("jr://file/") and icon.endswith("/" + image)
                file_path = icon.removeprefix("jr://file/")
                assert ("fr/app_strings.txt" in files) == carries_file
                assert (file_path in files) == carries_file
                if carries_file:
                    assert files[file_path]
                archive = observe.archive_bytes(files.items())
                blobs = Blobs()
                found = nav(served, blobs, label=f"generated-icon-profile-{profile}", archive=archive, paths=[[]])
                answer = blobs.get_json(found["answer"])
                android_walk_evidence(answer)
                assert answer["install"] == "Installed", answer
                assert answer["signIn"].startswith("Success("), answer
                walk = answer["navs"][FIRST_MENU]
                assert "raised" not in walk, walk
                (visit,) = [item for item in walk["steps"][-1]["menu"]["items"] if item["id"] == VISITS]
                assert visit["image"]["uri"] == icon, visit
                assert visit["image"]["held"] == carries_file, visit


def test_generated_menu_audio_needs_a_resolvable_android_file(hq, editor_driver, android_documents, android_walk_evidence):
    """The released locale can name text that yields no installed audio, regardless of the ordinary recording."""
    from io import BytesIO
    from zipfile import ZipFile

    from corehq import privileges

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.editors import vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_media import LOOSE_IMAGE
    from proof.observe.record import Blobs
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-media"]
    key = "modules.m0.audio"
    ordinary = "jr://file/commcare/audio/data/animal_name.mp3"
    evidence = {}
    for label, value in (
        ("ordinary", ordinary),
        ("nonfile", "not-an-installation-file"),
        ("http-address", "http://media.example.invalid/images/animal_name.mp3"),
        ("https-address", "https://media.example.invalid/images/animal_name.mp3"),
        ("unrecognized-mount", "jr://unmapped/voice.mp3"),
    ):
        with webapps_hq.authored_project(document, "A") as project:
            author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            registry.named_change("menu_audio_override_with_a_nonfile_value")(author, project.app_id)
            ops.set_json(author, project.app_id, "/translations", {"en": {key: value}})
            def remove_unrelated_broken_file(source, _form):
                for node in source.xpath("//*[local-name()='value' and @form='image']"):
                    if node.text == LOOSE_IMAGE:
                        node.getparent().remove(node)

            ops.set_form_source(author, project.app_id, 0, 0, remove_unrelated_broken_file,
                                what="remove the unrelated loose picture")
            with project.released(None, label=label) as release:
                archive = observe.release_archive(release)
                with ZipFile(BytesIO(archive)) as files:
                    assert parse_app_strings(files.read("en/app_strings.txt").decode())[key] == value
                    assert any(name.endswith("/data/animal_name.mp3") for name in files.namelist())
                blobs = Blobs()
                observed = nav(release, blobs, label=label, archive=archive, paths=[[]])
                answer = blobs.get_json(observed["answer"])
                assert answer["install"] == "Installed", answer
                assert answer["signIn"].startswith("Success("), answer
                walk = answer["navs"][FIRST_MENU]
                assert "raised" not in walk, walk
                items = walk["steps"][-1]["menu"]["items"]
                [audio] = [item["audio"] for item in items if (item.get("audio") or {}).get("uri") == value]
                expected = {
                    "ordinary": True, "nonfile": "raised InvalidReferenceException",
                    "http-address": False, "https-address": False,
                    "unrecognized-mount": "raised InvalidReferenceException",
                }[label]
                assert audio["held"] == expected, audio
                evidence[label] = audio

            if label not in {"https-address", "unrecognized-mount"}:
                continue
            unit, app_id = project.unit, project.app_id
            app = operations.held_app(unit, app_id)
            original = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                        for menu in app.modules]
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                with author.step("silent-navigation-audio-api"):
                    credential = operations.seed_api_user(unit, READER, mobile_access=True)
                app_reads = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(app_reads, data, media, registry.base(document.id), claims="full")
            source["declaration"] = {"runsOnlyOn": "android", "splitDatetime": False}
            [publication] = retain.run_bundle([{
                "id": f"silent-navigation-audio-{label}",
                "mode": "first-read",
                "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
                "emitApplication": {
                    "appId": app_id, "domain": unit.domain,
                    "mutations": [{"kind": "setAppName", "name": "Visits with patient recordings"}],
                },
            }])
            assert publication["kind"] == "read", publication.get("findings")
            payload = publication["application"]
            # In-place publish omits the whole translation map if HQ already holds it.
            assert payload.get("translations", app.translations)["en"][key] == value
            assert payload["modules"][0]["media_audio"]["en"] == ordinary
            with author.step("publish-silent-audio-to-original-app"):
                response = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id=app_id))
            assert response.status == 200 and response.response["success"], response
            _apply_adopted_media(unit, app_id, publication)
            current = operations.held_app(unit, app_id)
            assert current.name == "Visits with patient recordings"
            assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in current.modules] == original
            reopened = vellum.fresh_open_and_save(editor_driver, unit, app_id, current.modules[0].forms[0].unique_id)
            assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
            with project.released(None, label="silent-navigation-audio-republished") as release:
                archive = observe.release_archive(release)
                with ZipFile(BytesIO(archive)) as files:
                    assert parse_app_strings(files.read("en/app_strings.txt").decode())[key] == value
                    assert any(name.endswith("/data/animal_name.mp3") for name in files.namelist())
                blobs = Blobs()
                record = nav(release, blobs, label="silent-navigation-audio-republished", archive=archive, paths=[[]])
                observed = blobs.get_json(record["answer"])
            assert observed["install"] == "Installed" and observed["signIn"].startswith("Success("), observed
            menu = observed["navs"][FIRST_MENU]["steps"][-1]["menu"]
            [reopened_audio] = [item["audio"] for item in menu["items"]
                                if (item.get("audio") or {}).get("uri") == value]
            assert reopened_audio == evidence[label]
            evidence["republished" if label == "https-address" else f"{label}-republished"] = reopened_audio
    android_walk_evidence(evidence)


@pytest.mark.parametrize("address", [
    "https://media.example.invalid/field/recording.mp3",
    "./recording.mp3",
], ids=["network", "relative"])
def test_android_grid_resolves_the_translated_recording_when_held(
    hq, android_documents, android_walk_evidence, address,
):
    from proof.android.navigation import nav
    from proof.android import observe
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.observe.record import Blobs
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-media"]
    key = "modules.m0.audio"
    with webapps_hq.authored_project(document, "A") as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        registry.named_change("menu_audio_override_with_a_nonfile_value")(author, project.app_id)
        ops.set_json(author, project.app_id, "/translations", {"en": {key: address}})
        registry.named_change("choose_grid_first_menu")(author, project.app_id)
        with project.released(None, label="grid-translated-network-audio") as release:
            blobs = Blobs()
            record = nav(
                release, blobs, label="grid-translated-network-audio",
                archive=observe.release_archive(release), paths=[[]],
                hold_spoken_label_address=address,
            )
            installed = blobs.get_json(record["answer"])
    android_walk_evidence(installed)
    assert installed["install"] == "Installed", installed
    assert installed["signIn"].startswith("Success("), installed
    walk = installed["navs"][FIRST_MENU]
    if address.startswith("./"):
        assert walk["raised"]["class"] == "java.lang.RuntimeException", walk
        assert walk["raised"]["message"] == "Attempted to retrieve local reference with no context", walk
        assert "MenuGrid.onItemLongClick" in walk["raised"]["stack"], walk
        return
    assert "raised" not in walk, walk
    grid = walk["steps"][-1]["menu"]
    assert grid["view"] == "GridView", grid
    [row] = [row for row in grid["items"] if (row.get("audio") or {}).get("uri") == address]
    assert row["audio"]["held"] is False and row["playedOnHold"] is True, row


def _apply_adopted_media(unit, app_id, publication):
    from base64 import b64decode

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_media_upload

    with hq_redis.shared(None), unit.committing():
        for encoded in publication.get("mediaUploadZips", []):
            result = operations.apply_media_upload(unit, app_id, nova_shaped_media_upload(b64decode(encoded)))
            assert result.status == 200 and result.response["success"], result
            status = result.processing
            assert status["complete"] and not status["unmatched_files"] and not status["errors"], status


@pytest.mark.parametrize("kind", ["icon", "audio"])
@pytest.mark.parametrize("whitespace", [False, True], ids=["exact", "trimmed"])
def test_full_installation_can_keep_generated_media_carried_only_by_a_removed_language(
    hq, editor_driver, android_documents, android_walk_evidence, kind, whitespace,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq import privileges
    from lxml import etree

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_media import LABEL_AUDIO, LABEL_IMAGE, LOOSE_IMAGE
    from proof.observe.record import Blobs
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-media"]
    path, field, change = (
        (LABEL_IMAGE, "media_image", "menu_icon_override_with_only_a_map_entry")
        if kind == "icon" else
        (LABEL_AUDIO, "media_audio", "menu_audio_override_with_only_a_map_entry")
    )
    key = f"modules.m0.{kind}"
    address = f"{path} " if whitespace else path
    journey = f"former-language-{kind}-{'trimmed' if whitespace else 'exact'}"
    def configuration(config):
        return replace(config, privileges=config.privileges | {"BUILD_PROFILES"})

    with webapps_hq.authored_project(document, "A", configure=configuration) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation, driver=editor_driver)
        registry.named_change(change)(author, app_id)
        _pages.set_languages(author, app_id, ["en", "fr"])
        form = operations.held_app(unit, app_id).get_module(0).get_form(0)
        ordinary = getattr(form, field)["en"]
        ops.set_json(author, app_id, f"/modules/0/forms/0/{field}", {"en": ordinary, "fr": path})

        def remove_unrelated_broken_file(source, _form):
            for value in source.xpath("//*[local-name()='value' and @form='image']"):
                if value.text == LOOSE_IMAGE:
                    value.getparent().remove(value)

        ops.set_form_source(author, app_id, 0, 0, remove_unrelated_broken_file, what="remove the unrelated loose picture")
        _pages.set_languages(author, app_id, ["en"])
        _pages.save_ui_translations(author, app_id, {"en": {key: address}})
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        held = operations.held_app(unit, app_id)
        assert held.langs == ["en"]
        assert held.translations["en"][key] == address
        assert getattr(held.get_form(form.unique_id), field) == {"en": ordinary, "fr": path}
        assert path not in held.all_media_paths(lang="en")
        assert path in held.all_media_paths()
        def worker(stage, ordinary_path):
            with project.released(None, label=f"{journey}-{stage}") as release:
                archive = observe.release_archive(release)
                with ZipFile(BytesIO(archive)) as files:
                    assert any(name.endswith(path.removeprefix("jr://file/")) for name in files.namelist())
                    assert parse_app_strings(files.read("en/app_strings.txt").decode())[key] == path
                    [ordinary_member] = [name for name in files.namelist()
                                         if name.endswith(ordinary_path.removeprefix("jr://file/"))]
                    ordinary_bytes = files.read(ordinary_member)
                blobs = Blobs()
                observed = nav(release, blobs, label=f"{journey}-{stage}", archive=archive, paths=[[]])
                answer = blobs.get_json(observed["answer"])
                android_walk_evidence(answer)
                assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
                menu = answer["navs"][FIRST_MENU]["steps"][-1]["menu"]
                role = "image" if kind == "icon" else "audio"
                [shown] = [item[role] for item in menu["items"] if (item.get(role) or {}).get("uri") == path]
                assert shown["held"] is True, shown
            return shown, ordinary_bytes

        first, ordinary_bytes = worker("source", ordinary)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("former-language-source-api-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)
            app_reads = retain.app_reads(author, app_id, credential)
            project_data, media = retain.project_data_reads(author, app_id, credential)
        source_read = retain.reading_input(
            app_reads, project_data, media, registry.base(document.id), claims="full",
        )
        source_read["declaration"] = {"runsOnlyOn": "android", "splitDatetime": False}
        write_evidence(f"{journey}-hq-source", source_read)
        reading = {
            "id": f"{journey}-round-trip",
            "mode": "first-read",
            "input": source_read,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }

        def identities(app):
            return [(m.unique_id, [(f.unique_id, f.xmlns) for f in m.forms]) for m in app.modules]

        [publication] = retain.run_bundle([{
            **reading,
            "emitApplication": {"appId": app_id, "domain": unit.domain, "mutations": [
                {"kind": "setAppName", "name": "Former language media reviewed in Nova"},
            ]},
        }])
        assert publication["kind"] == "read", publication.get("findings")
        output = publication["application"]
        assert output["name"] == "Former language media reviewed in Nova"
        if "translations" in output:
            assert output["translations"]["en"][key] == address
        form_media = output["modules"][0]["forms"][0][field]
        assert set(form_media) == {"en", "fr"} and form_media["fr"] == path, form_media
        with author.step("publish-former-language-media-to-original-app"):
            reply = operations.apply_upload(unit, nova_shaped_upload(output, output["name"], app_id=app_id))
        assert reply.status == 200 and reply.response["success"], reply
        _apply_adopted_media(unit, app_id, publication)
        uploaded = operations.held_app(unit, app_id)
        assert identities(uploaded) == identities(held)
        assert uploaded.translations["en"][key] == address
        reopened = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
        assert getattr(operations.held_app(unit, app_id).get_form(form.unique_id), field) == form_media
        shown, reopened_ordinary_bytes = worker("reopened", form_media["en"])
        assert shown == first
        assert reopened_ordinary_bytes == ordinary_bytes
        ops.set_json(author, app_id, "/build_profiles", {
            "english": {"doc_type": "BuildProfile", "name": "English", "langs": ["en"]},
        })
        named = operations.held_app(unit, app_id)
        suite = etree.fromstring(named.create_media_suite(build_profile_id="english"))
        assert not any(uri.endswith(path.removeprefix("jr://file/"))
                       for uri in suite.xpath("./media/resource/location/text()"))
        write_evidence(f"{journey}-menu", {
            "full": shown, "namedProfile": "english", "namedProfileCarriesFile": False,
        })


@pytest.mark.parametrize("carrier", ["lookup", "hq_logo_android_home", "hq_logo_web_apps", "menu_picture"])
def test_an_all_language_carrier_packages_a_generated_menu_icon(hq, editor_driver, android_documents, carrier):
    """Lookup icons and uploaded app logos carry the exact mapped file in every locale."""
    import json
    from urllib.parse import parse_qs
    from copy import deepcopy
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq import privileges
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from lxml import etree

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_case_list_lookup_page import LOOKUP
    from proof.editors.test_hq_own_registration_alert import _hq
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits, build_seams
    from proof.hq.test_installation_profiles import offline_download
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.record import Blobs
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-media"]
    path = ("jr://file/commcare/image/data/animal_name.png" if carrier == "lookup"
            else f"jr://file/commcare/logo/data/{carrier}.png")
    installed_path = path.removeprefix("jr://file/")
    key = "modules.m0.icon"

    def configure(configuration):
        return replace(configuration, flags=configuration.flags | {"CASE_LIST_LOOKUP"},
                       privileges=configuration.privileges | {"BUILD_PROFILES", "COMMCARE_LOGO_UPLOADER"})

    def source(name):
        form = XFormBuilder(name)
        form.new_question("note", "Visit note", "string")
        return form.tostring(xml_declaration=True).decode()

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation, driver=editor_driver)
        registry.named_change("menu_icon_override_with_only_a_map_entry")(author, app_id)
        if carrier != "lookup":
            _pages.upload_logo(author, app_id, carrier)
        ops.set_json(author, app_id, "/translations/en", {key: path})
        _pages.set_languages(author, app_id, ["en", "fr"])
        original_menu = operations.held_app(unit, app_id).get_module(0)
        ops.set_json(author, app_id, "/modules/0/media_image/fr", original_menu.media_image["en"])
        ops.set_json(author, app_id, "/translations/fr", {key: path})
        ops.set_json(author, app_id, "/build_profiles", {
            "french": {"doc_type": "BuildProfile", "name": "French", "langs": ["fr"]},
            "english": {"doc_type": "BuildProfile", "name": "English", "langs": ["en"]},
        })
        if carrier == "lookup":
            _pages.new_case_module(author, app_id, name="Visits", case_type="visit")
            _pages.delete_form(author, app_id, 2, 0)
            ops.upload_form_source(author, app_id, 2, 0, source, "lookup-icon-visit")

        def french_labels(root, _form):
            # The shared media corpus includes an unrelated broken CCZ path.
            # Leave that negative witness in its own fixture so this archive
            # tests whether the lookup carries the generated menu icon.
            for value in root.xpath(
                "//*[local-name()='value' and @form='image' and text()='jr://file/loose_picture.png']"
            ):
                value.getparent().remove(value)
            [english] = root.xpath("//*[local-name()='translation' and @lang='en']")
            french = deepcopy(english)
            french.set("lang", "fr")
            french.attrib.pop("default", None)
            english.addnext(french)

        for menu_index in range(3 if carrier == "lookup" else 2):
            ops.set_form_source(
                author, app_id, menu_index, 0, french_labels, what="keep French form labels in a French profile",
            )
        if carrier == "lookup":
            module = operations.held_app(unit, app_id).get_module(2)
            _hq(unit, "edit_module_detail_screens", app_id, module.unique_id, data=[
                ("type", json.dumps("case")),
                ("multi_select", json.dumps(False)),
                ("auto_select", json.dumps(False)),
                ("short", json.dumps([{"header": {"en": "Name"}, "model": "case",
                                       "field": "name", "format": "plain"}])),
                ("case_list_lookup", json.dumps({
                    **LOOKUP, "lookup_display_results": False, "lookup_image": path,
                })),
            ])
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, module.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused
            [posted] = parse_qs(saved.save.body.decode())["case_list_lookup"]
            assert json.loads(posted)["lookup_image"] == path
        if carrier != "lookup":
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                with author.step("menu-logo-source-api-reader"):
                    credential = operations.seed_api_user(unit, READER, mobile_access=True)
                app_reads = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
            source_read = retain.reading_input(app_reads, project_data, media, registry.base(document.id), claims="full")
            source_read["declaration"] = {"runsOnlyOn": "android", "splitDatetime": False}
            write_evidence(f"{carrier}-menu-media-hq-source", source_read)
            reading = {
                "id": f"menu-media-through-{carrier}", "mode": "first-read", "input": source_read,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            [initial] = retain.run_bundle([reading])
            assert initial["kind"] == "read", initial.get("findings")
            held = initial["held"][0]["found"]
            menu, = held["moduleOrder"][:1]
            translated = held["modules"][menu]["mediaByLanguage"]
            assert translated["eng"]["iconPackagedByLogo"] and translated["fra"]["iconPackagedByLogo"], translated
            assert translated["eng"]["iconOverride"] == translated["fra"]["iconOverride"], translated
            identities = [(m.unique_id, [(f.unique_id, f.xmlns) for f in m.forms])
                          for m in operations.held_app(unit, app_id).modules]
            [publication] = retain.run_bundle([{
                **reading,
                "emitApplication": {"appId": app_id, "domain": unit.domain, "mutations": [
                    {"kind": "setAppName", "name": "Translated menu reviewed in Nova"},
                ]},
            }])
            assert publication["kind"] == "read", publication.get("findings")
            output = publication["application"]
            assert output["name"] == "Translated menu reviewed in Nova"
            with author.step("menu-header-nova-upload"):
                reply = operations.apply_upload(unit, nova_shaped_upload(output, output["name"], app_id=app_id))
            assert reply.status == 200 and reply.response["success"], reply
            _apply_adopted_media(unit, app_id, publication)
            uploaded = operations.held_app(unit, app_id)
            assert uploaded.translations["en"][key] == path and uploaded.translations["fr"][key] == path
            assert uploaded.logo_refs[carrier]["path"] == path and uploaded.logo_refs[carrier]["m_id"]
            assert [(m.unique_id, [(f.unique_id, f.xmlns) for f in m.forms]) for m in uploaded.modules] == identities
            reopened = ops.builder_save(author, app_id, 0, 0)
            assert not reopened.question_errors(), reopened.question_errors()
        result = {}
        with project.released(None, label=f"{carrier}-carries-menu-image") as release:
            build = operations.held_app(unit, release.build_id)
            with ZipFile(BytesIO(observe.release_archive(release))) as files:
                assert parse_app_strings(files.read("en/app_strings.txt").decode())[key] == path
                assert installed_path in files.namelist()
            for profile, language in (("french", "fr"), ("english", "en")):
                assert (path in build.all_media_paths(lang=language)) == (carrier == "lookup")
                assert (path in build.logo_paths) == (carrier != "lookup")
                suite = etree.fromstring(build.create_media_suite(build_profile_id=profile))
                locations = suite.xpath("./media/resource/location/text()")
                assert any(uri.endswith(f"/{installed_path}") for uri in locations), locations
                with build_seams(), unit.committing():
                    files = offline_download(unit, build, profile)
                locale = parse_app_strings(files[f"{language}/app_strings.txt"].decode())
                assert locale[key] == path
                assert files[installed_path]
                archive = observe.archive_bytes(files.items())
                blobs = Blobs()
                installed = nav(release, blobs, label=f"{carrier}-carrier-{profile}", archive=archive, paths=[[]])
                answer = blobs.get_json(installed["answer"])
                assert answer["install"] == "Installed", answer
                assert answer["signIn"].startswith("Success("), answer
                menu = answer["navs"][FIRST_MENU]["steps"][-1]["menu"]
                [item] = [one for one in menu["items"] if one["id"] == VISITS]
                assert item["image"] == {"uri": path, "held": True}, item
                result[profile] = {"resources": locations, "menuIcon": item["image"]}
    write_evidence(f"{carrier}-installs-menu-icon-for-all-languages", result)



@pytest.mark.parametrize("scheme", ["http", "https", "HTTPS", "HtTp"])
def test_generated_navigation_icon_requests_the_saved_network_image(
    hq, android_documents, android_walk_evidence, scheme,
):
    from proof.android import observe
    from proof.android.navigation import nav
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    key = "modules.m0.icon"
    address = None

    with published(android_documents[DOCUMENT], None) as app:
        def change(stored):
            nonlocal address
            ordinary = stored["modules"][0]["media_image"]["en"]
            media = stored["multimedia_map"][ordinary]
            name = ordinary.rsplit("/", 1)[-1]
            address = f"{scheme}://media.proof.test/hq/multimedia/file/{media['media_type']}/{media['multimedia_id']}/{name}"
            native = operations.held_app(app.unit, app.app_id)
            native.set_translations("en", {**native.translations.get("en", {}), key: address})
            native.save()
            stored.clear()
            stored.update(native.to_json())

        with formplayer_hq.serve(app.unit, app.document, app.app_id, change=change) as release:
            blobs = Blobs()
            walk = nav(release, blobs, label=f"network-icon-{scheme}", archive=observe.release_archive(release), paths=[[]])
            answer = blobs.get_json(walk["answer"])
            requests = blobs.get_json(walk["hq"])

    android_walk_evidence({"answer": answer, "requests": requests})
    assert answer["install"] == "Installed", answer
    menu = answer["navs"][FIRST_MENU]["steps"][-1]["menu"]
    (visit,) = [item for item in menu["items"] if item["id"] == VISITS]
    assert visit["image"]["uri"] == address, visit
    matches = [request for request in requests if request["url"] == (scheme.lower() + address[len(scheme):])]
    assert matches and any(request["status"] == 200 for request in matches), requests


def test_named_installation_uses_its_packaged_icon_despite_another_languages_network_icon(
    hq, android_documents, android_walk_evidence,
):
    from copy import deepcopy
    from dataclasses import replace

    from lxml import etree

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.hq.seams import build_seams
    from proof.hq.test_installation_profiles import offline_download, profile_payload
    from proof.observe import publish
    from proof.observe.record import Blobs
    from proof.rules.conftest import Published

    document = android_documents[DOCUMENT]
    export = document.exports["maximum"]
    base = export.configuration.hq()
    configuration = replace(base, privileges=base.privileges | {"BUILD_PROFILES"})
    address = "HTTPS://media.proof.test/menu.png"
    key = "modules.m0.icon"
    with hq_check(configuration) as (unit, _):
        app_id, refusal, lookups = publish.create(unit, export)
        assert refusal is None, refusal
        assert lookups is None or not lookups["errors"], lookups
        for request, _ in export.content.media_uploads():
            result = operations.apply_media_upload(unit, app_id, request.upload())
            assert result.status == 200, result.response
        add_french = apps.generated_menu_icon(Published(document, export, unit, app_id), "other-language")

        def add_french_form_strings(source):
            root = etree.fromstring(source.encode())
            [english] = root.xpath("//*[local-name()='translation' and @lang='en']")
            translated = deepcopy(english)
            translated.attrib.pop("default", None)
            translated.set("lang", "fr")
            english.addnext(translated)
            return etree.tostring(root, encoding="unicode")

        def profile_languages(stored):
            add_french(stored)
            apps.form_written(
                Published(document, export, unit, app_id),
                {f"{menu}.{form}": add_french_form_strings
                 for menu, item in enumerate(stored["modules"])
                 for form, _ in enumerate(item["forms"])},
            )(stored)
            app = operations.held_app(unit, app_id)
            menu = app.get_module(0)
            menu.media_image["fr"] = menu.media_image["en"]
            app.set_translations("en", {**app.translations.get("en", {}), key: address})
            app.save()
            stored.clear()
            stored.update(app.to_json())
            stored["build_profiles"] = {
                "french": profile_payload("French", ["fr"]),
                "english": profile_payload("English", ["en"]),
            }

        with formplayer_hq.serve(unit, document, app_id, change=profile_languages) as release:
            build = operations.held_app(unit, release.build_id)
            with build_seams(), unit.committing():
                french = offline_download(unit, build, "french")
                english = offline_download(unit, build, "english")
            french_icon = parse_app_strings(french["fr/app_strings.txt"].decode())[key]
            assert french_icon.startswith("jr://file/"), french_icon
            assert french[french_icon.removeprefix("jr://file/")]
            assert parse_app_strings(french["default/app_strings.txt"].decode())[key] == french_icon
            assert parse_app_strings(english["en/app_strings.txt"].decode())[key] == address
            assert parse_app_strings(english["default/app_strings.txt"].decode())[key] == address
            blobs = Blobs()
            installed = nav(
                release, blobs, label="french-packaged-icon", archive=observe.archive_bytes(french.items()), paths=[[]],
            )
            answer = blobs.get_json(installed["answer"])
            android_walk_evidence(answer)
            assert answer["install"] == "Installed", answer
            assert answer["signIn"].startswith("Success("), answer
            menu = answer["navs"][FIRST_MENU]["steps"][-1]["menu"]
            (visit,) = [item for item in menu["items"] if item["id"] == VISITS]
            assert visit["image"] == {"uri": french_icon, "held": True}, visit
