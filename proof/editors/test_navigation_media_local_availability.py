"""The same translated menu can have a missing file in some HQ releases."""

from copy import deepcopy
from dataclasses import replace
from unittest.mock import patch

import pytest
from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.editors import compare
from proof.editors.conftest import write_evidence
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.seams import build_seams
from proof.hq.test_installation_profiles import offline_download, profile_payload
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists
from proof.matrix.variants.menus_and_case_lists import case_list_icon_column_over_values
from proof.webapps import hq as webapps_hq

ORDINARY_IMAGE = "jr://file/commcare/image/village.png"
ORDINARY_AUDIO = "jr://file/commcare/audio/village.mp3"
TRANSLATED_IMAGE = "jr://file/commcare/image/visit.png"
TRANSLATED_AUDIO = "jr://file/commcare/audio/visit.mp3"
OVERRIDES = {"modules.m0.icon": TRANSLATED_IMAGE, "modules.m0.audio": TRANSLATED_AUDIO}


def test_disabling_case_list_menu_item_leaves_its_app_strings_unread(hq, editor_driver):
    """The saved translations can outlive the option to browse cases on the menu."""
    base = case_lists.BASE
    overrides = {"case_lists.m0.icon": TRANSLATED_IMAGE, "case_lists.m0.audio": TRANSLATED_AUDIO}
    with hq_check(base.configuration) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        for path in (ORDINARY_IMAGE, ORDINARY_AUDIO):
            _pages.attach_media(author, app_id, path)
        for key, value in (
            ("label", {"en": "Browse villages"}),
            ("media_image", {"en": ORDINARY_IMAGE}),
            ("media_audio", {"en": ORDINARY_AUDIO}),
            ("show", True),
        ):
            ops.set_json(author, app_id, f"/modules/0/case_list/{key}", value)
        _pages.save_ui_translations(author, app_id, {"en": overrides})

        def observe_list(stage, *, visible):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            suite = etree.fromstring(built.files["suite.xml"])
            commands = suite.xpath("./entry/command[@id='m0-case-list']")
            locale_ids = set(suite.xpath(".//locale/@id"))
            assert bool(commands) is visible
            assert (set(overrides) & locale_ids) == (set(overrides) if visible else set())
            app = operations.held_app(state, app_id)
            write_evidence(f"case-list-media-visibility-{stage}", {
                "command": bool(commands), "used_keys": sorted(set(overrides) & locale_ids),
                "edited_overrides": {key: app.translations.get("en", {}).get(key) for key in overrides},
            })

        observe_list("enabled", visible=True)
        ops.set_json(author, app_id, "/modules/0/case_list/show", False)
        app = operations.held_app(state, app_id)
        assert {key: app.translations["en"][key] for key in overrides} == overrides
        assert app.modules[0].case_list.media_image["en"] == ORDINARY_IMAGE
        observe_list("disabled", visible=False)
        later_review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", "disabled-case-list-media",
            capture_source=lambda source: write_evidence("disabled-case-list-reader-source", source),
        )
        observe_list("nova-published-and-reopened", visible=False)
        current = operations.held_app(state, app_id)
        assert set(overrides).isdisjoint(current.translations.get("en", {}))
        later_review()


