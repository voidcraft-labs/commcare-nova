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


@pytest.mark.parametrize("layout", [
    "blank", "shared-current", "shared-legacy", "shared-later-heading", "shared-later-heading-hint",
    "occupied-positional-key",
])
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
        first_label = rows[0]["label"]["en"]
        later_heading = layout.startswith("shared-later-heading")
        occupied = layout == "occupied-positional-key"
        shared = layout.startswith("shared-")
        later_hint = "Use the number on the back" if layout.endswith("-hint") else ""
        heading = rows[0]["group_key"] if layout in {"blank", "shared-current"} else "account"
        if layout == "blank":
            rows[0]["label"] = {"en": ""}
        elif occupied:
            heading = "group_header_8"
            rows[0].update({"name": heading, "group_key": heading})
            rows[1]["group_key"] = heading
            rows.append({
                "doc_type": "CaseSearchProperty", "name": "group_header_0", "label": {"en": "Account code"},
                "hint": {"en": "Use the number on the card"}, "group_key": rows[-1]["group_key"], "exclude": True,
            })
            first_label = "Find a client"
            ops.set_json(author, project.app_id, "/translations", {"en": {f"search_property.m0.{heading}": first_label}})
        elif later_heading:
            assert rows[2]["is_group"] and rows[2]["label"]["en"] == "Case details"
            rows[2].update({"name": heading, "group_key": heading})
            if later_hint:
                rows[2]["hint"] = {"en": later_hint}
            rows[3]["group_key"] = heading
            rows.insert(2, {
                "doc_type": "CaseSearchProperty", "name": heading, "label": {"en": "Account code"},
                "hint": {"en": "Use the number on the card"}, "group_key": rows[0]["group_key"], "exclude": True,
            })
        else:
            rows[0].update({"name": heading, "group_key": heading})
            rows[1]["group_key"] = heading
            rows.append({
                "doc_type": "CaseSearchProperty", "name": heading, "label": {"en": "Account code"},
                "hint": {"en": "Use the number on the card"}, "group_key": rows[-1]["group_key"], "exclude": True,
            })
        ops.set_json(author, project.app_id, "/modules/0/search_config/properties", rows)

        def worker_read():
            with project.released(formplayer_runner) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                    {"eval": """() => {
                        const visible = (selector) => [...document.querySelectorAll(selector)]
                            .filter(el => el.getClientRects().length).map(el => el.textContent.trim());
                        return {headings: visible('.search-query-group-header-label'),
                                prompts: visible('#query-list-contents .query-caption label')};
                    }"""},
                ])
            assert not run.page_errors and not run.dialogs
            return run.value(-1)

        from corehq import privileges
        from proof.hq import redis as hq_redis
        from proof.hq.conftest import nova_shaped_upload
        from proof.hq.seams import also_granted, api_rate_limits
        from proof.matrix import retain
        from proof.matrix.author import READER

        unit, app_id = project.unit, project.app_id
        native_menu = project.module_id(0)
        native_forms = [form.unique_id for form in app.get_module(0).forms]

        def save():
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, native_menu, unit=unit)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts

        save()
        preserved = operations.held_app(unit, app_id).get_module(0).search_config.properties
        physical_heading = preserved[3 if later_heading else 0]
        assert physical_heading.name == physical_heading.group_key == heading
        if shared:
            shared_field = preserved[2 if later_heading else -1]
            assert shared_field.name == heading
            assert shared_field.label["en"] == ("Case details" if later_heading else "Account code")
            assert shared_field.label == physical_heading.label
            assert shared_field.hint == physical_heading.hint
            key = f"search_property.m0.{heading}.hint"
            hint = parse_app_strings(operations.held_app(unit, app_id).create_app_strings("en")).get(key, "")
            assert hint.strip() == (later_hint if later_heading else "Use the number on the card")
            assert physical_heading.hint.get("en", "") == hint.strip()
        observed = worker_read()
        assert observed["headings"] == (
            [first_label, "Case details"] if later_heading else
            ["Case details"] if layout == "blank" else
            [first_label if occupied else "Account code", "Case details"]
        )
        assert observed["prompts"] == (
            ["Name", "Case details", "Record name"] if later_heading else
            ["Name", "Record name"] + ([] if layout == "blank" else ["Account code"])
        )
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("search-heading:api"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def source():
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                return retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")

            def read(name, **options):
                inputs = source()
                if name == "search-heading-before":
                    evidence(f"search-heading-reader-source-{layout}", inputs)
                (result,) = retain.run_bundle([{
                    "id": f"{name}-{layout}", "mode": "first-read", "input": inputs,
                    "holds": [{"key": "app", "pointer": "", "value": None}],
                    **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key not in {"fieldParent", "refIndex"}}, result

            original, _ = read("search-heading-before")
            menu = original["moduleOrder"][0]
            groups = original["modules"][menu]["caseListConfig"]["searchInputGroups"]
            assert len(groups) == 2
            if shared:
                assert groups[1 if later_heading else 0].get("hint", "") == physical_heading.hint.get("en", "")
            groups = [groups[0], {**groups[1], "label": "Edited in Nova"}]
            _, publish = read("search-heading-edited", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{
                    "kind": "setCaseListMeta", "uuid": menu,
                    "patch": {"searchInputGroups": groups},
                }],
            })
            application = publish["application"]
            with author.step("search-heading:publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            save()
            published = operations.held_app(unit, app_id).get_module(0)
            assert published.unique_id == native_menu
            assert [form.unique_id for form in published.forms] == native_forms
            if shared:
                group = published.search_config.properties[3 if later_heading else 0]
                field = published.search_config.properties[2 if later_heading else -1]
                assert group.hint == field.hint == physical_heading.hint
                assert parse_app_strings(operations.held_app(unit, app_id).create_app_strings("en")).get(key, "").strip() == hint.strip()
            if occupied:
                group, field = published.search_config.properties[0], published.search_config.properties[-1]
                assert group.group_key != field.name == "group_header_0"
                assert field.label == {"en": "Account code"}
            after = worker_read()
            assert after == {
                "headings": [*observed["headings"][:-1], "Edited in Nova"],
                "prompts": ["Name", "Edited in Nova", "Record name"] if later_heading else observed["prompts"],
            }
            baseline, _ = read("search-heading-published")
            saved_rows = [row.to_json() for row in published.search_config.properties]
            [edited_heading] = [
                row for row in saved_rows if row.get("is_group") and row.get("label", {}).get("en") == "Edited in Nova"
            ]
            edited_heading["label"]["en"] = "Edited again in HQ"
            ops.set_json(author, app_id, "/modules/0/search_config/properties", saved_rows)
            save()
            _, change = read("search-heading-hq-change", expected=baseline, reviewChanges=True)
            review = change["review"]
            assert review["kind"] == "changes", review
            expected_module = review["target"]["moduleOrder"][0]
            reviewed = review["target"]["modules"][expected_module]["caseListConfig"]["searchInputGroups"]
            assert reviewed == [groups[0], {**groups[1], "label": "Edited again in HQ"}]
        evidence("search-heading-wording", {"layout": layout, "before": observed, "published": after,
                                            "app": app_id, "menu": native_menu, "forms": native_forms,
                                            "laterHqHeading": reviewed[1]["label"]})


@pytest.mark.parametrize("base_last", [False, True], ids=["field-last", "messages-last"])
def test_search_editor_keeps_a_field_name_that_shares_a_generated_message_key(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, base_last,
):
    from proof.editors import pages
    from proof.observe import casedata
    from proof.observe.search_address import save_search_prompts
    from proof.webapps import steps
    from proof.webapps.session import Session

    from corehq import privileges

    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.author import READER

    document = webapps_documents["hq-search"]
    suffixes = ("hint", "required.text", "validation.0.text")
    messages = ("Match by region", "Enter a region", "Use a region name")
    labels = ("Own hint field", "Own required field", "Own check field")

    def configure(app):
        app["cloudcare_enabled"] = True
        source = {
            "doc_type": "CaseSearchProperty", "name": "region", "exclude": True,
            "label": {"en": "Region"}, "hint": {"en": messages[0]},
            "required": {"doc_type": "Assertion", "test": "false()", "text": {"en": messages[1]}},
            "validations": [{"doc_type": "Assertion", "test": "true()", "text": {"en": messages[2]}}],
        }
        neighbors = [
            {"doc_type": "CaseSearchProperty", "name": f"region.{suffix}", "exclude": True,
             "label": {"en": label}}
            for suffix, label in zip(suffixes, labels, strict=True)
        ]
        app["modules"][0]["search_config"]["properties"] = [*neighbors, source] if base_last else [source, *neighbors]

    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        menu_id = save_search_prompts(project, configure)
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        ops.set_json(author, app_id, "/modules/0/search_config/default_properties", [])
        assert not operations.held_app(unit, app_id).get_module(0).search_config.default_properties

        def check_worker_copy(expected_region):
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
            app = operations.held_app(unit, app_id)
            keys = [row.name for row in app.get_module_by_unique_id(menu_id).search_config.properties]
            neighbors = [f"region.{suffix}" for suffix in suffixes]
            assert keys == ([*neighbors, "region"] if base_last else ["region", *neighbors])
            table = parse_app_strings(app.create_app_strings("en"))
            translated = [table[f"search_property.m0.region.{suffix}"].strip() for suffix in suffixes]
            assert translated == list(messages if base_last else labels)
            with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    steps.SCREEN,
                ])
            labels_seen = [prompt["label"] for prompt in run.screens[-1]["query"]["prompts"]]
            assert labels_seen == ([*messages, expected_region] if base_last else [expected_region, *labels])
            assert not run.page_errors and not run.dialogs
            return {"keys": keys, "strings": translated, "workerLabels": labels_seen}

        before = check_worker_copy("Region")
        original_identities = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                               for menu in operations.held_app(unit, app_id).modules]
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("search-message-key-order:api"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(name, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
                (result,) = retain.run_bundle([{
                    "id": name, "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}],
                    **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                doc = result["held"][0]["found"]
                return {key: value for key, value in doc.items() if key not in {"fieldParent", "refIndex"}}, result

            original, _ = read("search-message-key-order:source")
            menu_uuid = original["moduleOrder"][0]
            inputs = original["modules"][menu_uuid]["caseListConfig"]["searchInputs"]
            region = next(field for field in inputs if field["name"] == "region")
            assert region["hint"] == messages[0]
            assert region["required"]["message"] == messages[1]
            assert region["validation"]["message"] == messages[2]
            edit = "Region of the visit"
            _, publication = read("search-message-key-order:nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{
                    "kind": "updateSearchInput", "moduleUuid": menu_uuid, "uuid": region["uuid"],
                    "searchInput": {**{key: value for key, value in region.items() if key != "uuid"}, "label": edit},
                }],
            })
            application = publication["application"]
            with author.step("search-message-key-order:publish"):
                response = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert response.status == 200 and response.response["success"], response
            assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules] == original_identities
            after = check_worker_copy(edit)
            baseline, _ = read("search-message-key-order:published")

            saved_inputs = [row.to_json() for row in operations.held_app(unit, app_id).get_module(0).search_config.properties]
            next(row for row in saved_inputs if row["name"] == "region.hint")["label"]["en"] = "Own hint edited in HQ"
            ops.set_json(author, app_id, "/modules/0/search_config/properties", saved_inputs)
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused
            _, changed = read("search-message-key-order:review", expected=baseline, reviewChanges=True)
            review = changed["review"]
            assert review["kind"] == "changes", review
            target = review["target"]
            reviewed = target["modules"][target["moduleOrder"][0]]["caseListConfig"]["searchInputs"]
            updated = next(field for field in reviewed if field["name"] == "region.hint")
            assert updated["label"] == "Own hint edited in HQ"
        evidence("search-message-key-order", {"before": before, "published": after, "laterHqLabel": updated["label"]})


@pytest.mark.parametrize("layout", ["separated", "adjacent", "with-field"])
def test_hq_and_web_apps_keep_repeated_headings_with_the_same_key(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, layout,
):
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.author import READER
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        app = operations.held_app(unit, app_id)
        menu = project.module_id(0)
        forms = [(form.unique_id, form.xmlns) for form in app.get_module(0).forms]
        rows = [row.to_json() for row in app.get_module(0).search_config.properties]
        first, middle = rows[0]["group_key"], rows[2]["group_key"]
        assert rows[0]["is_group"] and rows[2]["is_group"] and first != middle
        shared_rows = [
            {**rows[0], "label": {"en": "Return visit"}},
            {"doc_type": "CaseSearchProperty", "name": "return_note", "label": {"en": "Return note"},
             "group_key": first, "exclude": True},
        ]
        insertion = 2 if layout == "adjacent" else len(rows)
        rows[insertion:insertion] = shared_rows
        if layout == "with-field":
            rows.insert(2, {"doc_type": "CaseSearchProperty", "name": first, "label": {"en": "Visit code"},
                            "group_key": first, "exclude": True})
        ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)

        def save():
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu, unit=unit)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts

        def worker():
            with project.released(formplayer_runner) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                    {"eval": """() => {
                        const visible = (selector) => [...document.querySelectorAll(selector)]
                            .filter(el => el.getClientRects().length).map(el => el.textContent.trim());
                        return {headings: visible('.search-query-group-header-label'),
                                prompts: visible('#query-list-contents .query-caption label')};
                    }"""},
                    {"eval": """async () => {
                        const headers = [...document.querySelectorAll('.search-query-group-header')];
                        const selector = headers[0].getAttribute('data-bs-target');
                        const panels = [...document.querySelectorAll(selector)];
                        const once = (event) => {
                            const deadline = AbortSignal.timeout(4000);
                            return Promise.all(panels.map(panel => new Promise(resolve => {
                                panel.addEventListener(event, resolve, {once: true, signal: deadline});
                                deadline.addEventListener('abort', resolve, {once: true});
                            })));
                        };
                        const hidden = once('hidden.bs.collapse');
                        headers[0].click();
                        await hidden;
                        const collapsed = panels.map(panel => !panel.classList.contains('show'));
                        const shown = once('shown.bs.collapse');
                        headers.findLast(header => header.getAttribute('data-bs-target') === selector).click();
                        await shown;
                        return {collapsed, expanded: panels.map(panel => panel.classList.contains('show'))};
                    }"""},
                ])
            assert not run.page_errors and not run.dialogs
            return {**run.value(-2), "disclosure": run.value(-1)}

        def check_words(value, label):
            assert value == {
                "headings": [label, "Case details"] if layout == "adjacent" else [label, "Case details", label],
                "prompts": (
                    ["Name", "Return note", "Record name"] if layout == "adjacent" else
                    ["Name", label, "Record name", "Return note"] if layout == "with-field" else
                    ["Name", "Record name", "Return note"]
                ),
                "disclosure": {"collapsed": [True] * (1 if layout == "adjacent" else 2),
                               "expanded": [True] * (1 if layout == "adjacent" else 2)},
            }

        save()
        held = operations.held_app(unit, app_id).get_module(0).search_config.properties
        keys = [row.group_key for row in held if row.is_group]
        assert keys == ([first, first, middle] if layout == "adjacent" else [first, middle, first])
        before = worker()
        check_words(before, "Return visit")
        evidence("separated-search-headings-share-key" if layout == "separated" else f"search-headings-share-key-{layout}", {
            "keys": keys, "labels": [row.label for row in held if row.is_group], **before,
        })

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("repeated-search-headings:api"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                inputs = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
                if stage == "source":
                    evidence(f"repeated-search-headings-source-{layout}", inputs)
                (result,) = retain.run_bundle([{
                    "id": f"repeated-search-headings-{layout}-{stage}", "mode": "first-read", "input": inputs,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key not in {"fieldParent", "refIndex"}}, result

            original, _ = read("source")
            module = original["moduleOrder"][0]
            groups = original["modules"][module]["caseListConfig"]["searchInputGroups"]
            assert len(groups) == 3 and len({group["uuid"] for group in groups}) == 3
            last_shared = 1 if layout == "adjacent" else 2
            group_key = "sharedLabelWith" if layout == "with-field" else "sharedHeadingKey"
            assert groups[0][group_key] == groups[last_shared][group_key]
            groups[last_shared]["label"] = "Edited in Nova"
            _, emitted = read("edited", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{"kind": "setCaseListMeta", "uuid": module, "patch": {"searchInputGroups": groups}}],
            })
            application = emitted["application"]
            with author.step("repeated-search-headings:publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            save()
            published = operations.held_app(unit, app_id).get_module(0)
            assert published.unique_id == menu
            assert [(form.unique_id, form.xmlns) for form in published.forms] == forms
            published_groups = [row for row in published.search_config.properties if row.is_group]
            assert published_groups[0].group_key == published_groups[last_shared].group_key
            assert published_groups[0].group_key != published_groups[3 - last_shared].group_key
            after = worker()
            check_words(after, "Edited in Nova")
            baseline, _ = read("published")

            saved_rows = [row.to_json() for row in published.search_config.properties]
            saved_headings = [row for row in saved_rows if row.get("is_group")]
            saved_headings[last_shared]["label"]["en"] = "Edited again in HQ"
            ops.set_json(author, app_id, "/modules/0/search_config/properties", saved_rows)
            save()
            _, later = read("later-HQ-edit", expected=baseline, reviewChanges=True)
            review = later["review"]
            assert review["kind"] == "changes", review
            seen = review["target"]["modules"][module]["caseListConfig"]["searchInputGroups"]
            assert seen[last_shared]["label"] == "Edited again in HQ"
            assert [group["uuid"] for group in seen] == [group["uuid"] for group in groups]
        evidence(f"repeated-search-headings-{layout}-published", {"before": before, "after": after, "forms": forms})


@pytest.mark.parametrize("layout", [
    "field-under-a-different-heading", "group-key-with-no-heading", "heading-name-differs", "headings-only",
    "different-name-with-wording", "different-name-with-custom-wording", "only-fields-with-group-keys",
    "wording-from-hint", "wording-from-required-message", "wording-from-check-message", "shared-saved-caption",
    "group-key-with-equals", "group-key-with-trailing-space",
    "wording-from-check-original-context", "wording-from-check-self-path",
    "wording-from-other-heading-hint", "wording-from-hidden-hint", "wording-from-hidden-matching-hint",
    "wording-from-app-translation-only", "wording-from-blank-hint",
    "ungrouped-first", "ungrouped-middle", "ungrouped-last",
])
def test_hq_build_uses_the_saved_search_group_keys(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, layout,
):
    from proof.editors import pages
    from proof.webapps import steps
    from proof.webapps.session import Session

    check_spellings = {
        "wording-from-check-message": ".",
        "wording-from-check-original-context": "current()",
        "wording-from-check-self-path": "./.",
    }
    opaque_keys = {"group-key-with-equals": "older=ward", "group-key-with-trailing-space": "older ward "}

    def read_current_answer():
        if layout not in check_spellings:
            return []
        if layout == "wording-from-check-original-context":
            return [*steps.type_prompt(0, "A" * 21), steps.SCREEN]
        return [
            *steps.type_prompt(0, "A" * 21), steps.SCREEN,
            *steps.type_prompt(0, "A" * 20), steps.SCREEN,
            *steps.type_prompt(0, ""), steps.SCREEN,
        ]

    def assert_current_answer(run):
        if layout in check_spellings:
            long_answer, boundary_answer, blank_answer = run.screens[-3:]
            assert long_answer["query"]["prompts"][0]["error"] == "Heading from the field message"
            assert not boundary_answer["query"]["prompts"][0]["error"]
            assert not blank_answer["query"]["prompts"][0]["error"]

    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        app = operations.held_app(unit, app_id)
        rows = [row.to_json() for row in app.get_module(0).search_config.properties]
        if layout == "field-under-a-different-heading":
            rows[1]["group_key"] = rows[2]["group_key"]
        elif layout.startswith("ungrouped-"):
            index = {"ungrouped-first": 0, "ungrouped-middle": 2, "ungrouped-last": len(rows)}[layout]
            rows.insert(index, {
                "doc_type": "CaseSearchProperty", "name": "ward",
                "label": {"en": "Ward"}, "exclude": True,
            })
        elif layout == "group-key-with-no-heading":
            rows[1]["group_key"] = "older_unlabeled_group"
        elif layout in opaque_keys:
            rows[0]["name"] = "label_key_only"
            rows[0]["group_key"] = rows[1]["group_key"] = opaque_keys[layout]
        elif layout in ("heading-name-differs", "different-name-with-wording", "different-name-with-custom-wording"):
            rows[0]["name"] = "label_key_only"
            if layout == "different-name-with-wording":
                rows.append({"doc_type": "CaseSearchProperty", "name": rows[0]["group_key"],
                             "label": {"en": "Heading from another field"}, "group_key": rows[2]["group_key"],
                             "exclude": True})
        elif layout == "wording-from-other-heading-hint":
            rows[0].update(name="ward", group_key="ward", hint={"en": "Details from the first heading"})
            rows[1]["group_key"] = "ward"
            rows[2].update(name="caption", group_key="ward.hint")
            rows[3]["group_key"] = "ward.hint"
        elif layout in ("wording-from-hidden-hint", "wording-from-hidden-matching-hint",
                        "wording-from-app-translation-only", "wording-from-blank-hint"):
            hidden_caption = layout in ("wording-from-hidden-hint", "wording-from-hidden-matching-hint")
            key = "district.hint" if hidden_caption else f"{rows[1]['name']}.hint"
            rows[0].update(name="caption", group_key=key)
            rows[1]["group_key"] = key
            if hidden_caption:
                rows.append({
                    "doc_type": "CaseSearchProperty", "name": "district", "group_key": rows[2]["group_key"],
                    "label": {"en": "District"}, "hint": {"en": "District details"},
                    "hidden": True, "exclude": layout == "wording-from-hidden-hint",
                })
            elif layout == "wording-from-app-translation-only":
                translations = {code: dict(entries) for code, entries in app.translations.items()}
                translations.setdefault("en", {})[f"search_property.m0.{key}"] = "Translated details"
                ops.set_json(author, app_id, "/translations", translations)
        elif layout.startswith("wording-from-"):
            label = {"en": "Heading from the field message"}
            if layout == "wording-from-hint":
                suffix = "hint"
                rows[1]["hint"] = label
            elif layout == "wording-from-required-message":
                suffix = "required.text"
                rows[1]["required"] = {"doc_type": "Assertion", "test": "true()", "text": label}
            else:
                suffix = "validation.0.text"
                test = f"string-length({check_spellings[layout]}) <= 20"
                rows[1]["validations"] = [{"doc_type": "Assertion", "test": test, "text": label}]
            rows[0]["name"] = "label_key_only"
            rows[0]["group_key"] = rows[1]["group_key"] = f"{rows[1]['name']}.{suffix}"
        elif layout == "shared-saved-caption":
            rows[0]["name"] = rows[0]["group_key"] = rows[1]["group_key"] = "shared_caption"
            rows[2]["name"] = "shared_caption"
        elif layout == "headings-only":
            rows = [row for row in rows if row.get("is_group")]
        else:
            rows = [row for row in rows if not row.get("is_group")]
            rows[0]["group_key"] = "legacy=ward"
        ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)
        if layout in ("different-name-with-custom-wording", "shared-saved-caption"):
            target = 2 if layout == "shared-saved-caption" else 0
            translations = {code: dict(entries) for code, entries in app.translations.items()}
            translations.setdefault("en", {})[f"search_property.m0.{rows[target]['group_key']}"] = "Heading from app translations"
            ops.set_json(author, app_id, "/translations", translations)
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(0), unit=unit)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        properties = operations.held_app(unit, app_id).get_module(0).search_config.properties
        assert [(row.name, row.group_key) for row in properties] == [(row["name"], row.get("group_key")) for row in rows]
        if layout.startswith("ungrouped-"):
            with pytest.raises(webapps_hq.ReleaseRefused) as refused:
                with project.released(formplayer_runner):
                    pytest.fail("HQ built the app with an ungrouped Search field")
            errors = refused.value.__cause__.errors
            assert [(error["type"], error["property"]) for error in errors] == [
                ("invalid grouping from ungrouped search property", "ward"),
            ]
            evidence(f"search-uses-saved-group-keys-{layout}", {
                "saved": [row.to_json() for row in properties], "buildErrors": errors,
            })
            return
        with project.released(formplayer_runner) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                *read_current_answer(),
                {"eval": """() => {
                    const words = (selector) => [...document.querySelectorAll(selector)]
                        .filter(el => el.getClientRects().length).map(el => el.textContent.trim());
                    return {headings: words('.search-query-group-header-label'),
                            prompts: words('#query-list-contents .query-caption label')};
                }"""},
            ])
        assert not run.page_errors and not run.dialogs
        visible = run.value(-1)
        evidence(f"search-uses-saved-group-keys-{layout}", {
            "saved": [row.to_json() for row in properties], "visible": visible,
            "screens": run.screens, "consoleErrors": run.console_errors,
            "formplayer": [exchange.json() for exchange in run.answered("navigate_menu")],
        })
        replies = [exchange.json() for exchange in run.answered("navigate_menu")]
        if layout == "wording-from-check-original-context":
            assert run.screens[0].get("query") and not run.screens[-1].get("query"), run.screens
            [refused] = [reply for reply in replies if reply.get("type") == "text"]
            assert "cannot handle function 'current'" in refused["exception"], refused
            return
        assert_current_answer(run)
        if layout == "heading-name-differs" or layout in opaque_keys:
            [refusal] = [reply for reply in replies if reply.get("type") == "text"]
            missing = f"search_property.m0.{rows[0]['group_key']}"
            assert f"The Localizer could not find a definition for ID: {missing}" in refusal["exception"]
            assert not run.screens[-1].get("query") and visible == {"headings": [], "prompts": []}
            return
        if layout == "group-key-with-no-heading":
            [query] = [reply for reply in replies if reply.get("type") == "query"]
            assert query["displays"][0]["groupKey"] == rows[1]["group_key"]
            assert rows[1]["group_key"] not in query["groupHeaders"]
            assert not run.screens[-1].get("query") and visible == {"headings": [], "prompts": []}
            return
        expected = {
            "headings-only": {"headings": [], "prompts": []},
            "field-under-a-different-heading": {"headings": ["Case details"], "prompts": ["Name", "Record name"]},
            "different-name-with-wording": {"headings": ["Heading from another field", "Case details"],
                                            "prompts": ["Name", "Record name", "Heading from another field"]},
            "different-name-with-custom-wording": {"headings": ["Heading from app translations", "Case details"],
                                                   "prompts": ["Name", "Record name"]},
            "only-fields-with-group-keys": {"headings": [], "prompts": ["Name", "Record name"]},
            "wording-from-hint": {"headings": ["Heading from the field message", "Case details"], "prompts": ["Name", "Record name"]},
            "wording-from-other-heading-hint": {"headings": [rows[0]["label"]["en"], "Details from the first heading"],
                                                 "prompts": ["Name", "Record name"]},
            "wording-from-hidden-hint": {"headings": ["District details", "Case details"], "prompts": ["Name", "Record name"]},
            "wording-from-hidden-matching-hint": {"headings": ["District details", "Case details"],
                                                  "prompts": ["Name", "Record name"]},
            "wording-from-blank-hint": {"headings": ["Case details"], "prompts": ["Name", "Record name"]},
            "wording-from-app-translation-only": {"headings": ["Translated details", "Case details"],
                                                   "prompts": ["Name", "Record name"]},
            "wording-from-required-message": {"headings": ["Heading from the field message", "Case details"], "prompts": ["Name", "Record name"]},
            "wording-from-check-message": {"headings": ["Heading from the field message", "Case details"], "prompts": ["Name", "Record name"]},
            "wording-from-check-self-path": {"headings": ["Heading from the field message", "Case details"], "prompts": ["Name", "Record name"]},
            "shared-saved-caption": {"headings": ["Case details", "Heading from app translations"], "prompts": ["Name", "Record name"]},
        }
        assert visible == expected[layout]
        if layout in expected:
            from corehq import privileges

            from proof.hq import redis as hq_redis
            from proof.hq.conftest import nova_shaped_upload
            from proof.hq.seams import also_granted, api_rate_limits
            from proof.matrix import retain
            from proof.matrix.author import READER

            ids = [(form.unique_id, form.xmlns) for form in app.get_module(0).forms]
            expected_rows = [(row.name, row.group_key) for row in properties]
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                with author.step("search-heading-placement:api"):
                    credential = operations.seed_api_user(unit, READER, mobile_access=True)

                def read(stage, **options):
                    answers = retain.app_reads(author, app_id, credential)
                    project_data, media = retain.project_data_reads(author, app_id, credential)
                    inputs = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
                    if stage == "source":
                        evidence("search-heading-placement-source", inputs)
                    (result,) = retain.run_bundle([{
                        "id": f"search-heading-placement-{stage}", "mode": "first-read", "input": inputs,
                        "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                    }])
                    assert result["kind"] == "read", result.get("findings")
                    raw = result["held"][0]["found"]
                    return {key: value for key, value in raw.items() if key not in {"fieldParent", "refIndex"}}, result

                original, _ = read("source")
                module = original["moduleOrder"][0]
                config = original["modules"][module]["caseListConfig"]
                groups = config.get("searchInputGroups", [])
                fields = config["searchInputs"]
                if layout == "only-fields-with-group-keys":
                    assert not groups
                    assert [field["savedGroupKey"] for field in fields] == [row[1] for row in expected_rows]
                    first_field = fields[0]
                    content = {key: value for key, value in first_field.items() if key != "uuid"}
                    mutations = [{"kind": "updateSearchInput", "moduleUuid": module, "uuid": first_field["uuid"],
                                  "searchInput": {**content, "label": "Edited in Nova"}}]
                else:
                    first, second = groups
                    mutations = [{"kind": "setCaseListMeta", "uuid": module, "patch": {
                        "searchInputGroups": [first, {**second, "label": "Edited in Nova"}],
                    }}]
                if layout == "headings-only":
                    assert not fields and [heading["label"] for heading in groups] == [row.label["en"] for row in properties]
                elif layout == "field-under-a-different-heading":
                    assert first["afterInput"] is None and second["afterInput"] == config["searchInputs"][0]["uuid"]
                    assert [field["group"] for field in config["searchInputs"]] == [second["uuid"]] * 2
                elif layout in ("different-name-with-wording", "different-name-with-custom-wording"):
                    assert first["savedLabelKey"] == rows[0]["name"] and first["savedGroupKey"] == rows[0]["group_key"]
                if layout == "wording-from-hidden-matching-hint":
                    district, = [field for field in fields if field["name"] == "district"]
                    assert district["kind"] == "simple" and district["hidden"]
                    assert district["hint"] == "District details"
                _, edited = read("edit", emitApplication={
                    "appId": app_id, "domain": unit.domain,
                    "mutations": mutations,
                })
                payload = edited["application"]
                with author.step("search-heading-placement:publish"):
                    uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id=app_id))
                assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
                reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(0), unit=unit)
                assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
                published = operations.held_app(unit, app_id).get_module(0)
                assert [(form.unique_id, form.xmlns) for form in published.forms] == ids
                if layout == "different-name-with-custom-wording":
                    key = f"search_property.m0.{rows[0]['group_key']}"
                    assert operations.held_app(unit, app_id).translations["en"][key] == "Heading from app translations"
                published_rows = published.search_config.properties
                if layout == "headings-only":
                    assert len(published_rows) == 2 and all(row.is_group for row in published_rows)
                else:
                    assert [(row.name, row.group_key) for row in published_rows] == expected_rows
                edited_row = {"headings-only": 1, "only-fields-with-group-keys": 0}.get(layout, 2)
                assert published_rows[edited_row].label["en"] == "Edited in Nova"
                with project.released(formplayer_runner) as release:
                    run = Session(release, editor_driver).run([
                        *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                        *read_current_answer(),
                        {"eval": """() => {
                            const words = (selector) => [...document.querySelectorAll(selector)]
                                .filter(el => el.getClientRects().length).map(el => el.textContent.trim());
                            return {headings: words('.search-query-group-header-label'),
                                    prompts: words('#query-list-contents .query-caption label')};
                        }"""},
                    ])
                assert not run.page_errors and not run.dialogs
                assert_current_answer(run)
                visible_after = {**expected[layout]}
                if layout == "only-fields-with-group-keys":
                    visible_after["prompts"] = ["Edited in Nova", "Record name"]
                elif layout == "shared-saved-caption":
                    visible_after["headings"] = ["Edited in Nova", "Heading from app translations"]
                elif layout not in ("headings-only", "wording-from-other-heading-hint"):
                    visible_after["headings"] = [*expected[layout]["headings"][:-1], "Edited in Nova"]
                assert run.value(-1) == visible_after
                if layout == "field-under-a-different-heading":
                    before_hq_edit, _ = read("published")
                    menu_id = project.module_id(0)
                    path, save_path = pages._urls(unit, pages.CASE_SEARCH, app_id, menu_id)
                    editor_steps = pages._steps(pages.CASE_SEARCH, path, save_path)
                    answers = pages.HQAnswers(unit, unit)
                    editor_driver.run([
                        *editor_steps[:2],
                        {"eval": """() => {
                            const tbody = document.querySelector('tbody[data-bind^="foreach: search_properties"]');
                            const button = tbody.closest('table').parentElement.querySelector('button[data-bind="click: addProperty"]');
                            button.click();
                            const field = [...tbody.querySelectorAll('input[data-bind="value: name"]')].at(-1);
                            field.value = 'added_in_hq';
                            field.dispatchEvent(new Event('change', {bubbles: true}));
                        }"""},
                        *editor_steps[2:],
                    ], answer=answers, deadline=120)
                    answers.check()
                    hq_rows = operations.held_app(unit, app_id).get_module(0).search_config.properties
                    assert hq_rows[-1].name == "added_in_hq"
                    assert hq_rows[1].group_key == hq_rows[0].group_key
                    after_hq_edit, reviewed = read("later-hq-edit", expected=before_hq_edit, reviewChanges=True)
                    before = before_hq_edit["modules"][module]["caseListConfig"]["searchInputGroups"]
                    after = after_hq_edit["modules"][module]["caseListConfig"]
                    assert [group["uuid"] for group in after["searchInputGroups"]] == [group["uuid"] for group in before]
                    assert after["searchInputs"][-1]["name"] == "added_in_hq"
                    assert reviewed["review"]["kind"] == "changes", reviewed["review"]


