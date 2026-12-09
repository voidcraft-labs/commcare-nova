"""Native HQ locale precedence for an app-owned image override."""

from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.rules.conftest import edited, published


KEY = "modules.m0.icon"
ORIGINAL = "jr://file/commcare/image/original.png"
OVERRIDE = "jr://file/commcare/image/translated.png"


def test_generated_icon_override_keeps_the_unmodified_map_and_named_fallback(hq, documents):
    def configure(body):
        body["langs"] = ["en", "fra", "es"]
        body["build_profiles"] = {
            "field": {"name": "Field", "langs": ["fra", "es"]}
        }
        body["modules"][0]["media_image"] = {"en": ORIGINAL, "fra": ""}
        body["translations"].setdefault("en", {})[KEY] = OVERRIDE

    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        with app.unit.fork():
            app._write(edited(configure))
            native = app._app()
            assert native.modules[0].media_image == {"en": ORIGINAL, "fra": ""}
            assert native.translations["en"][KEY] == OVERRIDE
            assert parse_app_strings(native.create_app_strings("en"))[KEY] == OVERRIDE
            assert not parse_app_strings(native.create_app_strings("fra")).get(KEY)
            assert not parse_app_strings(native.create_app_strings("es")).get(KEY)
            default = parse_app_strings(native.create_app_strings("default"))
            assert default[KEY] == OVERRIDE
            selected = parse_app_strings(native.create_app_strings("default", "field"))
            assert KEY not in selected
            assert not native.modules[0].uses_image("field")
            assert ORIGINAL in native.all_media_paths(lang="en")
            assert OVERRIDE not in native.all_media_paths()


def test_visible_icon_locale_can_name_an_unmapped_literal_without_packaging_it(hq, documents):
    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        for literal in (OVERRIDE, "not-an-installation-file"):
            def configure(body):
                body["modules"][0]["media_image"] = {"en": ORIGINAL}
                body["translations"].setdefault("en", {})[KEY] = literal

            with app.unit.fork():
                app._write(edited(configure))
                native = app._app()
                assert native.modules[0].uses_image()
                assert parse_app_strings(native.create_app_strings("en"))[KEY] == literal
                assert literal not in native.multimedia_map
                assert literal not in native.all_media_paths(lang="en")
                assert ORIGINAL in native.all_media_paths(lang="en")


def test_a_mapped_path_no_ordinary_carrier_requests_leaves_the_release_as_a_literal(hq, documents):
    """A locale may name a `multimedia_map` key outside `jr://file/` that no ordinary carrier
    requests. HQ's build prunes the key before the media suite raises for its prefix, so the
    release installs no file there and the locale keeps the literal, as for an unmapped one."""
    bare_image = "commcare/image/translated.png"
    bare_audio = "commcare/audio/translated.mp3"
    original_audio = "jr://file/commcare/audio/original.mp3"

    def configure(body):
        body["modules"][0]["media_image"] = {"en": ORIGINAL}
        body["modules"][0]["media_audio"] = {"en": original_audio}
        body["translations"].setdefault("en", {}).update({KEY: bare_image, "modules.m0.audio": bare_audio})
        body["multimedia_map"] = {
            path: {
                "doc_type": "HQMediaMapItem", "media_type": media_type, "multimedia_id": marker * 32,
                "unique_id": marker * 32, "version": None,
            }
            for path, media_type, marker in (
                (ORIGINAL, "CommCareImage", "b"), (bare_image, "CommCareImage", "c"),
                (original_audio, "CommCareAudio", "d"), (bare_audio, "CommCareAudio", "e"),
            )
        }

    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        with app.unit.fork():
            app._write(edited(configure))
            native = app._app()
            assert {bare_image, bare_audio} <= set(native.multimedia_map)
            strings = parse_app_strings(native.create_app_strings("en"))
            assert (strings[KEY], strings["modules.m0.audio"]) == (bare_image, bare_audio)
            assert not {bare_image, bare_audio} & native.all_media_paths()
            # The media suite would raise `MediaResourceError` for either key if the build kept it.
            media_suite = etree.fromstring(native.create_media_suite())
            locations = media_suite.xpath("./media/resource/location/text()")
            assert any(location.endswith("/original.png") for location in locations)
            assert not any("translated" in location for location in locations)
            assert not {bare_image, bare_audio} & set(native.multimedia_map)


