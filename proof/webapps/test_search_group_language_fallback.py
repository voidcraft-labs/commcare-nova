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
def test_hq_build_requires_each_prompt_to_be_grouped_when_a_heading_exists(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, at_end,
):
    """An editor save is insufficient when the app has an unassigned prompt."""
    from proof.editors import pages
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        native = operations.held_app(project.unit, project.app_id)
        rows = [row.to_json() for row in native.modules[0].search_config.properties]
        first_prompt = rows.pop(1)
        assert rows[0]["is_group"] and first_prompt["name"] == "first_name"
        first_prompt["group_key"] = ""
        at = len(rows) if at_end else 0
        rows.insert(at, first_prompt)
        ops.set_json(author, project.app_id, "/modules/0/search_config/properties", rows)
        with pytest.raises(webapps_hq.ReleaseRefused, match="invalid grouping from ungrouped search property") as refusal:
            with project.released(
                formplayer_runner, driver=editor_driver, saves=((pages.CASE_LIST, project.module_id(0)),),
            ):
                pytest.fail("HQ built an app with an unassigned Search prompt and a heading")
        assert "first_name" in str(refusal.value)
        evidence("ungrouped-search-build-refusal", {"atEnd": at_end, "error": str(refusal.value)})

        rows.pop(at)
        if at_end:
            first_prompt["group_key"] = rows[-1]["group_key"]
            rows.append(first_prompt)
        else:
            first_prompt["group_key"] = rows[0]["group_key"]
            rows.insert(1, first_prompt)
        ops.set_json(author, project.app_id, "/modules/0/search_config/properties", rows)
        with project.released(
            formplayer_runner, driver=editor_driver, saves=((pages.CASE_LIST, project.module_id(0)),),
        ) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                {"eval": """() => [...document.querySelectorAll('#query-list-contents .query-caption label')]
                    .filter(label => label.getClientRects().length).map(label => label.textContent.trim())"""},
            ], deadline=60)
            visible = run.value(-1)
            evidence("assigned-search-prompts", {"atEnd": at_end, "visiblePrompts": visible})
            assert not run.page_errors and not run.dialogs
            assert visible == (["Record name", "Name"] if at_end else ["Name", "Record name"])


@pytest.mark.parametrize("layout", ["blank", "shared-current", "shared-legacy"])
def test_search_heading_wording_that_the_hq_editor_keeps_and_web_apps_shows(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, layout,
):
    from proof.editors import pages
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        app = operations.held_app(project.unit, project.app_id)
        rows = [row.to_json() for row in app.get_module(0).search_config.properties]
        heading = rows[0]["group_key"] if layout != "shared-legacy" else "account"
        if layout == "blank":
            rows[0]["label"] = {"en": ""}
        else:
            rows[0].update({"name": heading, "group_key": heading})
            rows[1]["group_key"] = heading
            rows.append({
                "doc_type": "CaseSearchProperty", "name": heading, "label": {"en": "Account code"},
                "group_key": rows[-1]["group_key"], "exclude": True,
            })
        ops.set_json(author, project.app_id, "/modules/0/search_config/properties", rows)
        with project.released(
            formplayer_runner, driver=editor_driver, saves=((pages.CASE_SEARCH, project.module_id(0)),),
        ) as release:
            stored = release.doc["modules"][0]["search_config"]["properties"]
            assert stored[0]["name"] == stored[0]["group_key"] == heading, stored
            if layout != "blank":
                assert stored[-1]["name"] == heading and stored[-1]["label"]["en"] == "Account code"
            run = Session(release, editor_driver).run([
                *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                {"eval": """() => {
                    const visible = (selector) => [...document.querySelectorAll(selector)]
                        .filter(el => el.getClientRects().length).map(el => el.textContent.trim());
                    return {headings: visible('.search-query-group-header-label'),
                            prompts: visible('#query-list-contents .query-caption label')};
                }"""},
            ])
        observed = run.value(-1)
        evidence("search-heading-wording", {"layout": layout, "observed": observed})
        assert not run.page_errors and not run.dialogs
        assert [name for name in observed["headings"] if name] == (
            ["Case details"] if layout == "blank" else ["Account code", "Case details"]
        )
        assert observed["prompts"] == ["Name", "Record name"] + ([] if layout == "blank" else ["Account code"])
