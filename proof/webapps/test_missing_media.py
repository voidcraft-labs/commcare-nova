"""What a worker sees in Web Apps of a media reference with no file, on each slot a worker can meet one on.

``targeted-missing-media``: a survey "Visit" in the menu "Visits", whose question ``remarks`` names an image and a
sound, whose select ``answer`` names a sound on its first choice, whose question ``photo`` names an image, and
whose menu names an icon and whose form a sound; and a case list "Patients" whose image column maps every status to
a picture, offering "Register" from another menu under an icon. Nova publishes each with its file. The release here
is of the app with its files taken away as an app made in CommCare HQ can hold them
(``proof.formplayer.apps.with_missing_media``): the question's image, the sound and the picture the menu, the list
and the Register action share lose their multimedia map entries, and the file of ``photo``'s image is deleted from
the project space while its entry stays. Formplayer's own walk of the build is replayed in the browser
(``proof.webapps.observe.replay``), every run of it, so the client shows the home screen, the menu, the form and the
list.

Contract: the client finds a file's address in the app's multimedia map (``formplayer/app.js``, the
``resourceMap`` reply), so a reference with no entry has none. A question's picture is laid out only where it has
one (``form_entry/multimedia.html``: ``visible: mediaSrc(...)``), and its sound is laid out by its path, entry or
not (``visible: caption_audio``), a player with nothing to play; a choice's media never reaches the client
(Formplayer's ``PromptToJson.parseSelect`` sends each choice's text alone); a menu's and a form's icon show
nothing without an address (``menus/views.js``: ``imageUrl`` is the reply's answer, a background image), and the
Register action is a button with its label alone (``case_list/list.html``). A list's image cell is an ``<img>``
whatever its value (``case_list/item.html``: ``src`` the reply's answer, which the template prints empty where
there is none, and ``alt`` the value's alternative text). HQ's build writes that text for every value an image
column maps, as a no-break space where the app gives none (``app_strings.py``, under ``supports_alt_text``, and
``commcare_translations.py::dumps``), and a value that maps to no picture has none (the column's alternative text
falls to ``''``). So a case whose status maps to the picture with no entry gets an ``<img>`` with no address and a
no-break space for its text, which the browser draws as its stand-in for a picture it cannot show, and a case
whose status maps to no picture an ``<img>`` with no address and no text, which it draws nothing for: the same
cell, its counterpart. A reference whose entry stays has an address, so the client lays out ``photo``'s picture
at it, and the file is gone: a broken picture.

Plausible failures: a missing file the client draws something for where Nova reads the reference as inert, or one
it draws nothing for where Nova refuses it; and a page that names no media at all, which ``photo``'s picture,
laid out at its address, rules out.
"""

from __future__ import annotations

import json

import pytest

from proof.formplayer import apps
from proof.webapps import hq as webapps_hq
from proof.webapps import observe, steps
from proof.webapps.session import Session

DOCUMENT = "targeted-missing-media"


def test_web_apps_shows_a_player_for_a_missing_sound_and_a_broken_picture_in_the_list_and_for_a_deleted_file(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from proof.formplayer.walk import Walk

    with webapps_hq.project(webapps_documents[DOCUMENT]) as project:
        with project.released(formplayer_runner, change=apps.with_missing_media(project)) as release:
            runs = Walk.of(release).run()["runs"]
            session = Session(release, editor_driver)
            made, _ = observe.replay(release.doc["name"], runs, session.home)
            replayed = session.run(made, deadline=180.0 + 2.0 * len(made))
    screens = replayed.screens
    evidence("screens", screens)
    assert replayed.page_errors == []

    # No screen names a file that lost its entry: no picture, player, icon or cell points at one.
    whole = json.dumps(screens)
    for name in apps.MISSING_MEDIA_UNMAPPED:
        assert name not in whole, name

    # The menus and the form rows show no image, the menu's icon among them.
    commands = [command for screen in screens for command in screen.get("commands", ())]
    assert {command["text"] for command in commands} >= {"Visits", "Patients", "Visit"}, commands
    assert all(command["image"] is None for command in commands), commands

    forms = [screen["form"] for screen in screens if screen.get("form", {}).get("title") == "Visit"]
    assert forms, f"The client never showed the survey Visit of {DOCUMENT}: {screens}"
    for form in forms:
        questions = {question["label"]: question for question in form["questions"]}
        # The question's picture is not laid out; its sound is, as a player with no address.
        assert questions["Remarks"]["media"] == [{"kind": "audio", "src": None}], questions["Remarks"]
        # The choice's sound never reaches the client.
        assert questions["Answer"]["media"] == [], questions["Answer"]
        # The picture whose file is gone is laid out at the address its entry gives.
        (picture,) = questions["Photo"]["media"]
        assert picture["kind"] == "img", picture
        assert picture["src"].startswith("/hq/multimedia/file/CommCareImage/"), picture
        assert picture["src"].endswith(f"/{apps.MISSING_MEDIA_DELETED}"), picture

    lists = [screen["list"] for screen in screens if screen.get("list") is not None]
    patients = [shown for shown in lists if [header["text"] for header in shown["headers"]] == ["Name", "Status"]]
    assert patients, f"The client never showed the case list Patients of {DOCUMENT}: {lists}"
    drawn = []
    for shown in patients:
        assert shown["rows"], shown
        for row in shown["rows"]:
            name, status = row["cells"]
            # The name cell holds no picture; the status cell holds one with no address, a case whose status maps
            # to the picture with no entry and a case whose status maps to none alike.
            assert name["image"] is None and "drawn" not in name, row
            assert status["image"] == "", row
            drawn.append(status["drawn"])
        # The Register action is offered by its label alone.
        assert "Register" in shown["actions"], shown["actions"]
    # The browser draws its stand-in for the picture with no entry, and nothing for a status that maps to none.
    assert set(drawn) == {True, False}, drawn


@pytest.mark.parametrize("resolution", ["trimmed-exact", "android-alias", "http", "https", "http-source-note"])
def test_generated_case_images_use_the_same_web_apps_resolution_in_rows_and_details(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, resolution,
):
    from dataclasses import replace

    from corehq.apps.app_manager import id_strings

    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe import casedata

    path = "jr://file/commcare/media/site/visit-status.png"
    network = "http://127.0.0.1:1/case-status.png"
    raw = {
        "trimmed-exact": f"\u00a0{path}\u00a0",
        "android-alias": "jr://media/site/visit-status.png",
        "http": f"\u00a0{network}\u00a0",
        "http-source-note": f"{network}\rsource note",
        "https": network.replace("http:", "https:"),
    }[resolution]
    document = webapps_documents[DOCUMENT]
    original = casedata.document_case_database(document)
    template = next(case for case in original.cases if case.case_type == "patient")
    database = replace(original, cases=(
        replace(template, case_id="active-status", name="Active status", properties=(("care_status", "active"),)),
    ))
    with webapps_hq.project(document) as project:
        def change(stored):
            app = operations.held_app(project.unit, project.app_id)
            visits, patients = app.get_module(0), app.get_module(2)
            app.multimedia_map[path] = app.multimedia_map[visits.media_image["en"]]
            visits.forms[0].media_image["en"] = path
            short = patients.case_details.short
            patients.case_details.long.columns = [type(column).wrap(column.to_json()) for column in short.columns]
            app.save()
            keys = []
            for detail_name in ("case_short", "case_long"):
                detail = short if detail_name == "case_short" else patients.case_details.long
                column = next(col for col in detail.get_columns() if col.field == "care_status")
                item = next(item for item in column.enum if "active" in item.key)
                keys.append(id_strings.detail_column_enum_variable(patients, detail_name, column, item.key_as_variable))
            assert len(set(keys)) == 2
            author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            _pages.save_ui_translations(author, project.app_id, {"en": dict.fromkeys(keys, raw)})
            saved = operations.held_app(project.unit, project.app_id)
            assert all(saved.translations["en"][key] == raw for key in keys)
            stored.clear()
            stored.update(saved.to_json())

        with project.released(formplayer_runner, change=change, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Missing media"), *steps.choose("Patients"),
                {"eval": "() => document.querySelector('#row-active-status img.module-icon')?.getAttribute('src')"},
                *steps.click("#row-active-status"),
                {"eval": "() => document.querySelector('#case-detail-modal.show img.module-icon')?.getAttribute('src')"},
            ], deadline=60)
    assert not run.page_errors and not run.dialogs, run
    row, detail = run.value(-4), run.value(-1)
    evidence("web-apps-case-image-resolution", {"raw": raw, "row": row, "detail": detail})
    assert row == detail and isinstance(row, str), (row, detail)
    if resolution == "trimmed-exact":
        assert row.startswith("/hq/multimedia/file/CommCareImage/") and row.endswith("/visit-status.png")
    else:
        assert row == (network if resolution in {"http", "http-source-note"} else "")


