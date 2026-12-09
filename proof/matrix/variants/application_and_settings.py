"""The named changes of variants whose entry is in the manifest area ``application-and-settings``.

Each makes its change through one of HQ's own views (``ops.post``), as a person's page does.
"""

from __future__ import annotations

from proof.matrix import ops

WEB_APPS_LOGO = "hq_logo_web_apps"


def case_list_image_override(authoring, app_id):
    from lxml import etree

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations
    from proof.matrix.bases import _pages
    from proof.matrix.variants.menus_and_case_lists import case_list_icon_column_over_values

    case_list_icon_column_over_values(authoring, app_id)
    path = "jr://file/commcare/image/status-override.png"
    _pages.attach_media(authoring, app_id, path)
    _pages.save_form_media(authoring, app_id, 0, 0, image=path)
    app = operations.held_app(authoring.state, app_id)
    suite = etree.fromstring(app.create_suite())
    [key] = suite.xpath("./detail[@id='m0_case_short']/field/template[@form='image']//variable[@name='ka']/locale/@id")
    _pages.save_ui_translations(authoring, app_id, {"en": {**app.translations.get("en", {}), key: path}})
    kept = operations.held_app(authoring.state, app_id)
    assert parse_app_strings(kept.create_app_strings("en"))[key] == path
    assert path in kept.all_media_paths()
    assert kept.modules[0].case_details.short.columns[5].enum[1].value["en"].endswith("/active.png")


def unmapped_generated_form_recording(authoring, app_id):
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations
    from proof.matrix.bases import _pages

    carried = "jr://file/commcare/audio/data/animal_name.mp3"
    omitted = "jr://file/commcare/audio/data/unmapped-form-recording.mp3"
    key = "forms.m0f0.audio"
    _pages.save_form_media(authoring, app_id, 0, 0, audio=carried)
    ops.set_json(authoring, app_id, "/translations", {"en": {key: omitted}})
    app = operations.held_app(authoring.state, app_id)
    assert parse_app_strings(app.create_app_strings("en"))[key] == omitted
    assert carried in app.all_media_paths()
    assert omitted not in app.all_media_paths()


def menu_icon_override_with_only_a_map_entry(authoring, app_id):
    _menu_icon_override_with_form_carrier(authoring, app_id, None)


def menu_icon_override_with_carrier_in_another_language(authoring, app_id):
    _menu_icon_override_with_form_carrier(authoring, app_id, "fr")


def menu_icon_override_with_carrier_outside_named_profile(authoring, app_id):
    _menu_icon_override_with_form_carrier(authoring, app_id, "fr")
    ops.set_json(authoring, app_id, "/build_profiles", {
        "english": {"doc_type": "BuildProfile", "name": "English", "langs": ["en"]},
    })


def case_list_image_override_holding_a_nul(authoring, app_id):
    """The active image map key's English override holds a NUL, which HQ's build writes as stored."""
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    case_list_image_override(authoring, app_id)
    app = operations.held_app(authoring.state, app_id)
    english = dict(app.translations["en"])
    [key] = [key for key, value in english.items() if value == "jr://file/commcare/image/status-override.png"]
    english[key] = "jr://file/commcare/image/status\x00override.png"
    ops.set_json(authoring, app_id, "/translations", {**app.translations, "en": english})
    kept = operations.held_app(authoring.state, app_id)
    assert parse_app_strings(kept.create_app_strings("en"))[key] == english[key]


def _menu_icon_override_with_form_carrier(authoring, app_id, carrier_language):
    """Same mapped icon and English locale value, with or without a French form carrier."""
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    path = "jr://file/commcare/image/data/animal_name.png"

    def remove_picture(root, _form):
        media = [
            value for value in root.iter("{http://www.w3.org/2002/xforms}value")
            if value.get("form") == "image" and value.text == path
        ]
        assert len(media) == 1
        media[0].getparent().remove(media[0])

    ops.set_form_source(authoring, app_id, 0, 0, remove_picture, what="remove the ordinary picture carrier")
    if carrier_language is not None:
        ops.set_json(authoring, app_id, "/langs", ["en", carrier_language])
        ops.set_json(authoring, app_id, "/modules/0/forms/0/media_image", {carrier_language: path})
    key = "modules.m0.icon"
    ops.set_json(authoring, app_id, "/translations", {"en": {key: path}})
    with authoring.step("variant:mapped-menu-icon-source"):
        app = operations.held_app(authoring.state, app_id)
        assert app.multimedia_map[path].media_type == "CommCareImage"
        assert app.modules[0].uses_image()
        assert parse_app_strings(app.create_app_strings("en"))[key] == path
        assert path not in app.all_media_paths(lang="en")
        assert (path in app.all_media_paths()) == (carrier_language is not None)


