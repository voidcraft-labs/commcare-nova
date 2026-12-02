"""Compare the actual bilingual native labels before and after a Search group is rekeyed."""

import pytest
from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.hq import operations
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq

OLD = "search_property.m0.g"
CANONICAL = "search_property.m0.group_header_0"


@pytest.mark.parametrize(
    ("variant_name", "spanish_override", "profile"),
    [
        ("translation_competes_with_a_legacy_heading_in_two_languages", False, None),
        ("a_legacy_search_group_competes_with_a_second_language_override", True, None),
        ("a_legacy_search_group_competes_with_a_named_installation", True, "spanish"),
    ],
    ids=["english-only", "english-and-spanish", "named-spanish-installation"],
)
def test_bilingual_legacy_search_group_uses_the_same_words_after_rekey(
    hq, webapps_documents, evidence, variant_name, spanish_override, profile,
):
    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        authoring = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        app_id = project.app_id
        registry.named_change(variant_name)(authoring, app_id)

        def observe():
            app = operations.held_app(project.unit, app_id)
            suite = etree.fromstring(app.create_suite(build_profile_id=profile))
            active, = [
                key for key in suite.xpath("//group/display/text/locale/@id")
                if key in {OLD, CANONICAL}
            ]
            tables = {
                code: parse_app_strings(app.create_app_strings(code))
                for code in ["en", "es", "default"]
            }
            if profile is not None:
                tables["profile-default"] = parse_app_strings(app.create_app_strings("default", build_profile_id=profile))
            return {
                "key": active,
                "stored": app.translations,
                "active": {code: table.get(active) for code, table in tables.items()},
                "headings": {
                    code: {key: table.get(key) for key in [OLD, CANONICAL]}
                    for code, table in tables.items()
                },
            }

        before = observe()
        app = operations.held_app(project.unit, app_id)
        rows = [row.to_json() for row in app.modules[0].search_config.properties]
        for row in rows:
            if row.get("group_key") == "g":
                row["group_key"] = "group_header_0"
                if row.get("is_group"):
                    row["name"] = "group_header_0"
        ops.set_json(authoring, app_id, "/modules/0/search_config/properties", rows)
        stock = observe()
        translations = {
            code: dict(entries)
            for code, entries in operations.held_app(project.unit, app_id).translations.items()
        }
        translations["en"][CANONICAL] = translations["en"].pop(OLD)
        if spanish_override:
            assert translations["es"].pop(CANONICAL) == "Otros datos"
            assert stock["active"]["es"] == "Otros datos"
        ops.set_json(authoring, app_id, "/translations", translations)
        after = observe()
        evidence("bilingual-search-group-fallback", {"legacy": before, "stock": stock, "rekeyed": after})
        assert before["key"] == OLD and after["key"] == CANONICAL
        assert stock["active"]["en"] == "Other saved words"
        assert before["active"]["en"] == after["active"]["en"] == "Find a client"
        assert before["active"] == after["active"]


def test_out_of_range_legacy_search_heading_keeps_the_same_words_after_rekey(
    hq, webapps_documents, evidence,
):
    old = "search_property.m0.group_header_8"
    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        authoring = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        app_id = project.app_id
        registry.named_change("a_search_group_uses_a_positional_legacy_heading")(authoring, app_id)

        def observe(key):
            app = operations.held_app(project.unit, app_id)
            suite = etree.fromstring(app.create_suite())
            (active,) = [locale for locale in suite.xpath("//group/display/text/locale/@id")
                         if locale in {old, CANONICAL}]
            assert active == key
            return [parse_app_strings(app.create_app_strings(language))[key]
                    for language in ["en", "default"]]

        before = observe(old)
        assert before == ["Find a client", "Find a client"]
        app = operations.held_app(project.unit, app_id)
        rows = [row.to_json() for row in app.modules[0].search_config.properties]
        for row in rows:
            if row.get("group_key") == "group_header_8":
                row["group_key"] = "group_header_0"
                if row.get("is_group"):
                    row["name"] = "group_header_0"
        ops.set_json(authoring, app_id, "/modules/0/search_config/properties", rows)
        ops.set_json(authoring, app_id, "/translations", {"en": {CANONICAL: before[0]}})
        after = observe(CANONICAL)
        assert after == before
        evidence("positional-search-group-wording", {"legacy": before, "rekeyed": after})


@pytest.mark.parametrize("at_end", [False, True], ids=["before-a-heading", "after-the-last-heading"])
def test_web_apps_keeps_or_hides_ungrouped_search_fields_by_position(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, at_end,
):
    """Read the saved layout, Formplayer payload and actual worker screen."""
    from proof.editors import pages
    from proof.webapps import steps
    from proof.webapps.session import Session
    from proof.webapps.test_search import _menu_requests

    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        native = operations.held_app(project.unit, project.app_id)
        rows = [row.to_json() for row in native.modules[0].search_config.properties]
        first_prompt = rows.pop(1)
        assert rows[0]["is_group"] and first_prompt["name"] == "first_name"
        first_prompt["group_key"] = ""
        first_prompt["default_value"] = "'Synthetic initial'"
        rows.insert(len(rows) if at_end else 0, first_prompt)
        ops.set_json(author, project.app_id, "/modules/0/search_config/properties", rows)
        with project.released(
            formplayer_runner, driver=editor_driver, saves=((pages.CASE_LIST, project.module_id(0)),),
        ) as release:
            retained = release.doc["modules"][0]["search_config"]["properties"]
            (plain,) = (row for row in retained if row.get("name") == "first_name")
            if at_end:
                assert plain.get("group_key") == retained[-2].get("group_key"), retained
                assert plain.get("group_key"), retained
            else:
                assert not plain.get("group_key"), retained
            run = Session(release, editor_driver).run([
                *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                {"eval": """() => [...document.querySelectorAll('#query-list-contents .query-caption label')]
                    .filter(label => label.getClientRects().length).map(label => label.textContent.trim())"""},
                *steps.run_search(), steps.SCREEN,
            ], deadline=60)
            candidates = [exchange.json() for exchange in run.formplayer
                          if exchange.status == 200 and exchange.response.lstrip().startswith(b"{")]
            queries = [row.get("queryResponse") or row for row in candidates
                       if isinstance(row, dict) and (row.get("type") == "query" or row.get("queryResponse"))]
            displays = [entry for query in queries for entry in query.get("displays", [])
                        if entry.get("id") == "first_name"]
            assert displays and all(bool(entry.get("groupKey")) == at_end for entry in displays), queries
            visible = run.value(-len(steps.run_search()) - 2)
            sent = [row["inputs"] for req in _menu_requests(run) if req["searched"]
                    for row in req["queryData"].values() if isinstance(row, dict) and row.get("execute")]
            evidence("ungrouped-leading-search-field", {
                "plainPrompt": displays, "visiblePrompts": visible, "submitted": sent,
            })
            assert not run.page_errors and not run.dialogs
            assert visible == (["Record name", "Name"] if at_end else ["Record name"])
            assert len(sent) == 1, sent
            assert sent[0].get("first_name") == ("Synthetic initial" if at_end else None)