@pytest.mark.parametrize("scenario", ["ordinary", "orphan", "unmapped", "other-language", "same-language"])
def test_generated_navigation_icon_needs_a_file_in_the_web_apps_release(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, scenario
):
    image, icon, _ = apps.MISSING_MEDIA_UNMAPPED
    expected_name = icon if scenario == "ordinary" else image
    document = webapps_documents[DOCUMENT]
    with webapps_hq.project(document) as project:
        with project.released(
            formplayer_runner, change=apps.generated_menu_icon(project, scenario)
        ) as release:
            if scenario == "unmapped":
                assert release.doc["translations"]["en"]["modules.m0.icon"] == apps.UNMAPPED_GENERATED_ICON
            in_map = any(path.endswith("/" + expected_name) for path in release.doc["multimedia_map"])
            assert in_map == (scenario not in ("orphan", "unmapped"))
            run = Session(release, editor_driver).run([*steps.open_app("Missing media"), steps.SCREEN])

    evidence("screens", run.screens)
    assert not run.page_errors, run.page_errors
    (menu,) = run.screens
    (visit,) = [item for item in menu["commands"] if item["text"] == "Visits"]
    if scenario in ("orphan", "unmapped"):
        assert visit["image"] is None, visit
    else:
        assert visit["image"].endswith("/" + expected_name), visit



