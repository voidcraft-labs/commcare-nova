"""Check the actual HQ media package for a translated menu recording."""

import pytest
from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings


def test_a_menu_audio_override_needs_an_ordinary_carrier(hq, webapps_documents, evidence):
    """HQ keeps the English locale's file name while pruning an unused recording."""
    from dataclasses import replace

    from corehq import privileges
    from corehq.apps.accounting import utils as accounting

    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.webapps import hq as webapps_hq

    document = webapps_documents["hq-media"]
    key = "modules.m0.audio"
    path = "jr://file/commcare/audio/data/animal_name.mp3"
    observed = {}

    def with_build_profiles(configuration):
        return replace(configuration, privileges=configuration.privileges | {"BUILD_PROFILES"})

    for carrier in [None, "en", "fr", "masked-fr"]:
        with webapps_hq.authored_project(document, "A", configure=with_build_profiles) as project:
            assert accounting.domain_has_privilege(project.unit.domain, privileges.BUILD_PROFILES)
            author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            registry.named_change("menu_audio_override_with_only_a_map_entry")(author, project.app_id)
            if carrier is not None:
                ops.set_json(author, project.app_id, "/langs", ["en", "fr", "es"])
                if carrier == "masked-fr":
                    from proof.matrix.bases.hq_media import FORM_AUDIO
                    ops.set_json(author, project.app_id, "/modules/0/forms/0/media_audio", {
                        "en": FORM_AUDIO, "fr": path,
                    })
                    ops.set_json(author, project.app_id, "/modules/0/forms/0/use_default_audio_for_all", True)
                else:
                    ops.set_json(author, project.app_id, "/modules/0/forms/0/media_audio", {carrier: path})
            profiles = {
                "both": {"doc_type": "BuildProfile", "name": "Both", "langs": ["en", "fr"]},
                "english": {"doc_type": "BuildProfile", "name": "English", "langs": ["en"]},
                "field": {"doc_type": "BuildProfile", "name": "Field", "langs": ["en", "es"]},
            }
            if carrier is not None:
                ops.set_json(author, project.app_id, "/build_profiles", profiles)
            native = operations.held_app(project.unit, project.app_id)
            locale = parse_app_strings(native.create_app_strings("en"))[key]
            if carrier == "masked-fr":
                from proof.matrix.bases.hq_media import FORM_AUDIO
                form_audio = "forms.m0f0.audio"
                assert parse_app_strings(native.create_app_strings("fr"))[form_audio] == FORM_AUDIO
            if carrier is not None:
                for profile, expected in profiles.items():
                    assert native.get_build_langs(profile) == expected["langs"]
                    assert parse_app_strings(native.create_app_strings("en", profile))[key] == path
            # Without BUILD_PROFILES, HQ ignores profile languages when it packs media.
            mapped_kind = native.multimedia_map[path].media_type
            def packaged(profile=None):
                media_suite = etree.fromstring(native.create_media_suite(build_profile_id=profile))
                return any(
                    location.endswith("/data/animal_name.mp3")
                    for location in media_suite.xpath("./media/resource/location/text()")
                )

            included = packaged()
            named_packages = {profile: packaged(profile) for profile in profiles} if carrier else {}
            observed[str(carrier)] = {
                "locale": locale,
                "packaged": included,
                "mapping": mapped_kind,
                "namedPackages": named_packages,
            }
            assert mapped_kind == "CommCareAudio"
            assert locale == path
            assert included == (carrier is not None), observed
            if carrier is not None:
                assert named_packages == {
                    "both": True, "english": carrier == "en", "field": carrier == "en",
                }, observed
    evidence("ordinary-nav-audio-carrier", observed)