def test_an_icon_whose_first_line_is_empty_carries_its_carriage_return_into_the_default_table(hq, documents):
    """HQ's ``commcare_translations.dumps`` writes a value whose first line holds nothing before a
    carriage return as stored, and ``load`` splits only on line feeds, so the default merge
    (``app_strings.py::create_default_app_strings``) reads it as no blank and keeps the first build
    language's value over a later language's file. Core ends the line at the carriage return
    (``LocalizationUtils.parseAndAdd``), so neither that language nor the default table defines the
    icon."""
    value = "\r" + OVERRIDE

    def configure(body):
        body["langs"] = ["en", "es"]
        body["modules"][0]["media_image"] = {"en": ORIGINAL, "es": ORIGINAL}
        body["translations"].setdefault("en", {})[KEY] = value

    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        with app.unit.fork():
            app._write(edited(configure))
            native = app._app()
            assert native.modules[0].uses_image()
            english = native.create_app_strings("en")
            assert f"\n{KEY}={value}\n" in f"\n{english}"
            assert parse_app_strings(native.create_app_strings("es"))[KEY] == ORIGINAL
            assert parse_app_strings(native.create_app_strings("default"))[KEY] == value


def test_the_override_file_reaches_hq_media_only_through_its_ordinary_carrier(hq, documents):
    def configure(body):
        body["modules"][0]["media_image"] = {"en": ORIGINAL}
        body["modules"][0]["forms"][0]["media_image"] = {"en": OVERRIDE}
        body["translations"].setdefault("en", {})[KEY] = OVERRIDE

    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        with app.unit.fork():
            app._write(edited(configure))
            native = app._app()
            assert parse_app_strings(native.create_app_strings("en"))[KEY] == OVERRIDE
            assert {ORIGINAL, OVERRIDE} <= native.all_media_paths(lang="en")



def test_named_packages_follow_exact_paths_even_when_hq_maps_them_to_one_file(hq, documents):
    def configured(ordinary_language):
        def configure(body):
            body["langs"] = ["en", "fr"]
            body["modules"][0]["media_image"] = {"en": ORIGINAL}
            body["modules"][0]["forms"][0]["media_image"] = (
                {} if ordinary_language is None else {ordinary_language: OVERRIDE}
            )
            body["translations"].setdefault("en", {})[KEY] = OVERRIDE
            body["multimedia_map"] = {
                path: {
                    "doc_type": "HQMediaMapItem",
                    "media_type": "CommCareImage",
                    "multimedia_id": "a" * 32,
                    "unique_id": character * 32,
                    "version": None,
                }
                for path, character in ((ORIGINAL, "b"), (OVERRIDE, "c"))
            }
        return edited(configure)

    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        for ordinary_language in (None, "fr", "en"):
            with app.unit.fork():
                app._write(configured(ordinary_language))
                native = app._app()
                assert native.multimedia_map[ORIGINAL].multimedia_id == native.multimedia_map[OVERRIDE].multimedia_id
                assert parse_app_strings(native.create_app_strings("en"))[KEY] == OVERRIDE
                needed = native.all_media_paths(lang="en")
                assert ORIGINAL in needed
                assert (OVERRIDE in needed) == (ordinary_language == "en")
                assert (OVERRIDE in native.all_media_paths()) == (ordinary_language is not None)
                # The released media suite, unlike the locale, prunes the mapped path when no carrier requests it.
                media_suite = etree.fromstring(native.create_media_suite())
                resource_locations = media_suite.xpath("./media/resource/location/text()")
                assert any(location.endswith("/original.png") for location in resource_locations)
                assert any(location.endswith("/translated.png") for location in resource_locations) == (
                    ordinary_language is not None
                )