def menu_icon_override_naming_a_pruned_map_key(authoring, app_id):
    """The English menu icon names a mapped key outside ``jr://file/`` no ordinary carrier requests."""
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    mapped = "jr://file/commcare/image/data/animal_name.png"
    pruned = "commcare/image/data/animal_name.png"
    app = operations.held_app(authoring.state, app_id)
    entries = {path: item.to_json() for path, item in app.multimedia_map.items()}
    ops.set_json(authoring, app_id, "/multimedia_map", {**entries, pruned: entries[mapped]})
    key = "modules.m0.icon"
    ops.set_json(authoring, app_id, "/translations", {"en": {key: pruned}})
    with authoring.step("variant:pruned-menu-icon-source"):
        app = operations.held_app(authoring.state, app_id)
        assert app.multimedia_map[pruned].media_type == "CommCareImage"
        assert app.modules[0].uses_image()
        assert parse_app_strings(app.create_app_strings("en"))[key] == pruned
        assert pruned not in app.all_media_paths()


def menu_icon_override_with_an_empty_first_line(authoring, app_id):
    """The English menu icon holds nothing before a carriage return, then a mapped path."""
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    app = operations.held_app(authoring.state, app_id)
    [path] = [value for value in app.modules[0].media_image.values() if value]
    key = "modules.m0.icon"
    value = "\r" + path
    ops.set_json(authoring, app_id, "/translations", {"en": {key: value}})
    with authoring.step("variant:menu-icon-empty-first-line-source"):
        app = operations.held_app(authoring.state, app_id)
        assert app.modules[0].uses_image()
        # HQ writes the carriage return as stored; Core ends the line there and defines no string.
        assert f"\n{key}={value}\n" in "\n" + app.create_app_strings("en")
        assert parse_app_strings(app.create_app_strings("default"))[key] == value


def menu_audio_override_with_only_a_map_entry(authoring, app_id):
    """A spoken menu title points at a mapped recording no ordinary carrier keeps."""
    from proof.hq import operations

    path = "jr://file/commcare/audio/data/animal_name.mp3"

    def remove_recording(root, _form):
        recording, = (
            value for value in root.iter("{http://www.w3.org/2002/xforms}value")
            if value.get("form") == "audio" and value.text == path
        )
        recording.getparent().remove(recording)

    ops.set_form_source(authoring, app_id, 0, 0, remove_recording, what="remove the ordinary audio carrier")
    ops.set_json(authoring, app_id, "/translations", {"en": {"modules.m0.audio": path}})
    app = operations.held_app(authoring.state, app_id)
    assert app.multimedia_map[path].media_type == "CommCareAudio"
    assert path not in app.all_media_paths()


def menu_audio_override_with_only_a_second_language_carrier(authoring, app_id):
    """The mapped recording appears on a French form, with an English menu override."""
    menu_audio_override_with_only_a_map_entry(authoring, app_id)
    ops.set_json(authoring, app_id, "/langs", ["en", "fr"])
    ops.set_json(authoring, app_id, "/modules/0/forms/0/media_audio", {
        "fr": "jr://file/commcare/audio/data/animal_name.mp3",
    })


def menu_audio_override_with_a_carrier_excluded_from_one_installation(authoring, app_id):
    """One installation shows the English menu but excludes its French recording."""
    menu_audio_override_with_only_a_second_language_carrier(authoring, app_id)
    ops.set_json(authoring, app_id, "/build_profiles", {
        "english": {"doc_type": "BuildProfile", "name": "English", "langs": ["en"]},
    })


def menu_audio_override_with_a_carrier_excluded_from_a_two_language_installation(authoring, app_id):
    """The French form recording is absent from an English and Spanish installer."""
    menu_audio_override_with_only_a_second_language_carrier(authoring, app_id)
    ops.set_json(authoring, app_id, "/langs", ["en", "fr", "es"])
    ops.set_json(authoring, app_id, "/build_profiles", {
        "field": {"doc_type": "BuildProfile", "name": "Field", "langs": ["en", "es"]},
    })