def test_web_apps_resolves_a_generated_menu_audio_address_through_its_release(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """A generated value replaces the ordinary source, even when it supplies no playable file."""
    from dataclasses import replace

    from corehq.apps.cloudcare.utils import get_web_apps_available_to_user

    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.webapps import hq as webapps_hq, steps
    from proof.webapps.session import Session

    document = webapps_documents["hq-media"]
    ordinary = "jr://file/commcare/audio/data/animal_name.mp3"
    invalid = "not-an-installation-file"
    heading_audio = {
        "eval": """() => [...document.querySelectorAll('#menu-region .js-module-audio source')]
            .map(source => source.getAttribute('src'))""",
    }
    observed = {}
    def web_apps(configuration):
        return replace(configuration, privileges=configuration.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    editor_driver.start()
    for name in ("ordinary", "locale-whitespace", "android-path-alias", "no-file", "http-address",
                 "https-address-without-mapping", "cr-suffix", "relative-source-note", "blank-address"):
        with webapps_hq.authored_project(document, "A", configure=web_apps) as project:
            author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            registry.named_change("menu_audio_override_with_a_nonfile_value")(author, project.app_id)
            ops.set_json(author, project.app_id, "/cloudcare_enabled", True)
            if name == "ordinary":
                address = ordinary
            elif name == "locale-whitespace":
                address = ordinary + " "
            elif name == "android-path-alias":
                address = ordinary.replace("/animal_name.mp3", "/../data/animal_name.mp3")
            elif name == "no-file":
                address = invalid
            elif name == "blank-address":
                address = " \t"
            elif name == "relative-source-note":
                address = "./visit.mp3"
            else:
                from proof.hq import operations

                media = operations.held_app(project.unit, project.app_id).multimedia_map[ordinary]
                origin = editor_driver.ready["origin"]
                address = f"{origin}/hq/multimedia/file/{media.media_type}/{media.multimedia_id}/animal_name.mp3"
                assert address.startswith("http://")
                if name == "https-address-without-mapping":
                    address = "https://" + address.removeprefix("http://")
            stored = f"{address}\rsource note" if name in {"cr-suffix", "relative-source-note"} else address
            ops.set_json(author, project.app_id, "/translations", {"en": {"modules.m0.audio": stored}})
            with project.released(formplayer_runner, label=name) as release:
                assert release.doc["translations"]["en"]["modules.m0.audio"] == stored
                assert ordinary in release.doc["multimedia_map"]
                with release.run("generated-menu-audio:listed"):
                    listed = get_web_apps_available_to_user(release.domain, release.worker)
                    assert any(app["_id"] == release.build_id for app in listed), {
                        "cloudcare_enabled": release.doc["cloudcare_enabled"],
                        "available": [app["name"] for app in listed],
                    }
                run = Session(release, editor_driver).run(
                    [*steps.open_app(release.doc["name"]), *steps.arrive(any_screen=True), heading_audio],
                    worker_language="en", deadline=50,
                )
                assert not run.page_errors, run.page_errors
                actual = run.value(-1)
                assert actual, run.outcomes
                observed[name] = actual
                if name in ("ordinary", "locale-whitespace"):
                    assert any(src.endswith("/animal_name.mp3") for src in actual if src), actual
                elif name in ("http-address", "cr-suffix"):
                    assert address in actual, actual
                else:
                    assert "" in actual, actual
                    assert not any(src.endswith("/animal_name.mp3") for src in actual if src), actual
    evidence("generated-menu-audio-address", observed)


@pytest.mark.parametrize(("french_hint", "hidden_carrier"), [
    (None, False), ("text-absent", False), ("image-absent", False), ("missing-file", False),
    (None, True), ("image-absent", True), ("different-file", True),
], ids=[
    "one-language", "missing-text", "missing-image", "missing-file", "unshown-control", "unshown-control-named-installs",
    "unshown-control-with-a-distinct-translation",
])
def test_hq_packages_a_menu_picture_whose_only_carrier_is_a_question_hint(
    hq, editor_driver, webapps_documents, evidence, french_hint, hidden_carrier,
):
    """An unshown form label or a hint can supply a different control's file."""
    from base64 import b64decode
    from copy import deepcopy
    from dataclasses import replace

    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_media_upload, nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.webapps import hq as webapps_hq

    def configure(config):
        return replace(config, privileges=config.privileges | {"BUILD_PROFILES", webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(webapps_documents["hq-media"], "A", configure=configure) as project:
        app = operations.held_app(project.unit, project.app_id)
        [hint] = [path for path in app.multimedia_map if path.endswith("/note_count_hint.png")]
        [unused] = [path for path in app.multimedia_map if path.endswith("/unused_picture.png")]
        [alternate] = [path for path in app.multimedia_map if path.endswith("/animal_name.png")]
        author = Authoring(project.unit, {}, "hq-media", editor_driver, project.unit.operation)
        translations = {lang: dict(entries) for lang, entries in app.translations.items()}
        translations.setdefault("en", {}).update({"modules.m0.icon": hint, "modules.m1.icon": unused})
        if french_hint is not None:
            translations.setdefault("fr", {})["modules.m0.icon"] = hint
            ops.set_json(author, project.app_id, "/langs", ["en", "fr"])
            ops.set_json(author, project.app_id, "/build_profiles", {
                "english": {"doc_type": "BuildProfile", "name": "English", "langs": ["en"]},
                "french": {"doc_type": "BuildProfile", "name": "French", "langs": ["fr"]},
            })

            def edit(root, _form):
                [english] = root.xpath("//*[local-name()='translation' and @lang='en']")
                french = deepcopy(english)
                french.set("lang", "fr")
                french.attrib.pop("default", None)
                english.addnext(french)
                media, = french.xpath("./*/*[local-name()='value' and @form='image' and text()=$hint]", hint=hint)
                text = media.getparent()
                if french_hint == "text-absent":
                    french.remove(text)
                elif french_hint == "image-absent":
                    text.remove(media)
                elif french_hint == "different-file":
                    media.text = alternate
                else:
                    media.text = "jr://file/commcare/image/data/absent-hint.png"

            ops.set_form_source(author, project.app_id, 1, 0, edit, what="vary a French hint's file")
        if hidden_carrier:
            def keep_media_in_unshown_label(root, _form):
                [value] = root.xpath("//*[local-name()='translation' and @lang='en']/*/*[local-name()='value' and @form='image' and text()=$hint]", hint=hint)
                text_id = value.getparent().get("id")
                [model] = root.xpath("//*[local-name()='model']")
                [data] = model.xpath("./*[local-name()='instance'][not(@src)][1]/*")
                [body] = root.xpath("//*[local-name()='body']")
                [old_hint] = body.xpath(".//*[local-name()='hint' and contains(@ref, $id)]", id=text_id)
                space = etree.QName(model).namespace
                node = "menu_picture_resource"
                path = f"/{etree.QName(data).localname}/{node}"
                etree.SubElement(data, f"{{{etree.QName(data).namespace}}}{node}")
                etree.SubElement(model, f"{{{space}}}bind", {
                    "nodeset": path, "type": "xsd:string", "relevant": "false()",
                })
                control = etree.SubElement(body, f"{{{space}}}input", ref=path)
                etree.SubElement(control, f"{{{space}}}label", ref=old_hint.get("ref"))
                old_hint.getparent().remove(old_hint)
            ops.set_form_source(author, project.app_id, 1, 0, keep_media_in_unshown_label, what="attach the same file to an unshown control")
            saved = ops.builder_save(author, project.app_id, 1, 0)
            assert saved.saved and not saved.page_errors, saved
        ops.set_json(author, project.app_id, "/translations", translations)
        if french_hint == "missing-file":
            ops.set_json(author, project.app_id, "/cloudcare_enabled", True)

        def package(app, profile=None):
            suite = etree.fromstring(app.create_media_suite(build_profile_id=profile))
            return list(suite.xpath("./media/resource/location/text()"))

        def keeps_hint(paths):
            return any(path.endswith("/data/note_count_hint.png") for path in paths)

        def named(app):
            if french_hint is None:
                return {}
            return {language: keeps_hint(package(app, language)) for language in ["english", "french"]}
        app = operations.held_app(project.unit, project.app_id)
        strings = parse_app_strings(app.create_app_strings("en"))
        assert strings["modules.m0.icon"] == hint
        assert strings["modules.m1.icon"] == unused
        assert hint in app.get_module(1).get_form(0).all_media_paths(lang="en")
        assert hint not in app.get_module(0).all_media_paths(lang="en")
        locations = package(app)
        original_profiles = named(app)
        evidence("hint-carries-menu-picture", {"paths": locations, "named": original_profiles, "menuPicture": hint})
        if french_hint is not None:
            # Saving the new label in Vellum fills its missing French value.
            expected_french = hidden_carrier and french_hint != "different-file"
            assert original_profiles == {"english": True, "french": expected_french}, original_profiles
        assert keeps_hint(locations), locations
        assert not any(path.endswith("/data/unused_picture.png") for path in locations), locations
        unit = project.unit
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("hint-carrier-reader"):
                credential = operations.seed_api_user(unit, "hint-carrier-reader@example.invalid", mobile_access=True)

        def capture_source():
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, project.app_id, credential)
                project_data, media = retain.project_data_reads(author, project.app_id, credential)
            return retain.reading_input(answers, project_data, media, registry.base("hq-media"), claims="full")

        source = capture_source()
        evidence("hint-carrier-hq-source", source)

        request = {"id": "hint-carrier", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        if french_hint == "missing-file":
            [both_platforms] = retain.run_bundle([request])
            assert both_platforms["kind"] == "account", both_platforms.get("findings")
            assert {finding["code"] for finding in both_platforms["findings"]} == {
                "expressions-and-data/a-media-reference-with-no-file-on-a-slot-android-s-install",
            }
            properties = operations.held_app(unit, project.app_id).profile.get("properties", {})
            ops.set_json(author, project.app_id, "/profile/properties", {**properties, "cc-content-valid": "yes"})
            request["input"] = capture_source()
            evidence("hint-carrier-hq-source-validation-off", request["input"])
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading.get("findings")
        doc = reading["held"][0]["found"]
        [note] = [field for field in doc["fields"].values() if field["id"] == "note_count"]
        if hidden_carrier:
            [carrier] = [field for field in doc["fields"].values() if field["id"] == "menu_picture_resource"]
            assert carrier.get("label_media", carrier.get("retainedMedia", {}).get("label", {})).get("image")
        else:
            assert note["retainedMedia"]["hint"]["image"]
        label = "Count the notes from this visit"
        [published] = retain.run_bundle([{**request, "emitApplication": {
            "appId": project.app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateField", "uuid": note["uuid"], "targetKind": note["kind"],
                "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
            }],
        }}])
        application = published["application"]
        identities = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                      for menu in app.modules]
        with author.step("publish-hint-carrier"):
            uploaded = operations.apply_upload(
                unit, nova_shaped_upload(application, application["name"], app_id=project.app_id),
            )
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        for archive in published.get("mediaUploadZips", ()):
            applied = operations.apply_media_upload(unit, project.app_id, nova_shaped_media_upload(b64decode(archive)))
            assert applied.status == 200 and applied.processing, applied
        imported = operations.held_app(unit, project.app_id)
        published_profiles = named(imported)
        evidence("hint-carries-menu-picture-published", {"profiles": published_profiles, "paths": package(imported)})
        assert published_profiles == original_profiles
        saved = ops.builder_save(author, project.app_id, 1, 0)
        assert saved.saved and not saved.page_errors and label in saved.stored_source, saved
        reopened = operations.held_app(unit, project.app_id)
        assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                for menu in reopened.modules] == identities
        assert parse_app_strings(reopened.create_app_strings("en"))["modules.m0.icon"] == hint
        assert hint in reopened.get_module(1).get_form(0).all_media_paths(lang="en")
        reopened_paths = package(reopened)
        evidence("hint-carries-menu-picture-reopened", {
            "paths": reopened_paths, "named": named(reopened), "menuPicture": hint,
        })
        assert keeps_hint(reopened_paths), reopened_paths
        if hidden_carrier:
            assert named(reopened) == original_profiles
        if french_hint == "different-file":
            assert alternate in reopened.get_module(1).get_form(0).all_media_paths(lang="fr")
        assert not any(path.endswith("/data/unused_picture.png") for path in reopened_paths), reopened_paths
