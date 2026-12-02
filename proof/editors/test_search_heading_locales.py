"""Read sparse Search headings using a pinned HQ build and its profile language order."""

from dataclasses import replace

from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.editors.conftest import corpus_document, write_evidence
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops, registry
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
        localized = {
            code: parse_app_strings(app.create_app_strings(code)).get(heading)
            for code in ("en", "es", "fr")
        }
        defaults = {
            profile: parse_app_strings(app.create_app_strings("default", profile)).get(heading)
            for profile in (None, "french-first", "english-first")
        }
        assert localized == {"en": "Find a client", "es": "Información local", "fr": "Local details"}
        assert defaults == {None: "Find a client", "french-first": "Información local", "english-first": "Find a client"}
        write_evidence("legacy-search-heading-profile-locales", {
            "localized": localized,
            "defaults": {profile or "whole-app": value for profile, value in defaults.items()},
        })