def menu_audio_override_with_a_nonfile_value(authoring, app_id):
    """An ordinary menu recording is replaced with a locale value that names no installed file."""
    ops.set_json(authoring, app_id, "/modules/0/media_audio", {
        "en": "jr://file/commcare/audio/data/animal_name.mp3",
    })
    ops.set_json(authoring, app_id, "/translations", {"en": {"modules.m0.audio": "not-an-installation-file"}})


def _app_strings_media_address(authoring, app_id, key, address):
    """``address`` saved for ``key`` on the App Strings page, as HQ's build then writes it into English."""
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations
    from proof.matrix.bases import _pages

    _pages.save_ui_translations(authoring, app_id, {"en": {key: address}})
    app = operations.held_app(authoring.state, app_id)
    assert app.translations["en"][key] == address
    assert parse_app_strings(app.create_app_strings("en"))[key] == address
    return app


def menu_icon_named_by_a_bare_word(authoring, app_id):
    """The menu's icon string names no file, mount or network address, so no worker loads an image."""
    app = _app_strings_media_address(authoring, app_id, "modules.m0.icon", "not-an-installation-file")
    assert "not-an-installation-file" not in app.multimedia_map


def menu_icon_at_a_server_path(authoring, app_id):
    """The menu's icon string is a path on a server, which neither Web Apps' media map nor Android resolves."""
    app = _app_strings_media_address(authoring, app_id, "modules.m0.icon", "/hq/multimedia/file/missing.png")
    assert "/hq/multimedia/file/missing.png" not in app.multimedia_map


def menu_icon_under_an_unknown_mount(authoring, app_id):
    """The menu's icon string names a reference root Core does not mount."""
    app = _app_strings_media_address(authoring, app_id, "modules.m0.icon", "jr://unmapped/icon.png")
    assert "jr://unmapped/icon.png" not in app.multimedia_map


def menu_recording_without_relative_context(authoring, app_id):
    """The menu's spoken label string is a relative path, which Android has no menu context to resolve."""
    app = _app_strings_media_address(authoring, app_id, "modules.m0.audio", "./recording.mp3")
    assert app.modules[0].media_audio["en"] in app.multimedia_map


def form_recording_without_relative_context(authoring, app_id):
    """The first form's spoken label string is a relative path, which Android has no menu context to resolve."""
    app = _app_strings_media_address(authoring, app_id, "forms.m0f0.audio", "./visit.mp3")
    assert app.modules[0].forms[0].media_audio["en"] in app.multimedia_map


def menu_icon_through_the_android_media_mount(authoring, app_id):
    """The menu's icon string names Android's media mount (``jr://media/site/menu.png``), and the first form's
    ordinary icon installs the file that mount reaches (``commcare/media/site/menu.png``)."""
    from proof.hq import operations
    from proof.matrix.bases import _pages

    installed = "jr://file/commcare/media/site/menu.png"
    held = operations.held_app(authoring.state, app_id)
    item = held.multimedia_map[held.modules[0].forms[0].media_image["en"]].to_json()
    ops.set_json(authoring, app_id, "/multimedia_map/jr:~1~1file~1commcare~1media~1site~1menu.png", item)
    _pages.save_form_media(authoring, app_id, 0, 0, image=installed)
    app = _app_strings_media_address(authoring, app_id, "modules.m0.icon", "jr://media/site/menu.png")
    assert app.modules[0].forms[0].media_image["en"] == installed
    assert installed in app.all_media_paths()


def menu_recording_with_a_mixed_case_file_prefix(authoring, app_id):
    """The menu's spoken label string spells the first form's installed recording with ``JR://FILE/``, which
    Android's file factory accepts and HQ's media map does not name."""
    _menu_recording_alias_of_the_form_recording(authoring, app_id, "JR://FILE/commcare/audio/")


def menu_recording_with_an_internal_relative_segment(authoring, app_id):
    """The menu's spoken label string reaches the first form's installed recording through a ``./`` segment."""
    _menu_recording_alias_of_the_form_recording(authoring, app_id, "jr://file/commcare/audio/./")