def test_a_search_heading_reads_the_generated_validation_message(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.author import READER
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "B") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        app = operations.held_app(unit, app_id)
        rows = [row.to_json() for row in app.get_module(0).search_config.properties]
        [check] = rows[0]["validations"]
        caption = check["text"]["en"]
        key = f"{rows[0]['name']}.validation.0.text"
        for row in rows:
            row["group_key"] = key
        rows.insert(0, {
            "doc_type": "CaseSearchProperty", "name": "caption", "group_key": key,
            "is_group": True, "label": {"en": "The saved editor label"},
        })
        ops.set_json(author, app_id, "/cloudcare_enabled", True)
        ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)

        def reopen():
            save = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(0), unit=unit)
            assert save.save and save.save.status == 200 and not save.refused, save.alerts

        def worker(stage):
            with project.released(formplayer_runner) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"),
                    *steps.choose("Followup Form"), *steps.arrive(any_screen=True), steps.SCREEN,
                    {"eval": """() => document.querySelector('.search-query-group-header-label').textContent.trim()"""},
                    *steps.type_prompt(0, "a'\"b"), steps.SCREEN,
                ])
            assert not run.page_errors and not run.dialogs
            assert caption in [item.get("value") for item in run.outcomes]
            assert run.screens[-1]["query"]["prompts"][0]["error"] == caption
            evidence(f"validation-heading-{stage}", {"caption": caption, "screens": run.screens})

        reopen()
        worker("hq-source")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, READER, mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            project_data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
            [original] = retain.run_bundle([{
                "id": "generated-validation-caption", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert original["kind"] == "read", original.get("findings")
            doc = original["held"][0]["found"]
            module = doc["moduleOrder"][0]
            [heading] = doc["modules"][module]["caseListConfig"]["searchInputGroups"]
            assert heading["validationCaptionInput"]
            [edited] = retain.run_bundle([{
                "id": "generated-validation-caption-edit", "mode": "first-read", "input": source,
                "emitApplication": {"appId": app_id, "domain": unit.domain, "mutations": [{
                    "kind": "setCaseListMeta", "uuid": module, "patch": {"searchInputGroups": [
                        {**heading, "label": "Edited in Nova"},
                    ]},
                }]},
            }])
        payload = edited["application"]
        uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["app_id"] == app_id
        reopen()
        stored = operations.held_app(unit, app_id).get_module(0).search_config.properties
        assert stored[0].label["en"] == "Edited in Nova" and stored[0].group_key == key
        worker("nova-reopened")


LAYOUT = "case-search/search-group-layout-unreadable"
OUTSIDE = "case-search/search-heading-name-or-key-outside-nova-s-grammar"
WORDING = "case-search/search-group-heading-unreadable"
LOCALIZER_MISSES = "The Localizer could not find a definition for ID"

# Each Search heading shape, the one finding Nova's first read gives it (None where Nova holds it), and what CommCare
# does with it: HQ's release refuses it (the refusal's words), its Case Search editor cannot keep it, Web Apps cannot
# open the search, or Web Apps shows Python's text of the heading's wording.
HEADING_SHAPES = {
    # HQ cannot build these: the build's read-back of its own app strings, lxml's suite, or its own validator stops it.
    "heading-name-with-number-sign": (lambda rows: rows[0].update(name="ward#older"), LAYOUT, ("build", "substring not found")),
    "heading-key-and-name-with-number-sign": (lambda rows: _rekey(rows, "ward#older"), LAYOUT, ("build", "substring not found")),
    "heading-name-with-line-break": (lambda rows: rows[0].update(name="ward\nolder"), LAYOUT, ("build", "substring not found")),
    "heading-key-and-name-with-line-break": (lambda rows: _rekey(rows, "ward\nolder"), LAYOUT, ("build", "substring not found")),
    "heading-key-with-control-character": (lambda rows: _rekey(rows, "ward\u0001"), LAYOUT, ("build", "XML compatible")),
    "heading-key-with-noncharacter": (lambda rows: _rekey(rows, "ward\ufffe", name=False), LAYOUT, ("build", "XML compatible")),
    "field-key-with-control-character": (lambda rows: rows[1].update(group_key="ward\u0001"), LAYOUT, ("build", "XML compatible")),
    "heading-key-blank": (lambda rows: rows[0].update(group_key=""), LAYOUT, ("build", "invalid grouping from ungrouped search property")),
    "heading-key-null": (lambda rows: rows[0].update(group_key=None), LAYOUT, ("build", "invalid grouping from ungrouped search property")),
    # HQ builds these, and its Case Search editor deletes the heading or cannot open the search.
    "heading-name-blank": (lambda rows: rows[0].update(name=""), LAYOUT, ("editor", "deletes")),
    "heading-name-null": (lambda rows: rows[0].update(name=None), LAYOUT, ("editor", "fails")),
    # HQ builds and keeps these outside Nova's grammar; Formplayer cannot find the heading's wording.
    "heading-name-with-equals": (lambda rows: rows[0].update(name="ward=older"), OUTSIDE, ("unavailable",)),
    "heading-key-and-name-with-equals": (lambda rows: _rekey(rows, "ward=older"), OUTSIDE, ("unavailable",)),
    "heading-name-with-trailing-space": (lambda rows: rows[0].update(name="ward "), OUTSIDE, ("unavailable",)),
    "heading-key-and-name-with-trailing-space": (lambda rows: _rekey(rows, "ward "), OUTSIDE, ("unavailable",)),
    "heading-name-only-spaces": (lambda rows: rows[0].update(name="  "), OUTSIDE, ("unavailable",)),
    "heading-name-with-control-character": (lambda rows: rows[0].update(name="ward\u0001"), OUTSIDE, ("unavailable",)),
    "heading-name-with-carriage-return": (lambda rows: rows[0].update(name="ward\rolder"), OUTSIDE, ("unavailable",)),
    "heading-name-equals-before-number-sign": (lambda rows: rows[0].update(name="ward=older#x"), OUTSIDE, ("unavailable",)),
    "heading-key-with-line-break": (lambda rows: _rekey(rows, "ward\nolder", name=False), OUTSIDE, ("unavailable",)),
    "heading-key-with-carriage-return": (lambda rows: _rekey(rows, "ward\rolder", name=False), OUTSIDE, ("unavailable",)),
    # A field's own key outside the membership grammar under a heading HQ builds: no heading carries that key, so
    # Formplayer answers the search with the field under a key none of its headings has, and Web Apps shows nothing,
    # as for a field key no heading names (test_hq_build_uses_the_saved_search_group_keys, group-key-with-no-heading).
    "field-key-with-line-break": (lambda rows: rows[1].update(group_key="ward\nolder"), OUTSIDE, ("unmatched",)),
    "field-key-with-carriage-return": (lambda rows: rows[1].update(group_key="ward\rolder"), OUTSIDE, ("unmatched",)),
    # Nova's held heading key (search-heading-key-without-wording), the boundary beside the shapes above.
    "heading-key-with-equals-and-number-sign": (lambda rows: _rekey(rows, "ward=older#", name=False), None, ("unavailable",)),
    # HQ builds Python's text of a heading's wording, and Web Apps shows it.
    "heading-label-number": (lambda rows: rows[0].update(label={"en": 5}), WORDING, ("shows", "5")),
    "heading-label-list": (lambda rows: rows[0].update(label={"en": ["Ward"]}), WORDING, ("shows", "['Ward']")),
}


def _rekey(rows, key, name=True):
    old = rows[0]["group_key"]
    rows[0].update(group_key=key, **({"name": key} if name else {}))
    for row in rows[1:]:
        if row.get("group_key") == old and not row.get("is_group"):
            row["group_key"] = key


def test_hq_import_refuses_a_search_heading_whose_wording_is_no_map(hq, webapps_documents):
    """HQ never serves a heading whose wording is a bare string: its import refuses it."""
    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        rows = [row.to_json() for row in operations.held_app(unit, app_id).get_module(0).search_config.properties]
        rows[0]["label"] = "Ward"
        with pytest.raises(Exception, match="JsonDict must wrap a dict"):
            ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)


@pytest.mark.parametrize("shape", list(HEADING_SHAPES))
def test_search_heading_shapes_as_nova_and_commcare_read_them(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, shape,
):
    """Nova's first read gives each heading shape its one finding, and CommCare does with it what that finding says:
    HQ's release refuses it, its Case Search editor cannot keep it, Formplayer cannot find its wording, or Web Apps
    shows Python's text of its wording."""
    from corehq import privileges

    from proof.editors import pages
    from proof.editors.hq import EditorRunFailed
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.author import READER
    from proof.webapps import steps
    from proof.webapps.session import Session

    change, finding, (commcare, *expected) = HEADING_SHAPES[shape]
    record = {"shape": shape}
    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        rows = [row.to_json() for row in operations.held_app(unit, app_id).get_module(0).search_config.properties]
        change(rows)
        ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)
        stored = [row.to_json() for row in operations.held_app(unit, app_id).get_module(0).search_config.properties]
        record["stored"] = stored
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, READER, mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            project_data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
            [read] = retain.run_bundle([{"id": f"heading-{shape}", "mode": "first-read", "input": source}])
        record["nova"] = {"kind": read["kind"], "findings": read.get("findings")}
        if finding is None:
            assert read["kind"] == "read", record["nova"]
        else:
            assert read["kind"] == "account", record["nova"]
            assert [item["code"] for item in read["findings"]] == [finding], record["nova"]

        if commcare == "build":
            with pytest.raises(webapps_hq.ReleaseRefused) as refused, project.released(formplayer_runner):
                pass
            record["release"] = str(refused.value)
            assert expected[0] in str(refused.value), record["release"]
        else:
            with project.released(formplayer_runner) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN,
                    {"eval": """() => {
                        const words = (selector) => [...document.querySelectorAll(selector)]
                            .filter(el => el.getClientRects().length).map(el => el.textContent.trim());
                        return {headings: words('.search-query-group-header-label'),
                                prompts: words('#query-list-contents .query-caption label')};
                    }"""},
                ])
            visible = run.value(-1)
            failures = [exchange.json().get("exception") or "" for exchange in run.answered("navigate_menu")]
            record["webApps"] = {"visible": visible, "failures": failures, "pageErrors": run.page_errors}
            if commcare == "shows":
                assert visible == {"headings": [expected[0], "Case details"], "prompts": ["Name", "Record name"]}, (
                    record["webApps"]
                )
            elif commcare == "unmatched":
                replies = [exchange.json() for exchange in run.answered("navigate_menu")]
                [query] = [reply for reply in replies if reply.get("type") == "query"]
                record["webApps"]["query"] = {"displays": query["displays"], "groupHeaders": query["groupHeaders"]}
                assert query["displays"][0]["groupKey"] not in query["groupHeaders"], record["webApps"]
                assert visible == {"headings": [], "prompts": []}, record["webApps"]
                assert not run.screens[-1].get("query"), record["webApps"]
            else:
                assert visible == {"headings": [], "prompts": []}, record["webApps"]
                assert any(LOCALIZER_MISSES in failure for failure in failures), record["webApps"]

        if commcare == "editor" and expected[0] == "fails":
            with pytest.raises(EditorRunFailed):
                pages.fresh_section_save(
                    editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(0), unit=unit,
                )
        else:
            saved = pages.fresh_section_save(
                editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(0), unit=unit,
            )
            assert saved.save is not None and saved.save.status == 200 and not saved.refused, saved.alerts
            kept = [row.to_json() for row in operations.held_app(unit, app_id).get_module(0).search_config.properties]
            record["afterEditor"] = kept
            headings = [row.get("group_key") for row in kept if row.get("is_group")]
            if commcare == "editor":
                assert headings == [row.get("group_key") for row in stored[1:] if row.get("is_group")], kept
            else:
                assert headings == [row.get("group_key") for row in stored if row.get("is_group")], kept
    evidence(f"heading-{shape}", record)