@pytest.mark.parametrize("nested", [False, True], ids=["top-level", "nested"])
def test_an_inactive_register_button_can_carry_an_active_menu_picture(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, nested,
):
    from base64 import b64decode
    from dataclasses import replace

    from corehq import privileges
    from lxml import etree

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_media_upload, nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    document = webapps_documents["hq-case-lists"]
    ordinary = "jr://file/commcare/image/main-menu.png"
    carried = "jr://file/commcare/image/register-only.png"
    key = "modules.m0.icon"

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, document.id, operation=state.operation, driver=editor_driver)
        ops.set_json(author, app_id, "/cloudcare_enabled", True)
        app = operations.held_app(state, app_id)
        registration = app.get_module(0).get_form(0).unique_id
        _pages.upload_picture(author, app_id, ordinary)
        _pages.upload_picture(author, app_id, carried)
        _pages.save_module_attributes(author, app_id, 0, [("media_image", ordinary)], "main menu image")
        _pages.save_module_attributes(
            author, app_id, 1, [
                ("case_list_form_id", registration),
                ("case_list_form_label", "Register a patient"),
                ("case_list_post_form_workflow", "default"),
                ("case_list_form_media_image", carried),
                ("case_list_form_use_default_image_for_all", "true"),
            ],
            "assign a registration form and choose its picture",
        )
        display_only = [("put_in_root", "true")]
        if nested:
            display_only.append(("root_module_id", app.get_module(0).unique_id))
        _pages.save_module_attributes(author, app_id, 1, display_only, "Display Only Forms")
        _pages.save_ui_translations(author, app_id, {"en": {key: carried}})

        def identities(held):
            return [(m.unique_id, [(f.unique_id, f.xmlns) for f in m.forms]) for m in held.modules]

        original = identities(operations.held_app(state, app_id))

        def worker(stage):
            held = operations.held_app(state, app_id)
            hidden = held.get_module(1)
            assert hidden.put_in_root and hidden.case_list_form.form_id == registration
            assert hidden.case_list_form.media_image["en"] == carried
            assert carried in held.all_media_paths(lang="en")
            media = etree.fromstring(held.create_media_suite())
            assert any(uri.endswith("/register-only.png") for uri in media.xpath("//location/text()"))
            with project.released(formplayer_runner, label=f"dormant-register-{stage}") as release:
                assert carried in release.doc["multimedia_map"]
                assert release.doc["translations"]["en"][key] == carried
                label = held.get_module(0).name["en"]
                run = Session(release, editor_driver).run([
                    *steps.open_app(held.name), steps.SCREEN,
                    {"call": "webapps/menu-picture", "arg": {"label": label}},
                ])
                [menu] = run.screens
                [active] = [item for item in menu["commands"] if item["text"] == label]
                dimensions = run.value(-1)
                assert dimensions["width"] and dimensions["height"], dimensions
                assert active["image"].endswith("/register-only.png"), active
                assert not run.page_errors, run.page_errors
                evidence(f"dormant-register-media-{stage}", {"active": active, "picture": dimensions, "menus": menu["commands"]})

        worker("source")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("dormant-register-media-source-reader"):
                credential = operations.seed_api_user(state, READER, mobile_access=True)

        def read_source():
            with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                responses = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(responses, data, media, registry.base(document.id), claims="full")

        source = read_source()
        evidence("dormant-register-media-reader-source", source)
        request = {
            "id": "dormant-registration-packaging", "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        [published] = retain.run_bundle([{
            **request,
            "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [
                {"kind": "setAppName", "name": "Patient registration and follow-up"},
            ]},
        }])
        assert published["kind"] == "read", published.get("findings")
        doc = published["application"]
        with author.step("publish-dormant-register-media"):
            uploaded = operations.apply_upload(state, nova_shaped_upload(doc, doc["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        with hq_redis.shared(None), state.committing():
            for archive in published.get("mediaUploadZips", []):
                applied = operations.apply_media_upload(state, app_id, nova_shaped_media_upload(b64decode(archive)))
                assert applied.status == 200 and applied.response["success"], applied
                assert applied.processing["complete"] and not applied.processing["unmatched_files"], applied.processing

        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.saved and not saved.page_errors, saved
        reopened = operations.held_app(state, app_id)
        assert reopened.name == "Patient registration and follow-up"
        assert identities(reopened) == original
        worker("reopened")
        [baseline] = retain.run_bundle([{**request, "input": read_source()}])
        assert baseline["kind"] == "read", baseline.get("findings")
        expected = {
            key: value for key, value in baseline["held"][0]["found"].items()
            if key not in {"fieldParent", "refIndex"}
        }
        _pages.save_module_attributes(author, app_id, 0, [("name", "New patients")], "rename the active menu")
        [later] = retain.run_bundle([{**request, "input": read_source(), "expected": expected, "reviewChanges": True}])
        assert later["kind"] == "read" and later["review"]["kind"] == "changes", later
        target = later["review"]["target"]
        active = target["modules"][target["moduleOrder"][0]]
        carrier = target["modules"][target["moduleOrder"][1]]
        assert active["name"] == "New patients"
        assert carrier["dormantRegistrationMedia"]["filesByCode"]["en"]["icon"]
        evidence("dormant-register-media-later-review", later["review"])


@pytest.mark.parametrize(
    "scheme,ordinary_missing,spaces",
    [("http", False, False), ("https", False, False), ("http", True, True)],
)
def test_generated_navigation_icon_uses_web_apps_resource_resolution(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, scheme, ordinary_missing, spaces,
):
    from urllib.parse import unquote

    from proof.hq import operations

    editor_driver.start()
    origin = editor_driver.ready["origin"]
    assert origin.startswith("http://")
    document = webapps_documents[DOCUMENT]
    key = "modules.m0.icon"
    _, icon_name, _ = apps.MISSING_MEDIA_UNMAPPED
    address = None

    with webapps_hq.project(document) as project:
        def change(stored):
            nonlocal address
            ordinary = stored["modules"][0]["media_image"]["en"]
            assert ordinary.endswith(f"/{icon_name}")
            media = stored["multimedia_map"][ordinary]
            name = "Clinic icon.png" if spaces else icon_name
            address = f"{scheme}://{origin.removeprefix('http://')}/hq/multimedia/file/{media['media_type']}/{media['multimedia_id']}/{name}"
            app = operations.held_app(project.unit, project.app_id)
            if ordinary_missing:
                app.get_module(0).media_image["en"] = apps.UNMAPPED_GENERATED_ICON
                app.get_module(0).get_form(0).media_image["en"] = ordinary
            app.set_translations("en", {**app.translations.get("en", {}), key: address})
            app.save()
            stored.clear()
            stored.update(app.to_json())

        with project.released(formplayer_runner, change=change) as release:
            assert release.doc["translations"]["en"][key] == address
            run = Session(release, editor_driver).run([*steps.open_app("Missing media"), steps.SCREEN])

    evidence("screens", run.screens)
    assert not run.page_errors, run.page_errors
    (menu,) = run.screens
    (visit,) = [item for item in menu["commands"] if item["text"] == "Visits"]
    if scheme == "http":
        assert unquote(visit["image"]) == address, visit
    else:
        assert visit["image"] is None, visit


@pytest.mark.parametrize("address", [
    "not-an-installation-file", "/hq/multimedia/file/missing.png", "jr://unmapped/icon.png",
], ids=["bare-name", "root-relative", "unknown-mount"])
def test_hq_saves_a_generated_icon_address_web_apps_cannot_resolve(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, address,
):
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    key = "modules.m0.icon"
    document = webapps_documents[DOCUMENT]
    with webapps_hq.project(document) as project:
        def change(stored):
            author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            _pages.save_ui_translations(author, project.app_id, {"en": {key: address}})
            saved = operations.held_app(project.unit, project.app_id)
            assert saved.translations["en"][key] == address
            stored.clear()
            stored.update(saved.to_json())

        with project.released(formplayer_runner, change=change) as release:
            assert release.doc["translations"]["en"][key] == address
            run = Session(release, editor_driver).run([*steps.open_app("Missing media"), steps.SCREEN])

    evidence("unresolved-generated-icon", {"address": address, "screens": run.screens})
    assert not run.page_errors, run.page_errors
    (menu,) = run.screens
    (visit,) = [item for item in menu["commands"] if item["text"] == "Visits"]
    assert visit["image"] is None, visit


@pytest.mark.parametrize(("address", "packaged"), [
    ("jr://media/site/menu.png", True),
    ("jr://media/site/menu.png", False),
    ("jr://asset/site/menu.png", False),
    ("jr://archive/unused-root/site/menu.png", False),
], ids=["media-with-file", "media-without-file", "apk", "archive"])
def test_translated_menu_icon_reference_mount_in_web_apps(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, address, packaged,
):
    document = webapps_documents[DOCUMENT]
    with webapps_hq.project(document) as project, project.released(
        formplayer_runner, change=apps.translated_menu_icon_mount(project, address, package_media_file=packaged),
    ) as release:
        assert release.doc["translations"]["en"]["modules.m0.icon"] == address
        run = Session(release, editor_driver).run([*steps.open_app("Missing media"), steps.SCREEN])
    evidence("icon-mount", {"address": address, "packaged": packaged, "screens": run.screens})
    assert not run.page_errors, run.page_errors
    [menu] = run.screens
    [item] = [item for item in menu["commands"] if item["text"] == "Visits"]
    assert item["image"] is None, item


@pytest.mark.parametrize("scenario", ["unmapped", "locale-whitespace", "android-path-alias", "source-note"])
def test_hq_authored_icon_address_survives_a_nova_edit_and_hq_reopening(
    hq, formplayer_runner, editor_driver, evidence, scenario,
):
    from dataclasses import replace
    from urllib.parse import unquote

    from proof.core.artifacts import TEMPLATE_RESTORE
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.new_app import registration_source
    from proof.observe import casedata

    name = "Menu icon translations"
    key = "modules.m0.icon"
    ordinary = "jr://file/commcare/image/ordinary.png"
    original = registry.base("hq-new-app")
    base = replace(original, configuration=replace(original.configuration, privileges={"CLOUDCARE"}))
    database = casedata.database_of_restore(TEMPLATE_RESTORE.read_bytes())

    with hq_check(base.configuration) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        _pages.rename_app(author, app_id, name)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="About this app")
        ops.upload_form_source(author, app_id, 1, 0, registration_source, "survey question")
        _pages.attach_media(author, app_id, ordinary)
        _pages.save_menu_media(author, app_id, 0, image=ordinary)
        external = None
        if scenario == "source-note":
            editor_driver.start()
            origin = editor_driver.ready["origin"]
            media = operations.held_app(state, app_id).multimedia_map[ordinary]
            external = f"{origin}/hq/multimedia/file/{media.media_type}/{media.multimedia_id}/ordinary.png"
        address = {
            "unmapped": "jr://unmapped/field-team.png",
            "locale-whitespace": ordinary + " ",
            "android-path-alias": ordinary.replace("/ordinary.png", "/../image/ordinary.png"),
            "source-note": f"{external}\rsource note",
        }[scenario]
        _pages.save_ui_translations(author, app_id, {"en": {key: address}})
        module_name = operations.held_app(state, app_id).get_module(0).default_name()

        def check(stage):
            app = operations.held_app(state, app_id)
            assert app.translations["en"][key] == address
            assert app.get_module(0).media_image["en"] == ordinary
            assert ordinary in app.multimedia_map and address not in app.multimedia_map
            with formplayer_hq.serve(state, None, app_id, runner=formplayer_runner, database=database) as release:
                run = Session(release, editor_driver).run([*steps.open_app(name), steps.SCREEN])
            evidence(f"unresolved-icon-journey-{stage}", {
                "address": address, "screens": run.screens, "errors": run.page_errors,
            })
            assert not run.page_errors, run.page_errors
            (menu,) = run.screens
            (command,) = [row for row in menu["commands"] if row["text"] == module_name]
            if scenario == "locale-whitespace":
                assert command["image"].endswith("/ordinary.png"), command
            elif scenario == "source-note":
                assert unquote(command["image"]) == external, command
            else:
                assert command["image"] is None, command

        check("source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/full_name", f"navigation-icon-{scenario}",
            capture_source=lambda source: evidence("unresolved-icon-journey-reader-source", source),
        )
        check("reopened")
        later_review()


@pytest.mark.parametrize("nested", [False, True], ids=["root", "inside-menu"])
@pytest.mark.parametrize("workflow", ["case_list", "default"], ids=["back", "new-case"])
def test_a_display_only_forms_tile_still_offers_its_registration_action(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, nested, workflow,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq.apps.app_manager.models import DetailColumn
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix import registry
    from proof.observe import casedata

    document = webapps_documents["hq-case-lists"]
    base = registry.base(document.id)
    database = casedata.document_case_database(document)
    pane = "Follow up from above"
    action = "Register from this tile"
    new_name = "New patient from a tile"
    revised = "Patient’s name for follow-up"

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, document.id, operation=state.operation, driver=editor_driver)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        main, host = app.get_module(0), app.get_module(1)
        registration = main.get_form(0)
        follow_up = host.get_form(0)
        follow_up.name["en"] = pane
        host.case_details.short.case_tile_template = "custom"
        host.case_details.short.columns = [DetailColumn.wrap({
            "model": "case", "field": "name", "format": "plain", "header": {"en": "Patient"},
            "grid_x": 0, "grid_y": 0, "width": 6, "height": 1,
            "horizontal_align": "left", "vertical_align": "start", "font_size": "medium",
        })]
        app.save()
        stock_list = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, host.unique_id)
        assert stock_list.save and stock_list.save.status == 200 and not stock_list.refused, stock_list
        _pages.save_module_attributes(author, app_id, 1, [
            ("case_list_form_id", registration.unique_id),
            ("case_list_form_label", action),
            ("case_list_post_form_workflow", workflow),
        ], "Choose a registration action on the tiled patient list")
        display = [("put_in_root", "true")]
        if nested:
            display.append(("root_module_id", main.unique_id))
        _pages.save_module_attributes(author, app_id, 1, display, "Display Only Forms")

        def stock_list_keeps_action():
            stock = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, host.unique_id)
            assert stock.save and stock.save.status == 200 and not stock.refused, stock
            held = operations.held_app(state, app_id).get_module_by_unique_id(host.unique_id)
            assert held.put_in_root and held.case_list_form.form_id == registration.unique_id
            assert held.case_list_form.post_form_workflow == workflow
            assert held.case_details.short.case_tile_template == "custom"

        def worker(stage):
            with project.released(formplayer_runner, database=database, label=f"pulled-up-tile-register-{stage}") as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                [entry] = suite.xpath("//entry[command/@id='m1-f0']")
                [detail_id] = entry.xpath(".//datum/@detail-select")
                [detail] = suite.xpath("//detail[@id=$detail]", detail=detail_id)
                [button] = detail.xpath(".//action[.//locale[@id='case_list_form.m1']]")
                [return_to] = button.xpath(".//datum[@id='return_to']/@value")
                assert return_to == ("'m0'" if nested else "'root'"), return_to
                path = [*steps.open_app(app.name)]
                if nested:
                    path.extend(steps.choose(main.name["en"]))
                with release.run(f"register-and-submit-{stage}"):
                    run = Session(release, editor_driver)._run([
                        *path, *steps.choose(pane), *steps.arrive(any_screen=True), steps.SCREEN,
                        *steps.list_action(action), *steps.arrive(form=True), steps.SCREEN,
                        *steps.answer("0", new_name), *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    evidence(f"display-only-tile-register-{stage}", {
                        "nested": nested, "return_to": return_to, "detail": detail_id,
                        "screens": run.screens, "errors": run.page_errors, "dialog": run.dialogs,
                    })
                    assert not run.page_errors and not run.dialogs, run
                    assert run.screens[0].get("list") is not None, run.screens
                    assert run.screens[1].get("form") is not None, run.screens
                    if stage == "nova-reopened":
                        assert any(
                            question["label"] == revised or
                            question["label"] == f"{revised} A response is required for this question."
                            for question in run.screens[1]["form"]["questions"]
                        ), run.screens[1]
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    [case_id] = xml.xpath("//*[local-name()='case'][*[local-name()='create']]/@case_id")
                    saved = CommCareCase.objects.get_case(case_id, state.domain)
                    assert (saved.name, saved.type) == (new_name, "patient")
                    landed = run.screens[-1]
                    assert landed["route"]["selections"] == (["0"] if nested else []), landed
                    assert pane in [command["text"] for command in landed["commands"]], landed
                    return landed

        stock_list_keeps_action()
        original_landing = worker("hq-source")
        question_path = registration.actions.open_case.name_update.question_path
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, question_path, f"pulled-up-tile-register-{nested}-{workflow}",
            capture_source=lambda source: evidence("display-only-tile-register-source", source),
            first_edit=(revised, {"label": {"parts": [{"kind": "text", "text": revised}]}}),
        )
        stock_list_keeps_action()
        published_landing = worker("nova-reopened")
        assert [row["text"] for row in original_landing.get("commands", [])] == [
            row["text"] for row in published_landing.get("commands", [])
        ]
        later_review()


@pytest.mark.parametrize(
    "name", ["Followup Form", "Survey", "Browse patients", "Register"],
    ids=["case-form", "survey", "standalone-list", "moved-registration"],
)
@pytest.mark.parametrize("layout", ["row", "tile"])
def test_hq_keeps_registration_after_adding_a_survey_to_the_host(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, name, layout,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe import casedata

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    action = "Register from this mixed menu"
    revised = "Name of the patient being registered"
    patient = "Patient registered beside a survey"

    def survey(title):
        form = XFormBuilder(title)
        form.new_question("note", "Survey notes", "string")
        return form.tostring(xml_declaration=True).decode()

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, document.id, operation=state.operation, driver=editor_driver)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        host = app.get_module(1)
        registration = app.get_module(0).get_form(0)
        app.save()
        _pages.save_module_attributes(author, app_id, 1, [
            ("case_list_form_id", registration.unique_id),
            ("case_list_form_label", action),
            ("case_list_post_form_workflow", "case_list"),
        ], "Choose Register before adding a survey")
        _pages.new_form(author, app_id, 1)
        _pages.save_form_attributes(author, app_id, 1, 1, [("name", "Survey")], "Name the survey")
        ops.upload_form_source(author, app_id, 1, 1, survey, "Add one Survey question")
        ops.builder_save(author, app_id, 1, 1)
        if name == "Browse patients":
            _pages.save_module_attributes(author, app_id, 1, [
                ("case_list-show", "true"), ("case_list-label", name),
            ], "Give the worker a separate case list")
            _pages.delete_form(author, app_id, 1, 0)
        elif name == "Register":
            from urllib.parse import urlencode

            with author.step("Move the selected Register form into its case list menu"):
                ops.post(author, "rearrange", [app_id, "forms"], urlencode([
                    ("from", "0"), ("to", "2"), ("ajax", "true"),
                    ("from_module_uid", app.get_module(0).unique_id),
                    ("to_module_uid", host.unique_id),
                ]).encode(), ops.FORM_CONTENT_TYPE, "the form move")
        app = operations.held_app(state, app_id)
        host = app.get_module(1)
        if name == "Register":
            assert host.get_form(2).unique_id == registration.unique_id
        if layout == "tile":
            short = host.case_details.short
            short.case_tile_template = "custom"
            for index, column in enumerate(short.columns):
                column.grid_x, column.grid_y = 0, index
                column.width, column.height = 6, 1
                column.horizontal_align, column.vertical_align, column.font_size = "left", "start", "medium"
            app.save()
        stock = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, host.unique_id)
        assert stock.save and stock.save.status == 200 and not stock.refused, stock
        assert operations.held_app(state, app_id).get_module(1).case_list_form.form_id == registration.unique_id
        def worker(stage):
            with project.released(formplayer_runner, database=database, label=f"register-in-mixed-menu-{stage}") as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                case_list = name != "Survey"
                if name == "Browse patients":
                    [detail_id] = suite.xpath("//entry[command/@id='m1-case-list']//datum/@detail-select")
                else:
                    [detail_id] = suite.xpath("//entry[command/@id='m1-f0']//datum/@detail-select")
                assert suite.xpath(
                    "//detail[@id=$detail]//locale[@id='case_list_form.m1']", detail=detail_id,
                )
                path = [
                    *steps.open_app(app.name), *steps.choose(host.name["en"]),
                    *steps.choose("Followup Form" if name == "Register" else name),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ]
                if case_list:
                    path.extend([*steps.list_action(action), *steps.arrive(form=True), steps.SCREEN])
                if name == "Register":
                    path.extend([*steps.answer("0", patient), *steps.submit_and_land(), steps.SCREEN])
                with release.run(f"mixed-register-{stage}"):
                    run = Session(release, editor_driver)._run(path, release.acting, deadline=60)
                    evidence(f"registration-with-case-form-and-survey-{stage}", {"screens": run.screens, "dialog": run.dialogs})
                    assert not run.page_errors and not run.dialogs, run
                    title = registration.name["en"] if case_list else "Survey"
                    assert run.screens[1 if case_list else 0]["form"]["title"] == title, run.screens
                    if case_list:
                        assert run.screens[0].get("list") is not None, run.screens
                    if stage == "nova-reopened":
                        assert any(
                            question["label"] in (revised, f"{revised} A response is required for this question.")
                            for question in run.screens[1]["form"]["questions"]
                        ), run.screens[1]
                    if name == "Register":
                        [submission] = release.hq.submissions
                        xml = etree.fromstring(submission.instance)
                        [case_id] = xml.xpath("//*[local-name()='case'][*[local-name()='create']]/@case_id")
                        saved = CommCareCase.objects.get_case(case_id, state.domain)
                        assert (saved.name, saved.type) == (patient, "patient")
                        assert run.screens[-1]["route"]["selections"] == ["1"], run.screens[-1]

        worker("hq-source")
        if name == "Register":
            later_review = republish_linked_form(
                author, registry.base(document.id), app_id, 1, 2,
                registration.actions.open_case.name_update.question_path, f"register-in-own-menu-{layout}",
                capture_source=lambda source: evidence("registration-in-own-menu-source", source),
                first_edit=(revised, {"label": {"parts": [{"kind": "text", "text": revised}]}}),
            )
            stock = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, host.unique_id)
            assert stock.save and stock.save.status == 200 and not stock.refused, stock
            assert operations.held_app(state, app_id).get_module(1).case_list_form.form_id == registration.unique_id
            worker("nova-reopened")
            later_review()