@pytest.mark.parametrize("carrier", ["unmapped", "map-only", "french"])
def test_navigation_translation_keeps_the_files_each_installation_holds(hq, editor_driver, carrier):
    config = replace(
        case_lists.BASE.configuration,
        privileges=case_lists.BASE.configuration.privileges | {"BUILD_PROFILES"},
    )
    base = replace(case_lists.BASE, configuration=config)
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        _pages.set_languages(author, app_id, ["en", "fr"])
        for path in (ORDINARY_IMAGE, ORDINARY_AUDIO):
            _pages.attach_media(author, app_id, path)
        _pages.save_menu_media(author, app_id, 0, image=ORDINARY_IMAGE, audio=ORDINARY_AUDIO)
        if carrier != "unmapped":
            for path in (TRANSLATED_IMAGE, TRANSLATED_AUDIO):
                _pages.attach_media(author, app_id, path)
        if carrier == "french":
            ops.set_json(author, app_id, "/modules/0/forms/0/media_image", {"fr": TRANSLATED_IMAGE})
            ops.set_json(author, app_id, "/modules/0/forms/0/media_audio", {"fr": TRANSLATED_AUDIO})
        kept = operations.held_app(state, app_id).translations.get("en", {})
        translations = {**kept, **OVERRIDES}
        _pages.save_ui_translations(author, app_id, {"en": translations})
        ops.set_json(author, app_id, "/build_profiles", {
            "english": profile_payload("English", ["en"]),
            "both": profile_payload("English and French", ["en", "fr"]),
        })

        def observe(stage, expected_translations):
            app = operations.held_app(state, app_id)
            assert app.translations["en"] == expected_translations
            assert app.modules[0].media_image["en"] == ORDINARY_IMAGE
            assert app.modules[0].media_audio["en"] == ORDINARY_AUDIO
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            assert all(parse_app_strings(built.files["en/app_strings.txt"].decode())[key] == path
                       for key, path in OVERRIDES.items())
            from corehq.apps.app_manager.tasks import create_build_files_for_all_app_profiles

            with build_seams():
                release = webapps_hq._make_build(state, app)
            with patch.object(create_build_files_for_all_app_profiles, "delay"):
                webapps_hq._release(state, app_id, release._id)
            packages = {}
            for profile in ("english", "both"):
                with build_seams(), hq_redis.shared(None), state.committing():
                    files = offline_download(state, release, profile)
                expected = carrier == "french" and profile == "both"
                table = parse_app_strings(files["en/app_strings.txt"].decode())
                assert {key: table[key] for key in OVERRIDES} == OVERRIDES
                assert all(path.removeprefix("jr://file/") in files for path in (ORDINARY_IMAGE, ORDINARY_AUDIO))
                assert all((path.removeprefix("jr://file/") in files) == expected for path in OVERRIDES.values())
                packages[profile] = {path: path.removeprefix("jr://file/") in files for path in OVERRIDES.values()}
            write_evidence(f"navigation-file-availability-{stage}", packages)

        observe("hq-source", translations)
        later_review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", f"navigation-files-{carrier}",
            capture_source=lambda source: write_evidence("navigation-file-reader-source", source),
        )
        # Spacing the first equality changes just the choice label's locale id.
        # Every other entry, including both navigation paths, must stay put.
        published = translations.copy()
        new_key = case_lists.NORTH_KEY.replace("village'north'", "village  'north'")
        assert new_key != case_lists.NORTH_KEY and new_key not in published
        published[new_key] = published.pop(case_lists.NORTH_KEY)
        observe("nova-published-and-reopened", published)
        later_review()


def _add_french_form_text(author, app_id):
    def add_french(root, _form):
        [english] = root.xpath("//*[local-name()='translation' and @lang='en']")
        french = deepcopy(english)
        french.set("lang", "fr")
        french.attrib.pop("default", None)
        english.addnext(french)

    for menu, module in enumerate(operations.held_app(author.state, app_id).modules):
        for form, _ in enumerate(module.forms):
            ops.set_form_source(author, app_id, menu, form, add_french, what=f"French form text {menu}.{form}")


def test_shared_navigation_uses_default_file_even_when_only_the_alias_is_installed(hq, editor_driver):
    from corehq.apps.app_manager.tasks import create_build_files_for_all_app_profiles

    config = replace(case_lists.BASE.configuration, privileges=case_lists.BASE.configuration.privileges | {"BUILD_PROFILES"})
    base = replace(case_lists.BASE, configuration=config)
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        _pages.set_languages(author, app_id, ["en", "fr"])

        _add_french_form_text(author, app_id)
        for field, default, french in (
            ("image", ORDINARY_IMAGE, TRANSLATED_IMAGE),
            ("audio", ORDINARY_AUDIO, TRANSLATED_AUDIO),
        ):
            _pages.attach_media(author, app_id, default)
            _pages.attach_media(author, app_id, french, like=default)
            _pages.save_menu_media(author, app_id, 0, **{field: default})
            ops.set_json(author, app_id, f"/modules/0/media_{field}", {"en": default, "fr": french})
            ops.set_json(author, app_id, f"/modules/0/use_default_{field}_for_all", True)
        ops.set_json(author, app_id, "/build_profiles", {
            "french": profile_payload("French", ["fr"]),
            "both": profile_payload("English and French", ["en", "fr"]),
        })

        def observe(stage):
            app = operations.held_app(state, app_id)
            with build_seams():
                release = webapps_hq._make_build(state, app)
            with patch.object(create_build_files_for_all_app_profiles, "delay"):
                webapps_hq._release(state, app_id, release._id)
            observed = {}
            for profile in ("french", "both"):
                with build_seams(), hq_redis.shared(None), state.committing():
                    files = offline_download(state, release, profile)
                fr = parse_app_strings(files["fr/app_strings.txt"].decode())
                assert fr["modules.m0.icon"] == ORDINARY_IMAGE, fr["modules.m0.icon"]
                assert fr["modules.m0.audio"] == ORDINARY_AUDIO, fr["modules.m0.audio"]
                paths = [ORDINARY_IMAGE, ORDINARY_AUDIO, TRANSLATED_IMAGE, TRANSLATED_AUDIO]
                observed[profile] = {path: path.removeprefix("jr://file/") in files for path in paths}
                assert list(observed[profile].values()) == [profile == "both", profile == "both", True, True]
            write_evidence(f"shared-navigation-physical-paths-{stage}", observed)

        observe("hq-source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", "shared-navigation-physical-paths",
        )
        observe("nova-published-and-reopened")
        later_review()