def _menu_recording_alias_of_the_form_recording(authoring, app_id, prefix):
    from proof.hq import operations

    ordinary = operations.held_app(authoring.state, app_id).modules[0].forms[0].media_audio["en"]
    assert ordinary.startswith("jr://file/commcare/audio/")
    address = prefix + ordinary.removeprefix("jr://file/commcare/audio/")
    app = _app_strings_media_address(authoring, app_id, "modules.m0.audio", address)
    assert address not in app.multimedia_map and ordinary in app.all_media_paths()


def translation_overrides_a_detail_tab_title(authoring, app_id):
    """The Case Detail editor changes the tab's ordinary header independently of the generated override."""
    import json

    from proof.hq import operations
    from proof.checks.compare.app_strings import parse_app_strings

    key = "m0.case_long.tab.1.title"
    tabs = [
        {"doc_type": "DetailTab", "header": {"en": "Patient"}, "starting_index": 0, "has_nodeset": False},
        {"doc_type": "DetailTab", "header": {"en": "More"}, "starting_index": 3, "has_nodeset": False},
    ]

    def save_tabs():
        module = operations.held_app(authoring.state, app_id).get_module(0)
        body, content_type = ops.form_body([
            ("type", json.dumps("case")),
            ("long", json.dumps([column.to_json() for column in module.case_details.long.columns])),
            ("tabs", json.dumps(tabs)),
        ])
        ops.post(authoring, "edit_module_detail_screens", [app_id, module.unique_id], body, content_type, "Case Detail tabs")

    with authoring.step("variant:plain-detail-tab-title"):
        save_tabs()
        app = operations.held_app(authoring.state, app_id)
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Patient"
    ops.set_json(authoring, app_id, f"/translations/en/{key}", "Patient details")
    tabs[0]["header"]["en"] = "Patient record"
    with authoring.step("variant:edited-detail-tab-header-with-override"):
        save_tabs()
        app = operations.held_app(authoring.state, app_id)
        assert app.get_module(0).case_details.long.tabs[0].header["en"] == "Patient record"
        assert app.translations["en"][key] == "Patient details"
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Patient details"


def translation_overrides_a_menu_badge(authoring, app_id):
    """The native menu uses its badge locale independently of the text stored on the icon."""
    from lxml import etree

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    key = "modules.m2.badge"
    ops.set_json(authoring, app_id, "/modules/2/custom_icons", [
        {"doc_type": "CustomIcon", "form": "badge", "text": {"en": "New"}, "xpath": ""},
    ])
    with authoring.step("variant:plain-menu-badge"):
        app = operations.held_app(authoring.state, app_id)
        assert parse_app_strings(app.create_app_strings("en"))[key] == "New"
        suite = etree.fromstring(app.create_suite())
        assert suite.xpath(f"//menu/display/text[@form='badge']/locale[@id='{key}']")
    translations = dict(app.translations)
    translations["en"] = {**translations.get("en", {}), key: "Urgent"}
    ops.set_json(authoring, app_id, "/translations", translations)
    with authoring.step("variant:overridden-menu-badge"):
        app = operations.held_app(authoring.state, app_id)
        assert app.get_module(2).custom_icons[0].text["en"] == "New"
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Urgent"


def translation_overrides_a_form_badge(authoring, app_id):
    """A command badge also reads its own effective generated locale."""
    from lxml import etree

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    key = "forms.m2f0.badge"
    ops.set_json(authoring, app_id, "/modules/2/forms/0/custom_icons", [
        {"doc_type": "CustomIcon", "form": "badge", "text": {"en": "New"}, "xpath": ""},
    ])
    with authoring.step("variant:plain-form-badge"):
        app = operations.held_app(authoring.state, app_id)
        assert parse_app_strings(app.create_app_strings("en"))[key] == "New"
        suite = etree.fromstring(app.create_suite())
        assert suite.xpath(f"//command/display/text[@form='badge']/locale[@id='{key}']")
    translations = dict(app.translations)
    translations["en"] = {**translations.get("en", {}), key: "Urgent"}
    ops.set_json(authoring, app_id, "/translations", translations)
    with authoring.step("variant:overridden-form-badge"):
        app = operations.held_app(authoring.state, app_id)
        assert app.get_module(2).get_form(0).custom_icons[0].text["en"] == "New"
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Urgent"


