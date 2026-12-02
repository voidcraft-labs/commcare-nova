"""Read sparse Search headings using a pinned HQ build and its profile language order."""

from dataclasses import replace

from corehq import privileges
from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.editors import pages
from proof.editors.conftest import corpus_document, write_evidence
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.check import hq_check
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.author import READER
from proof.matrix.authoring import Authoring
from proof.observe import publish


def test_legacy_search_heading_override_keeps_its_locale_and_profile_fallback(hq, editor_driver):
    document = corpus_document("hq-search")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"BUILD_PROFILES"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("search-heading:source", b"hq-search"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        author = Authoring(unit, {}, document.id, driver=editor_driver, operation=unit.operation)
        registry.named_change("legacy_search_heading_override_without_a_second_language_label")(author, app_id)
        heading = "search_property.m0.g"
        dormant = "search_property.m0.group_header_0"
        ops.set_json(author, app_id, "/langs", ["en", "es", "fr"])
        ops.set_json(author, app_id, "/build_langs", ["en", "es", "fr"])
        ops.set_json(author, app_id, "/build_profiles", {
            "french-first": {
                "doc_type": "BuildProfile", "name": "French first", "langs": ["fr", "es"],
            },
            "english-first": {
                "doc_type": "BuildProfile", "name": "English first", "langs": ["en", "fr"],
            },
        })
        ops.set_json(author, app_id, "/modules/0/search_config/properties/0/label",
                     {"en": "Local details", "es": "Información local"})
        ops.set_json(author, app_id, "/translations", {
            "en": {heading: "Find a client"},
            "fr": {dormant: "Dormant"},
        })

        app = operations.held_app(unit, app_id)
        suite = etree.fromstring(app.create_suite())
        assert suite.xpath(f"//group/display/text/locale[@id='{heading}']")
        assert not suite.xpath(f"//locale[@id='{dormant}']")
        localized, defaults = _tables(app, heading)
        assert localized == {"en": "Find a client", "es": "Información local", "fr": "Local details"}
        assert defaults == {None: "Find a client", "french-first": "Información local", "english-first": "Find a client"}
        original_menu = app.get_module(0).unique_id
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with unit.operation("search-heading:credential", b"locales"):
                credential = operations.seed_api_user(unit, READER)
            answers = retain.app_reads(author, app_id, credential)
            project_data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, project_data, media, registry.base(document.id), claims="full")
            [read] = retain.run_bundle([{
                "id": "search-heading-profile-locales", "mode": "first-read", "input": source,
                "emitApplication": {"appId": app_id, "domain": unit.domain},
            }])
            assert read["kind"] == "read", read.get("findings")
            application = read["application"]
            assert application["translations"]["en"][dormant] == "Find a client"
            assert dormant not in application["translations"].get("fr", {})
            assert application["modules"][0]["search_config"]["properties"][0]["label"] == {
                "en": "Local details", "es": "Información local",
            }
            with unit.operation("search-heading:publish", b"locales"):
                outcome = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert outcome.status == 200 and outcome.response["success"], outcome

        with unit.operation("search-heading:editor", b"locales"):
            reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, original_menu)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        again = operations.held_app(unit, app_id)
        assert again.get_module(0).unique_id == original_menu
        suite = etree.fromstring(again.create_suite())
        assert suite.xpath(f"//group/display/text/locale[@id='{dormant}']")
        assert not suite.xpath(f"//group/display/text/locale[@id='{heading}']")
        assert _tables(again, dormant) == (localized, defaults)
        write_evidence("legacy-search-heading-profile-locales", {
            "publishedApp": app_id, "menu": original_menu, "editorSave": reopened.save.status,
            "localized": localized,
            "defaults": {profile or "whole-app": value for profile, value in defaults.items()},
        })


def _tables(app, heading):
    localized = {
        code: parse_app_strings(app.create_app_strings(code)).get(heading)
        for code in ("en", "es", "fr")
    }
    defaults = {
        profile: parse_app_strings(app.create_app_strings("default", profile)).get(heading)
        for profile in (None, "french-first", "english-first")
    }
    return localized, defaults