@pytest.mark.parametrize("surface", ["menu", "case-row", "question-carries-menu-file"])
def test_same_media_object_at_two_paths_can_be_available_in_only_one_installation(hq, editor_driver, surface):
    """HQ distributes exact saved paths even when two point to the same uploaded file."""
    from corehq.apps.app_manager.tasks import create_build_files_for_all_app_profiles

    config = replace(
        case_lists.BASE.configuration,
        privileges=case_lists.BASE.configuration.privileges | {"BUILD_PROFILES"},
    )
    base = replace(case_lists.BASE, configuration=config)
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        if surface == "case-row":
            case_list_icon_column_over_values(author, app_id)
        _pages.set_languages(author, app_id, ["en", "fr"])
        _pages.attach_media(author, app_id, ORDINARY_IMAGE)
        _pages.attach_media(author, app_id, TRANSLATED_IMAGE, like=ORDINARY_IMAGE)
        _pages.save_menu_media(author, app_id, 0, image=ORDINARY_IMAGE)
        if surface == "question-carries-menu-file":
            def add_question_images(root, _form):
                [english] = root.xpath("//*[local-name()='translation' and @lang='en']")
                french = deepcopy(english)
                french.set("lang", "fr")
                french.attrib.pop("default", None)
                english.addnext(french)
                for translation, path in ((english, ORDINARY_IMAGE), (french, TRANSLATED_IMAGE)):
                    label = translation.xpath("./*[local-name()='text' and contains(@id, 'name')]")[0]
                    value = etree.SubElement(label, label[0].tag)
                    value.set("form", "image")
                    value.text = path
            ops.set_form_source(author, app_id, 0, 0, add_question_images, what="translated question images")
        else:
            ops.set_json(author, app_id, "/modules/0/forms/0/media_image", {"fr": TRANSLATED_IMAGE})
        source = operations.held_app(state, app_id)

        def image_key(suite):
            if surface != "case-row":
                return "modules.m0.icon"
            [key] = etree.fromstring(suite).xpath(
                "./detail[@id='m0_case_short']/field/template[@form='image']"
                "//variable[@name='ka']/locale/@id",
            )
            return key

        translations = {**source.translations.get("en", {}), image_key(source.create_suite()): TRANSLATED_IMAGE}
        _pages.save_ui_translations(author, app_id, {"en": translations})
        ops.set_json(author, app_id, "/build_profiles", {
            "english": profile_payload("English", ["en"]),
            "both": profile_payload("English and French", ["en", "fr"]),
        })
        def observe(stage):
            app = operations.held_app(state, app_id)
            assert app.translations["en"][image_key(app.create_suite())] == TRANSLATED_IMAGE
            assert app.modules[0].media_image["en"] == ORDINARY_IMAGE
            if surface == "question-carries-menu-file":
                root = etree.fromstring(app.modules[0].forms[0].source.encode())
                [french_path] = root.xpath("//*[local-name()='translation' and @lang='fr']//*[local-name()='value' and @form='image']/text()")
                assert french_path == TRANSLATED_IMAGE
            else:
                assert app.modules[0].forms[0].media_image["fr"] == TRANSLATED_IMAGE
            media = app.multimedia_map
            assert media[ORDINARY_IMAGE].multimedia_id == media[TRANSLATED_IMAGE].multimedia_id
            with build_seams():
                release = webapps_hq._make_build(state, app)
            with patch.object(create_build_files_for_all_app_profiles, "delay"):
                webapps_hq._release(state, app_id, release._id)

            paths = [address.removeprefix("jr://file/") for address in (ORDINARY_IMAGE, TRANSLATED_IMAGE)]
            packages = {}
            for profile in ("english", "both"):
                with build_seams(), hq_redis.shared(None), state.committing():
                    files = offline_download(state, release, profile)
                table = parse_app_strings(files["en/app_strings.txt"].decode())
                selected = table[image_key(files["suite.xml"])]
                assert selected == TRANSLATED_IMAGE
                assert paths[0] in files
                assert (paths[1] in files) == (profile == "both")
                if profile == "both":
                    assert files[paths[0]] == files[paths[1]]
                packages[profile] = {"selected": selected, "selectedFilePresent": paths[1] in files}
            write_evidence(f"same-object-{surface}-exact-path-availability-{stage}", packages)

        observe("hq-source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", f"same-object-{surface}-exact-path-availability",
            capture_source=lambda source: write_evidence("same-object-path-reader-source", source),
        )
        observe("nova-published-and-reopened")
        later_review()