def translation_overrides_a_lookup_heading(authoring, app_id):
    """Lookup Results uses a separate generated heading beside the configured label."""
    from lxml import etree

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations
    from proof.matrix.variants.menus_and_case_lists import fixed_text_callout_with_confidence

    key = "case_lists.m0.callout.header"
    fixed_text_callout_with_confidence(authoring, app_id)
    with authoring.step("variant:plain-lookup-heading"):
        app = operations.held_app(authoring.state, app_id)
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Confidence"
        assert etree.fromstring(app.create_suite()).xpath(f"//header/text/locale[@id='{key}']")
    translations = dict(app.translations)
    translations["en"] = {**translations.get("en", {}), key: "Match score"}
    ops.set_json(authoring, app_id, "/translations", translations)
    with authoring.step("variant:overridden-lookup-heading"):
        app = operations.held_app(authoring.state, app_id)
        assert app.get_module(0).case_details.short.lookup_field_header["en"] == "Confidence"
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Match score"


def translation_overrides_a_search_group_heading(authoring, app_id):
    """A grouped Search heading has native generated wording of its own."""
    _translation_overrides_a_search_group_heading(authoring, app_id, "group_header_0")


def translation_overrides_a_saved_legacy_search_group_heading(authoring, app_id):
    """The live legacy group key in hq-search/grouped-fields still owns its native heading."""
    _translation_overrides_a_search_group_heading(authoring, app_id, "g")


def translation_competes_with_a_saved_legacy_search_group_heading(authoring, app_id):
    """The old active heading also has separate wording stored under its dormant current key."""
    translation_overrides_a_saved_legacy_search_group_heading(authoring, app_id)
    with authoring.step("variant:dormant-canonical-heading-wording"):
        ops.upload_commcare_translation(authoring.state, app_id, "search_property.m0.group_header_0", "Other saved words")


def translation_competes_with_a_legacy_heading_in_two_languages(authoring, app_id):
    """A competing key with a second build language needs its own fallback evidence."""
    translation_competes_with_a_saved_legacy_search_group_heading(authoring, app_id)
    ops.set_json(authoring, app_id, "/langs", ["en", "es"])
    ops.set_json(authoring, app_id, "/build_langs", ["en", "es"])


def a_legacy_search_group_competes_with_a_second_language_override(authoring, app_id):
    """The dormant key has separate words in the second build language."""
    from proof.hq import operations

    translation_competes_with_a_legacy_heading_in_two_languages(authoring, app_id)
    app = operations.held_app(authoring.state, app_id)
    translations = dict(app.translations)
    translations["es"] = {
        **translations.get("es", {}),
        "search_property.m0.group_header_0": "Otros datos",
    }
    ops.set_json(authoring, app_id, "/translations", translations)


def a_legacy_search_group_competes_with_a_named_installation(authoring, app_id):
    """The additional Spanish-only installation keeps a separate default locale."""
    a_legacy_search_group_competes_with_a_second_language_override(authoring, app_id)
    ops.set_json(authoring, app_id, "/build_profiles", {
        "spanish": {"doc_type": "BuildProfile", "name": "Spanish", "langs": ["es"]},
    })


def a_search_group_uses_a_positional_legacy_heading(authoring, app_id):
    """The saved position identifies a different slot from its actual row."""
    _translation_overrides_a_search_group_heading(authoring, app_id, "group_header_8")


def translation_duplicates_a_saved_legacy_search_group_heading(authoring, app_id):
    """The live heading and its dormant current key store the same wording."""
    translation_overrides_a_saved_legacy_search_group_heading(authoring, app_id)
    with authoring.step("variant:duplicate-canonical-heading-wording"):
        ops.upload_commcare_translation(authoring.state, app_id, "search_property.m0.group_header_0", "Find a client")


def legacy_search_heading_override_without_a_second_language_label(authoring, app_id):
    """A live legacy heading has an override and no ordinary label in a second build language."""
    translation_overrides_a_saved_legacy_search_group_heading(authoring, app_id)
    ops.set_json(authoring, app_id, "/langs", ["en", "es"])
    ops.set_json(authoring, app_id, "/build_langs", ["en", "es"])