@pytest.mark.parametrize("active_workflow", ["case_list", "default"], ids=["active-back", "active-new-case"])
def test_hq_registration_return_can_match_a_hidden_row_button(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, active_workflow,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.editors import pages
    from proof.hq import operations
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe import casedata
    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    action = "Register from the active row list"
    revised = "Name of the patient"
    new_name = "Patient after a shared return"
    other_workflow = "default" if active_workflow == "case_list" else "case_list"

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, document.id, operation=state.operation, driver=editor_driver)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        active = app.get_module(1)
        hidden = app.get_module(2)
        register = app.get_module(0).get_form(0)
        app.save()
        for index, label, workflow in ((1, action, active_workflow), (2, "A hidden button", other_workflow)):
            _pages.save_module_attributes(author, app_id, index, [
                ("case_list_form_id", register.unique_id),
                ("case_list_form_label", label),
                ("case_list_post_form_workflow", workflow),
            ], "Choose Register and where to return")
        _pages.save_module_attributes(author, app_id, 2, [
            ("put_in_root", "true"), ("root_module_id", active.unique_id),
        ], "Move these forms into the active menu")

        def stock_list_keeps_both_returns():
            for module in (active, hidden):
                stock = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module.unique_id)
                assert stock.save and stock.save.status == 200 and not stock.refused, stock
            saved = operations.held_app(state, app_id)
            for index, workflow in ((1, active_workflow), (2, other_workflow)):
                settings = saved.get_module(index).case_list_form
                assert (settings.form_id, settings.post_form_workflow) == (register.unique_id, workflow)

        def worker(stage):
            with project.released(formplayer_runner, database=database, label=f"shared-list-registration-return-{stage}") as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                assert suite.xpath("//detail[@id='m1_case_short']//locale[@id='case_list_form.m1']")
                assert not suite.xpath("//detail[@id='m2_case_short']//locale[@id='case_list_form.m2']")
                [entry] = suite.xpath("//entry[command/@id='m0-f0']")
                frames = [frame for frame in entry.xpath("stack/create") if "return_to" in frame.get("if", "")]
                assert len(frames) == 3, etree.tostring(entry)
                assert all("'m1'" in frame.get("if", "") for frame in frames)
                with release.run("active-row-button-with-shared-return"):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(active.name["en"]),
                        *steps.arrive(any_screen=True), steps.SCREEN,
                        *steps.list_action(action), *steps.arrive(form=True), steps.SCREEN,
                        *steps.answer("0", new_name), *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    evidence(f"shared-registration-return-through-hidden-button-{stage}", {
                        "screens": run.screens, "dialog": run.dialogs,
                        "guards": [frame.get("if") for frame in frames],
                    })
                    assert not run.page_errors and not run.dialogs, run
                    assert run.screens[0].get("list") is not None, run.screens
                    if stage == "nova-reopened":
                        assert any(
                            question["label"] in (revised, f"{revised} A response is required for this question.")
                            for question in run.screens[1]["form"]["questions"]
                        ), run.screens[1]
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    [case_id] = xml.xpath("//*[local-name()='case'][*[local-name()='create']]/@case_id")
                    assert CommCareCase.objects.get_case(case_id, state.domain).name == new_name
                    landed = run.screens[-1]
                    if other_workflow == "default":
                        assert landed["route"]["selections"] == ["1", case_id], landed
                        assert landed["breadcrumbs"][-1] == new_name, landed
                        assert len(landed["commands"]) == 2
                    else:
                        assert landed["route"]["selections"] == ["1"], landed
                        assert f"row-{case_id}" in [row["id"] for row in landed["list"]["rows"]]

        stock_list_keeps_both_returns()
        worker("hq-source")
        later_review = republish_linked_form(
            author, registry.base(document.id), app_id, 0, 0,
            register.actions.open_case.name_update.question_path, f"shared-register-return-{active_workflow}",
            capture_source=lambda source: evidence("shared-registration-return-source", source),
            first_edit=(revised, {"label": {"parts": [{"kind": "text", "text": revised}]}}),
        )
        stock_list_keeps_both_returns()
        worker("nova-reopened")
        later_review()