def test_image_map_packaging_uses_the_raw_language_value_before_locale_fallback(hq, documents):
    menu_details = [
        {"header": {"en": "Image"}, "model": "case", "field": "name", "format": "enum-image",
         "enum": [{"key": "example", "value": {"fr": OVERRIDE}}]},
    ]

    def configure(body):
        body["langs"] = ["en", "fr"]
        body["build_profiles"] = {
            "english": {"name": "English", "langs": ["en"]},
            "french": {"name": "French", "langs": ["fr"]},
        }
        menu = body["modules"][0]
        menu["media_image"] = {"en": ORIGINAL}
        menu["case_details"]["short"]["columns"].extend(menu_details)
        body["translations"].setdefault("en", {})[KEY] = OVERRIDE
        body["multimedia_map"] = {
            path: {
                "doc_type": "HQMediaMapItem", "media_type": "CommCareImage", "multimedia_id": "a" * 32,
                "unique_id": marker * 32, "version": None,
            } for path, marker in ((ORIGINAL, "b"), (OVERRIDE, "c"))
        }

    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        for blank in (False, True):
            if blank:
                menu_details[0]["enum"][0]["value"]["en"] = ""
            with app.unit.fork():
                app._write(edited(configure))
                native = app._app()
                assert parse_app_strings(native.create_app_strings("en"))[KEY] == OVERRIDE
                assert (OVERRIDE in native.all_media_paths()) is (not blank)
                assert (OVERRIDE in native.all_media_paths(lang="en")) is (not blank)
                assert OVERRIDE in native.all_media_paths(lang="fr")
                # Full pruning happens before named language selection. Re-open
                # native state for each copy so one pruning call cannot hide it.
                for profile in (None, "english", "french"):
                    native = app._app()
                    suite = etree.fromstring(native.create_media_suite(build_profile_id=profile))
                    locations = suite.xpath("./media/resource/location/text()")
                    assert any(location.endswith("/translated.png") for location in locations) is (not blank)


def test_active_case_image_overrides_belong_to_each_worker_screen(hq, documents, editor_driver):
    from proof.editors import pages

    en, fr = "en", "fr"
    code = "ready"

    def configure(body):
        body["langs"] = [en, fr]
        detail = body["modules"][0]["case_details"]
        for role in ("short", "long"):
            detail[role]["columns"].append({
                "header": {en: "Case status image"}, "model": "case", "field": "name",
                "format": "enum-image", "enum": [{"key": code, "value": {en: ORIGINAL, fr: OVERRIDE}}],
            })
        # Both paths are eligible for the full package.
        body["modules"][0]["forms"][0]["media_image"] = {en: OVERRIDE, fr: OVERRIDE}

    def keys(native):
        suite = etree.fromstring(native.create_suite())
        found = {}
        for detail in suite.xpath("./detail[starts-with(@id, 'm0_')]"):
            ids = detail.xpath(
                "./field/template[@form='image']//variable[@name=$variable]/locale/@id",
                variable=f"k{code}",
            )
            if ids:
                [found[detail.get("id")]] = ids
        return found

    with published(documents["case-list-inline"], None, configuration="maximum") as app:
        with app.unit.fork():
            app._write(edited(configure))
            native = app._app()
            before = keys(native)
            assert {"m0_case_short", "m0_case_long"} <= before.keys(), before
            en_keys = dict(native.translations.get(en, {}))
            en_keys[before["m0_case_short"]] = OVERRIDE
            inactive = before["m0_case_short"].replace(f".k{code}", ".kbypassed")
            en_keys[inactive] = OVERRIDE
            native.set_translations(en, en_keys)
            native.save()
            menu_id = native.get_module(0).unique_id
            reopened = pages.fresh_section_save(editor_driver, app.unit, pages.CASE_LIST, app.app_id, menu_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
            native = app._app()
            assert keys(native) == before
            assert native.translations[en][inactive] == OVERRIDE
            for language, expected in ((en, (OVERRIDE, ORIGINAL)), (fr, (OVERRIDE, OVERRIDE))):
                strings = parse_app_strings(native.create_app_strings(language))
                assert tuple(strings[before[key]] for key in ("m0_case_short", "m0_case_long")) == expected
            assert {ORIGINAL, OVERRIDE} <= native.all_media_paths()