@pytest.mark.parametrize("shared_ordinary_carrier", [False, True])
def test_bulk_upload_matches_case_row_file_in_the_application_language_order(
    hq, editor_driver, shared_ordinary_carrier,
):
    """A case image row can name another language's file without carrying it in the full build."""
    from proof.hq.test_media_bounds import _upload
    from proof.matrix import media

    base = case_lists.BASE
    with hq_check(base.configuration) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        _pages.set_languages(author, app_id, ["en", "fr"])
        case_list_icon_column_over_values(author, app_id)
        active = "jr://file/commcare/image/active.png"
        app = operations.held_app(state, app_id)
        columns = [column.to_json() for column in app.modules[0].case_details.short.columns]
        row = next(row for column in columns if column["format"] == "enum-image"
                   for row in column["enum"] if row["key"] == "a")
        row["value"] = {"en": active, "fr": TRANSLATED_IMAGE}
        _pages.save_case_list(author, app_id, 0, columns=columns)
        if shared_ordinary_carrier:
            ops.set_json(author, app_id, "/modules/0/forms/0/media_image", {"fr": TRANSLATED_IMAGE})
        saved = operations.held_app(state, app_id)
        assert TRANSLATED_IMAGE in saved.all_media_paths(lang="fr")
        assert (TRANSLATED_IMAGE in saved.all_media_paths()) == shared_ordinary_carrier
        ops.set_json(author, app_id, "/multimedia_map", {})
        upload, _ = _upload([
            (path.removeprefix("jr://file/"), [media.png_of(path)])
            for path in (active, TRANSLATED_IMAGE)
        ])
        result = operations.apply_media_upload(state, app_id, upload)
        assert result.status == 200 and result.response["success"] is True, result
        assert result.processing["errors"] == []
        paths = {item["path"] for item in result.processing["matched_files"]["CommCareImage"]}
        assert paths == ({active, TRANSLATED_IMAGE} if shared_ordinary_carrier else {active})
        write_evidence(
            f"case-row-bulk-upload-with-other-carrier-{shared_ordinary_carrier}",
            {"matched": sorted(paths), "unmatched": result.processing["unmatched_files"]},
        )


def test_results_and_details_keep_independent_paths_to_the_same_case_image(hq, editor_driver):
    from corehq.apps.app_manager.tasks import create_build_files_for_all_app_profiles

    config = replace(
        case_lists.BASE.configuration,
        privileges=case_lists.BASE.configuration.privileges | {"BUILD_PROFILES"},
    )
    base = replace(case_lists.BASE, configuration=config)
    active = "jr://file/commcare/image/active.png"
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        _pages.set_languages(author, app_id, ["en", "fr"])
        case_list_icon_column_over_values(author, app_id)
        _pages.attach_media(author, app_id, ORDINARY_IMAGE, like=active)
        _pages.attach_media(author, app_id, TRANSLATED_IMAGE, like=active)
        app = operations.held_app(state, app_id)
        columns = [column.to_json() for column in app.modules[0].case_details.short.columns]
        paths_by_screen = {
            "short": {"en": active, "fr": ORDINARY_IMAGE},
            "long": {"en": ORDINARY_IMAGE, "fr": TRANSLATED_IMAGE},
        }
        for screen, save in (("short", _pages.save_case_list), ("long", _pages.save_case_detail)):
            saved_columns = deepcopy(columns)
            row = next(row for column in saved_columns if column["format"] == "enum-image"
                       for row in column["enum"] if row["key"] == "a")
            row["value"] = paths_by_screen[screen]
            save(author, app_id, 0, columns=saved_columns)
        ops.set_json(author, app_id, "/build_profiles", {
            "english": profile_payload("English", ["en"]),
            "both": profile_payload("English and French", ["en", "fr"]),
        })

        def observe(stage):
            app = operations.held_app(state, app_id)
            full_paths = set(app.all_media_paths())
            assert {active, ORDINARY_IMAGE} <= full_paths
            assert TRANSLATED_IMAGE not in full_paths
            assert TRANSLATED_IMAGE in app.all_media_paths(lang="fr")
            assert app.multimedia_map[active].multimedia_id == app.multimedia_map[ORDINARY_IMAGE].multimedia_id
            if stage == "hq-source":
                assert app.multimedia_map[active].multimedia_id == app.multimedia_map[TRANSLATED_IMAGE].multimedia_id
            else:
                # HQ's in-place uploader removes files the full build never installs.
                assert TRANSLATED_IMAGE not in app.multimedia_map
            with build_seams():
                release = webapps_hq._make_build(state, app)
            with patch.object(create_build_files_for_all_app_profiles, "delay"):
                webapps_hq._release(state, app_id, release._id)

            observed = {}
            for profile, languages in (("english", ["en"]), ("both", ["en", "fr"])):
                with build_seams(), hq_redis.shared(None), state.committing():
                    files = offline_download(state, release, profile)
                suite = etree.fromstring(files["suite.xml"])
                for screen, paths in paths_by_screen.items():
                    [key] = suite.xpath(
                        f"./detail[@id='m0_case_{screen}']/field/template[@form='image']"
                        "//variable[@name='ka']/locale/@id",
                    )
                    for language in languages:
                        table = parse_app_strings(files[f"{language}/app_strings.txt"].decode())
                        selected = table[key]
                        assert selected == paths[language]
                        installed = selected.removeprefix("jr://file/") in files
                        assert installed == (selected != TRANSLATED_IMAGE)
                        observed[f"{profile}/{screen}/{language}"] = [selected, installed]
            write_evidence(f"results-details-case-image-aliases-{stage}", observed)

        observe("hq-source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", "results-details-case-image-aliases",
        )
        observe("nova-published-and-reopened")
        later_review()