@pytest.mark.parametrize("moved_source", [False, True], ids=["source-in-place", "source-moved-in-hq"])
def test_shadow_tile_with_pulled_up_forms_keeps_register(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, moved_source,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq import toggles
    from corehq.apps.app_manager.models import DetailColumn, ShadowModule
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe import casedata

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    action = "Register from the shortcut"
    label = "Follow up through the shortcut"
    revised = "Name for the shortcut visit"
    patient = "Patient added through the shortcut"

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, registry.base(document.id).id, operation=state.operation, driver=editor_driver)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        primary, source, other = (app.get_module(index) for index in range(3))
        register = primary.get_form(0)
        source.get_form(0).name["en"] = label
        shortcut = app.add_module(ShadowModule.new_module("Follow-up shortcut", "en"))
        shortcut.shadow_module_version = 2
        shortcut.case_details.short.case_tile_template = "custom"
        shortcut.case_details.short.columns = [DetailColumn.wrap({
            "model": "case", "field": "name", "format": "plain", "header": {"en": "Patient"},
            "grid_x": 0, "grid_y": 0, "width": 6, "height": 1,
            "horizontal_align": "left", "vertical_align": "start", "font_size": "medium",
        })]
        app.save()
        app.ensure_module_unique_ids(should_save=True)
        shortcut_id = shortcut.unique_id
        _pages.save_module_attributes(author, app_id, source.id, [
            ("root_module_id", primary.unique_id),
        ], "Place the source under Patients")
        current = operations.held_app(state, app_id)
        _pages.save_module_attributes(author, app_id, current.get_module_by_unique_id(shortcut_id).id, [
            ("source_module_id", source.unique_id),
        ], "Choose the source menu of this shortcut")
        shortcut = operations.held_app(state, app_id).get_module_by_unique_id(shortcut_id)
        assert shortcut.case_type == "patient" and shortcut.root_module_id == primary.unique_id
        stock = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, shortcut.unique_id)
        assert stock.save and stock.save.status == 200 and not stock.refused, stock
        _pages.save_module_attributes(author, app_id, shortcut.id, [
            ("case_list_form_id", register.unique_id),
            ("case_list_form_label", action),
            ("case_list_post_form_workflow", "case_list"),
        ], "Choose registration on the shortcut's inherited case type")
        _pages.save_module_attributes(author, app_id, shortcut.id, [
            ("put_in_root", "true"),
        ], "Display Only Forms on the shortcut")
        shortcut = operations.held_app(state, app_id).get_module_by_unique_id(shortcut_id)
        assert shortcut.put_in_root and shortcut.case_list_form.form_id == register.unique_id
        if moved_source:
            assert not toggles.LEGACY_CHILD_MODULES.enabled(state.domain)
            current = operations.held_app(state, app_id)
            _pages.save_module_attributes(author, app_id, current.get_module_by_unique_id(source.unique_id).id, [
                ("root_module_id", other.unique_id),
            ], "Move the source again after creating the shortcut")
            current = operations.held_app(state, app_id)
            assert current.get_module_by_unique_id(source.unique_id).root_module_id == other.unique_id
            assert current.get_module_by_unique_id(shortcut_id).root_module_id == primary.unique_id

        def worker(stage):
            with project.released(formplayer_runner, database=database, label=f"shadow-tile-register-{stage}") as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                shortcut_index = operations.held_app(state, app_id).get_module_by_unique_id(shortcut_id).id
                [button] = suite.xpath("//detail[@id=$detail]//action[.//locale[@id=$label]]",
                                       detail=f"m{shortcut_index}_case_short", label=f"case_list_form.m{shortcut_index}")
                assert button.xpath(".//datum[@id='return_to']/@value") == ["'m0'"]
                with release.run(f"register-through-shortcut-{stage}"):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(primary.name["en"]), *steps.choose(label),
                        *steps.arrive(any_screen=True), steps.SCREEN, *steps.list_action(action),
                        *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", patient),
                        *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    evidence(f"shadow-tile-register-{stage}", {"screens": run.screens, "dialogs": run.dialogs})
                    assert not run.page_errors and not run.dialogs, run
                    assert run.screens[0].get("list") is not None, run.screens
                    assert run.screens[1]["form"]["title"] == register.name["en"], run.screens
                    if stage == "nova-reopened":
                        assert any(
                            question["label"] in (revised, f"{revised} A response is required for this question.")
                            for question in run.screens[1]["form"]["questions"]
                        ), run.screens[1]
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    [case_id] = xml.xpath("//*[local-name()='case'][*[local-name()='create']]/@case_id")
                    created = CommCareCase.objects.get_case(case_id, state.domain)
                    assert (created.name, created.type) == (patient, "patient")
                    landed = run.screens[-1]
                    assert landed["route"]["selections"] == ["0"], landed
                    assert label in [command["text"] for command in landed["commands"]], landed

        worker("hq-source")
        later_review = republish_linked_form(
            author, registry.base(document.id), app_id, 0, 0,
            register.actions.open_case.name_update.question_path, "register-through-shortcut",
            capture_source=lambda source: evidence("shadow-tile-register-source", source),
            first_edit=(revised, {"label": {"parts": [{"kind": "text", "text": revised}]}}),
        )
        stock = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, shortcut.unique_id)
        assert stock.save and stock.save.status == 200 and not stock.refused, stock
        shortcut = operations.held_app(state, app_id).get_module_by_unique_id(shortcut.unique_id)
        assert shortcut.case_type == "patient" and shortcut.case_list_form.form_id == register.unique_id
        menu_settings = pages.fresh_section_save(editor_driver, state, pages.MODULE_SETTINGS, app_id, shortcut.unique_id)
        assert menu_settings.save and menu_settings.save.status == 200 and not menu_settings.refused, menu_settings
        shortcut = operations.held_app(state, app_id).get_module_by_unique_id(shortcut.unique_id)
        assert shortcut.root_module_id == primary.unique_id
        assert shortcut.source_module_id == source.unique_id
        reopened = operations.held_app(state, app_id)
        assert reopened.get_module_by_unique_id(source.unique_id).root_module_id == (
            other.unique_id if moved_source else primary.unique_id
        )
        worker("nova-reopened")
        later_review()