def _translation_overrides_a_search_group_heading(authoring, app_id, group):
    from lxml import etree

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations
    from proof.matrix.variants.case_search import _grouped_search_rows

    key = f"search_property.m0.{group}"
    ops.set_json(authoring, app_id, "/modules/0/search_config/properties", _grouped_search_rows(authoring, app_id, "Local details", key=group))
    with authoring.step("variant:plain-search-group-heading"):
        app = operations.held_app(authoring.state, app_id)
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Local details"
        assert etree.fromstring(app.create_suite()).xpath(f"//group/display/text/locale[@id='{key}']")
    with authoring.step("variant:upload-search-group-heading"):
        ops.upload_commcare_translation(authoring.state, app_id, key, "Find a client")
    with authoring.step("variant:overridden-search-group-heading"):
        app = operations.held_app(authoring.state, app_id)
        assert app.get_module(0).search_config.properties[0].label["en"] == "Local details"
        assert parse_app_strings(app.create_app_strings("en"))[key] == "Find a client"


def every_form_deleted(authoring, app_id):
    """The first menu's case list offered as a menu item of its own (``case_list``, shown, labelled), and then each
    of its forms deleted through the form's own delete (``views/forms.py::delete_form``), which takes the form out
    of its menu and keeps its source among the app's attachments for the undo (``Application.delete_form`` saves a
    ``DeleteFormRecord`` and removes no attachment), so HQ's source read serves sources no form of the app names.
    The menu item keeps the menu one a worker opens with no form in it."""
    from proof.hq import operations

    ops.set_json(authoring, app_id, "/modules/0/case_list/show", True)
    ops.set_json(authoring, app_id, "/modules/0/case_list/label", {"en": "Browse cases"})
    with authoring.step("variant:every-form-deleted"):
        module = operations.held_app(authoring.state, app_id).get_module(0)
        forms = [form.unique_id for form in module.get_forms()]
        for form in forms:
            body, content_type = ops.form_body([])
            ops.post(
                authoring,
                "delete_form",
                [app_id, module.unique_id, form],
                body,
                content_type,
                f"the deletion of form {form}",
                redirects=True,
            )


def web_apps_logo(authoring, app_id):
    """The lane's stand-in picture uploaded to the Web Apps logo slot through the settings page's logo uploader
    (``hqmedia/views.py::ProcessLogoFileUploadView``, which maps it at
    ``jr://file/commcare/logo/data/hq_logo_web_apps.png`` and names that path in ``logo_refs``)."""
    from django.core.files.uploadedfile import SimpleUploadedFile
    from django.test.client import BOUNDARY, MULTIPART_CONTENT, encode_multipart

    from proof.matrix import media

    path = f"jr://file/commcare/logo/data/{WEB_APPS_LOGO}.png"
    with authoring.step(f"variant:web-apps-logo:{path}", path.encode()):
        body = encode_multipart(
            BOUNDARY,
            {"Filedata": SimpleUploadedFile(f"{WEB_APPS_LOGO}.png", media.stand_in(path), content_type="image/png")},
        )
        ops.post(
            authoring, "hqmedia_uploader_logo", [app_id, WEB_APPS_LOGO], body, MULTIPART_CONTENT, f"the logo at {path}"
        )


# A suite the settings page's Custom Suite field holds, which no build of the app reads while it builds its own.
CUSTOM_SUITE = '<?xml version="1.0" encoding="UTF-8"?>\n<suite version="1"/>\n'


def custom_suite_kept_unused(authoring, app_id):
    """A custom suite stored as the app's ``custom_suite.xml`` attachment, as the settings page's Custom Suite field
    stores it (``views/apps.py::edit_commcare_settings`` calls ``Application.set_custom_suite``), the app still
    building its own suite (``use_custom_suite`` is false). HQ's source read serves it among the attachments
    (``Application.export_json``, ``get_attachments``)."""
    from proof.hq import operations

    with authoring.step("variant:custom-suite", CUSTOM_SUITE.encode()):
        operations.held_app(authoring.state, app_id).set_custom_suite(CUSTOM_SUITE)


def choose_grid_first_menu(authoring, app_id):
    from proof.matrix.bases import _pages

    _pages.save_settings(authoring, app_id, attributes={"use_grid_menus": True})


def choose_grid_form_menus(authoring, app_id):
    from proof.matrix.bases import _pages

    _pages.save_settings(authoring, app_id, attributes={"grid_form_menus": "all"})