def test_target_uploaded_logo_keeps_a_case_image_in_every_named_installation(hq, editor_driver):
    """HQ carries logos into each build even if a case column only selects one in App Strings."""
    from corehq.apps.app_manager.tasks import create_build_files_for_all_app_profiles

    config = replace(
        case_lists.BASE.configuration,
        privileges=case_lists.BASE.configuration.privileges | {"BUILD_PROFILES", "COMMCARE_LOGO_UPLOADER"},
    )
    base = replace(case_lists.BASE, configuration=config)
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        _pages.set_languages(author, app_id, ["en", "fr"])
        _add_french_form_text(author, app_id)
        case_list_icon_column_over_values(author, app_id)
        slot = "hq_logo_android_home"
        logo = _pages.upload_logo(author, app_id, slot)
        app = operations.held_app(state, app_id)
        cols = [column.to_json() for column in app.modules[0].case_details.short.columns]
        [image_col] = [column for column in cols if column["format"] == "enum-image"]
        [active] = [row for row in image_col["enum"] if row["key"] == "a"]
        active["value"] = {"en": active["value"]["en"], "fr": active["value"]["en"]}
        _pages.save_case_list(author, app_id, 0, columns=cols)

        def key_of(suite):
            [key] = etree.fromstring(suite).xpath(
                "./detail[@id='m0_case_short']/field/template[@form='image']"
                "//variable[@name='ka']/locale/@id",
            )
            return key

        app = operations.held_app(state, app_id)
        reference = app.logo_refs[slot].copy()
        key = key_of(app.create_suite())
        _pages.save_ui_translations(author, app_id, {"fr": {**app.translations.get("fr", {}), key: logo}})
        ops.set_json(author, app_id, "/build_profiles", {
            "french": profile_payload("French", ["fr"]),
            "both": profile_payload("English and French", ["en", "fr"]),
        })

        def observe(stage):
            app = operations.held_app(state, app_id)
            assert app.logo_refs[slot] == reference
            assert logo not in app.all_media_paths()
            with build_seams():
                release = webapps_hq._make_build(state, app)
            with patch.object(create_build_files_for_all_app_profiles, "delay"):
                webapps_hq._release(state, app_id, release._id)
            for profile in ("french", "both"):
                with build_seams(), hq_redis.shared(None), state.committing():
                    files = offline_download(state, release, profile)
                selected = parse_app_strings(files["fr/app_strings.txt"].decode())[key_of(files["suite.xml"])]
                assert selected == logo
                assert logo.removeprefix("jr://file/") in files
            write_evidence(f"target-logo-case-image-{stage}", {"app": app_id, "logo": reference, "locale": key})

        observe("hq-source")
        review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", "target-logo-case-image",
            capture_source=lambda source: write_evidence("target-logo-case-image-reader-source", source),
        )
        observe("same-app-reopened")
        review()