def test_shortcut_with_no_saved_parent_follows_its_moved_source_in_the_worker_menu(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq import toggles
    from corehq.apps.app_manager.models import ShadowModule
    from lxml import etree

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe import casedata

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    shortcut_name = "Shortcut beside the moved visits"
    revised = "Patient’s name before a visit"

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        assert not toggles.LEGACY_CHILD_MODULES.enabled(unit.domain)
        base = registry.base(document.id)
        author = Authoring(unit, {}, base.id, operation=unit.operation, driver=editor_driver)
        app = operations.held_app(unit, app_id)
        app.cloudcare_enabled = True
        parent, source = (app.get_module(index) for index in range(2))
        shortcut = app.add_module(ShadowModule.new_module(shortcut_name, "en"))
        shortcut.shadow_module_version = 2
        shortcut.case_details = source.case_details
        app.save()
        app.ensure_module_unique_ids(should_save=True)
        shortcut_id, parent_id, source_id = shortcut.unique_id, parent.unique_id, source.unique_id
        _pages.save_module_attributes(author, app_id, shortcut.id, [
            ("source_module_id", source_id),
        ], "Choose a form source that starts at the top level")
        _pages.save_module_attributes(author, app_id, source.id, [
            ("root_module_id", parent_id),
        ], "Move the source below Patients after making the shortcut")

        def holds_saved_parents():
            current = operations.held_app(unit, app_id)
            shortcut = current.get_module_by_unique_id(shortcut_id)
            assert not shortcut.put_in_root and not shortcut.root_module_id
            assert shortcut.source_module_id == source_id
            assert current.get_module_by_unique_id(source_id).root_module_id == parent_id
            return current

        def worker(stage):
            current = holds_saved_parents()
            ours = current.get_module_by_unique_id(shortcut_id)
            owner = current.get_module_by_unique_id(parent_id)
            with project.released(formplayer_runner, database=database, label=f"fallback-shortcut-{stage}") as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                [menu] = suite.xpath("//menu[@id=$id]", id=f"m{ours.id}")
                assert menu.get("root") == f"m{owner.id}"
                with release.run(f"fallback-shortcut-{stage}"):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(parent.name["en"]), steps.SCREEN,
                        *steps.choose(shortcut_name), *steps.arrive(any_screen=True), steps.SCREEN,
                    ], release.acting, deadline=60)
                    evidence(f"fallback-shortcut-{stage}", {"screens": run.screens, "dialogs": run.dialogs})
                    assert not run.page_errors and not run.dialogs, run
                    assert shortcut_name in [command["text"] for command in run.screens[0]["commands"]]
                    assert run.screens[-1].get("list") is not None, run.screens[-1]

        worker("hq-source")
        kept = operations.held_app(unit, app_id).get_module_by_unique_id(parent_id).get_form(0)
        path = kept.actions.open_case.name_update.question_path
        later = republish_linked_form(
            author, base, app_id, 0, 0, path, "unplaced-shortcut-moved-source",
            capture_source=lambda source: evidence("fallback-shortcut-source", source),
            first_edit=(revised, {"label": {"parts": [{"kind": "text", "text": revised}]}}),
        )
        saved = pages.fresh_section_save(editor_driver, unit, pages.MODULE_SETTINGS, app_id, shortcut_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        worker("nova-reopened")
        later()


def test_the_first_visible_menu_contribution_places_and_decorates_the_parent_on_home(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from lxml import etree

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe import casedata

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    labels = ("Early visits", "Supply notes", "Patient guidance")
    icon = "jr://file/commcare/image/early-visits.png"
    worker_edit = "Visit message"
    changed_label = "Updated visit message"

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, registry.base(document.id).id, operation=unit.operation, driver=editor_driver)
        _pages.turn_web_apps_on(author, app_id)
        initial = operations.held_app(unit, app_id)
        start = len(initial.modules)
        for index, label in enumerate(labels, start=start):
            _pages.new_survey_module(author, app_id, name=label)
            def source(title):
                form = XFormBuilder(title)
                form.new_question("message", worker_edit, "string")
                return form.tostring(xml_declaration=True).decode()

            ops.upload_form_source(author, app_id, index, 0, source, f"Add the {label} question")
            _pages.save_form_attributes(author, app_id, index, 0, [("name", label)], f"Name the {label} command")
        current = operations.held_app(unit, app_id)
        child, ordinary, parent = (current.get_module(i) for i in range(start, start + 3))
        _pages.save_module_attributes(author, app_id, child.id, [
            ("root_module_id", parent.unique_id),
        ], "Place Early visits under Patient guidance")
        _pages.save_module_attributes(author, app_id, child.id, [
            ("put_in_root", "true"),
        ], "Show only Early visits forms in its parent")
        _pages.attach_media(author, app_id, icon)
        _pages.save_menu_media(author, app_id, child.id, image=icon)

        def worker(stage, *, visible, revised):
            current = operations.held_app(unit, app_id)
            saved_parent = current.get_module_by_unique_id(parent.unique_id)
            saved_child = current.get_module_by_unique_id(child.unique_id)
            assert saved_child.id < ordinary.id < saved_parent.id
            assert saved_child.root_module_id == saved_parent.unique_id and saved_child.put_in_root
            with project.released(formplayer_runner, database=database, label=stage) as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                [early, late] = suite.xpath("//menu[@id=$id]", id=f"m{saved_parent.id}")
                assert early.xpath("string(display/text[not(@form)]/locale/@id)") == late.xpath(
                    "string(text/locale/@id)",
                )
                assert early.xpath("string(display/text[@form='image']/locale/@id)") == f"modules.m{saved_child.id}.icon"
                with release.run(stage):
                    steps_to_run = [*steps.open_app(initial.name), steps.SCREEN]
                    if visible:
                        steps_to_run += [
                            *steps.choose(labels[2]), *steps.choose(labels[0]), *steps.arrive(form=True), steps.SCREEN,
                        ]
                    run = Session(release, editor_driver)._run(steps_to_run, release.acting, deadline=60)
                    evidence(stage, {"screens": run.screens, "earliest": etree.tostring(early).decode()})
                    assert not run.page_errors and not run.dialogs, run
                    commands = [command["text"] for command in run.screens[0]["commands"]]
                    order = [labels[2], labels[1]] if visible else [labels[1], labels[2]]
                    assert [name for name in commands if name in order] == order, commands
                    [tile] = [command for command in run.screens[0]["commands"] if command["text"] == labels[2]]
                    if visible:
                        assert tile["image"].endswith("/early-visits.png"), tile
                        assert any(revised in q["label"] for q in run.screens[1]["form"]["questions"]), run.screens
                    else:
                        assert tile["image"] is None, tile

        worker("early-home-menu-source", visible=True, revised=worker_edit)
        later = republish_linked_form(
            author, registry.base(document.id), app_id, child.id, 0, "/data/message", "early-home-menu",
            capture_source=lambda source: evidence("early-home-menu-source-json", source),
            first_edit=(changed_label, {"label": {"parts": [{"kind": "text", "text": changed_label}]}}),
        )
        saved = pages.fresh_section_save(editor_driver, unit, pages.MODULE_SETTINGS, app_id, child.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        worker("early-home-menu-reopened", visible=True, revised=changed_label)
        later()
        _pages.save_module_attributes(author, app_id, child.id, [("module_filter", "false()")],
                                      "Hide the first contributor")
        worker("early-home-menu-falls-through", visible=False, revised=changed_label)