# The Search group shapes Nova refuses as a layout CommCare HQ can't build or keep, whose Case Search settings open.
RENAMED_BY_THE_EDITOR = [
    shape for shape, (_, finding, (commcare, *expected)) in HEADING_SHAPES.items()
    if finding == LAYOUT and (commcare, *expected) != ("editor", "fails")
]


@pytest.mark.parametrize("shape", RENAMED_BY_THE_EDITOR)
def test_adding_and_removing_a_search_field_in_hq_renames_an_unreadable_search_group(
    hq, editor_driver, webapps_documents, evidence, shape,
):
    """What the layout finding asks of a person works: in the menu's Case Search settings, a search field added and
    removed again changes the settings' list, so case_claim.js::search_properties.subscribe names each group
    group_header_<its row> and gives every field the key of the group above it, and _getProperties saves that (a
    blank field is left out). Nova's next first read then holds the Search."""
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.author import READER

    change, _, _ = HEADING_SHAPES[shape]
    record = {"shape": shape}
    document = webapps_documents["search-grouped-prompts"]
    with webapps_hq.project(document) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        rows = [row.to_json() for row in operations.held_app(unit, app_id).get_module(0).search_config.properties]
        change(rows)
        ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)

        credentials = []

        def first_read(name):
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                if not credentials:
                    credentials.append(operations.seed_api_user(unit, READER, mobile_access=True))
                [credential] = credentials
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
                [read] = retain.run_bundle([{"id": f"renamed-{shape}-{name}", "mode": "first-read", "input": source}])
            return read

        before = first_read("before")
        record["before"] = {"kind": before["kind"], "findings": before.get("findings")}
        assert [item["code"] for item in before.get("findings") or []] == [LAYOUT], record["before"]

        path, save_path = pages._urls(unit, pages.CASE_SEARCH, app_id, project.module_id(0))
        editor_steps = pages._steps(pages.CASE_SEARCH, path, save_path)
        answers = pages.HQAnswers(unit, unit)
        run = editor_driver.run([
            *editor_steps[:2],
            {"eval": """() => {
                const tbody = document.querySelector('tbody[data-bind^="foreach: search_properties"]');
                const rows = () => tbody.querySelectorAll(':scope > tr').length;
                const before = rows();
                tbody.closest('table').parentElement.querySelector('button[data-bind="click: addProperty"]').click();
                const added = rows();
                [...tbody.querySelectorAll('i[data-bind="click: $parent.removeProperty"]')].at(-1).click();
                return {before, added, after: rows()};
            }"""},
            *editor_steps[2:],
        ], answer=answers, deadline=120)
        answers.check()
        counts = run["outcomes"][2]["value"]
        record["rows"] = counts
        assert counts["added"] == counts["before"] + 1 and counts["after"] == counts["before"], counts
        [save] = [e for e in answers.exchanges if e.method == "POST" and e.path == save_path]
        assert save.status == 200, save.response

        kept = [row.to_json() for row in operations.held_app(unit, app_id).get_module(0).search_config.properties]
        record["afterEditor"] = kept
        assert len(kept) == len(rows), kept
        heading = ""
        for index, row in enumerate(kept):
            if row.get("is_group"):
                heading = f"group_header_{index}"
                assert row["name"] == heading, kept
            assert row["group_key"] == heading, kept
        assert kept[0]["is_group"] and kept[0]["name"] == "group_header_0", kept

        after = first_read("after")
        record["after"] = {"kind": after["kind"], "findings": after.get("findings")}
        assert after["kind"] == "read", record["after"]
    evidence(f"renamed-{shape}", record)
