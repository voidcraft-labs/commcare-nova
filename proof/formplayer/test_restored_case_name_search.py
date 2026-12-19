"""A retained Search choice keeps its closed-case source and sends the selected name."""

import json
from xml.etree import ElementTree

import pytest

from proof.editors import pages
from proof.formplayer import apps
from proof.formplayer.hq import serve
from proof.formplayer.test_parent_path_search import _districts
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.matrix.registry import HQ_APPS, load_variants
from proof.observe import casedata


@pytest.mark.parametrize(("answer", "prefix", "suffix", "expected"), [
    ("1.9", "subcase-count('parent') = ", "", "one"),
    (" +١ ", "subcase-count('parent') = '", "'", "one"),
    ("1_0", "subcase-count('parent') < '", "'", "zero one two"),
], ids=["bare-fraction", "quoted-localized", "quoted-underscore"])
def test_search_uses_the_workers_runtime_child_count_bound(
    hq, editor_driver, formplayer_runner, evidence, answer, prefix, suffix, expected,
):
    source = json.loads((HQ_APPS / "hq-search" / "app.json").read_bytes())
    source["cloudcare_enabled"] = True
    search = source["modules"][0]["search_config"]
    search["properties"] = [search["properties"][0]]
    field = "instance('search-input:results')/input/field[@name = 'client_name']"
    query = f'concat("{prefix}", {field}, "{suffix}")'
    search["default_properties"] = [{"property": "_xpath_query", "defaultValue": query}]
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )
    stamp = "2025-12-01T08:00:00.000Z"

    def record(case_id, case_type, *, parent=None):
        return casedata.CaseRecord(
            case_id, case_type, case_id, casedata.USER_ID, stamp, stamp, None, (),
            (("parent", "client", parent, "child"),) if parent else (),
        )

    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        record("zero", "client"),
        record("one", "client"),
        record("two", "client"),
        record("visit-one", "client", parent="one"),
        record("visit-two-a", "client", parent="two"),
        record("visit-two-b", "client", parent="two"),
    ))
    with hq_check(config) as (unit, _):
        with unit.operation("runtime count: import app", query.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Runtime child count")])
        module = operations.held_app(unit, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        held = operations.held_app(unit, app_id).modules[0].search_config
        assert held.default_properties[0].defaultValue == query

        with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served:
            with served.run("runtime-child-count"):
                web = apps.web(formplayer_runner, served)
                path = ["0"]
                screen = web.navigate(path)
                if screen_kind(screen) == "commands":
                    # The retained module's second command needs a case.
                    labels = [item["displayText"] for item in screen["commands"]]
                    assert len(labels) > 1, screen
                    path = [*screen["selections"], "1"]
                    screen = web.navigate(path)
                if screen_kind(screen) == "entities":
                    action, = [index for index, item in enumerate(screen["actions"])
                               if item["text"] == "Search All Cases"]
                    path = [*screen["selections"], f"action {action}"]
                    screen = web.navigate(path)
                assert screen_kind(screen) == "query", screen
                assert [item["id"] for item in screen["displays"]] == ["client_name"]
                assert not served.hq.searches
                result = web.navigate(path, query_data={screen["queryKey"]: {
                    "inputs": {"client_name": answer}, "execute": True,
                }})
                request, = served.hq.searches
                evidence("runtime-child-count", {"query": query, "request": request.params, "screen": result})
                assert request.values("_xpath_query") == (prefix + answer + suffix,)
                assert screen_kind(result) == "entities", result
                assert {item["id"] for item in result["entities"]
                        if item["id"] in {"zero", "one", "two"}} == set(expected.split())


def test_search_choices_keep_closed_names_in_the_workers_restore(hq, editor_driver, formplayer_runner, evidence):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks

    row, = [variant for variant in load_variants()
            if variant.id == "hq-search/choices-read-from-closed-cases-with-a-different-editor-source"]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    assert row.change["pointer"] == "/modules/0/search_config/properties/5"
    source["modules"][0]["search_config"]["properties"][5] = row.change["value"]
    source["cloudcare_enabled"] = True
    stamp = "2025-12-01T08:00:00.000Z"
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )

    def case(case_id, name, *, index=None):
        return casedata.CaseRecord(
            case_id, "client", name, casedata.USER_ID, stamp, stamp, None, (),
            (("parent", "client", index, "child"),) if index is not None else (),
        )

    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        case("closed-linked", "Closed linked client"),
        case("closed-unlinked", "Closed unlinked client"),
        case("open-child", "Open child client", index="closed-linked"),
    ))
    with hq_check(config) as (unit, _):
        with unit.operation("closed-search-choices:import", row.id.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Closed record choices")])

        module = operations.held_app(unit, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        stored = operations.held_app(unit, app_id).modules[0].search_config.properties[5].itemset
        assert stored.to_json() == row.change["value"]["itemset"]

        def close_cases(_):
            blocks = [
                ElementTree.tostring(CaseBlock(
                    case_id=case_id, close=True, user_id=casedata.USER_ID,
                    date_modified=casedata._datetime("2025-12-02T08:00:00.000Z"),
                ).as_xml(), encoding="unicode")
                for case_id in ("closed-linked", "closed-unlinked")
            ]
            submit_case_blocks(blocks, unit.domain, user_id=casedata.USER_ID)

        with serve(unit, None, app_id, runner=formplayer_runner, database=database, change=close_cases) as served:
            with served.run("closed-search-choices"):
                web = apps.web(formplayer_runner, served)
                menu = web.navigate(["0"])
                assert screen_kind(menu) == "commands", menu
                path = [*menu["selections"], "1"]
                search = web.navigate(path)
                if screen_kind(search) == "entities":
                    action, = (index for index, item in enumerate(search["actions"])
                               if item["text"] == "Search All Cases")
                    path = [*search["selections"], f"action {action}"]
                    search = web.navigate(path)
                assert screen_kind(search) == "query", search
                prompt, = [display for display in search["displays"] if display["id"] == "district"]
                name = "Closed linked client"
                assert prompt["itemsetChoices"] == prompt["itemsetChoicesKey"] == [name], prompt
                assert not served.hq.searches
                web.navigate(path, query_data={search["queryKey"]: {
                    "inputs": {"district": name}, "execute": True,
                }})
                request, = served.hq.searches
                assert request.values("district") == (name,), request.params
                evidence("closed-search-choices", {
                    "stored": stored.to_json(), "prompt": prompt, "request": request.params,
                })


def _republish_search(unit, editor_driver, app_id, module, menu_index, changed_name, *, evidence=None,
                      expected_finding=None, review_prompt=None, detail_tab=None, review_detail_language=False,
                      review_case_column=None, observe_table_repair=None):
    from corehq import privileges

    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.search import BASE

    original = operations.held_app(unit, app_id)
    original_forms = [(form.unique_id, form.xmlns) for form in original.get_forms()]
    authoring = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)

    def capture(credential):
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(authoring, app_id, credential)
            project, media = retain.project_data_reads(authoring, app_id, credential)
        return retain.reading_input(answers, project, media, BASE, claims="full")

    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, "search-reader@example.invalid", edit_locations=True)
    reading = capture(credential)
    if evidence is not None:
        evidence("queried-search-reader-source", reading)
    [held] = retain.run_bundle([{
        "id": "read-search-app", "mode": "first-read", "input": reading,
        "holds": [{"key": "app", "pointer": "", "value": None}],
    }])
    if expected_finding is not None:
        assert held["kind"] == "account", held
        [finding] = held["findings"]
        assert (finding["code"], finding["detail"]["name"]) == expected_finding, finding
        assert finding["place"]["kind"] == "search", finding
        if evidence is not None:
            evidence("queried-search-missing-fixture", finding)
        return
    assert held["kind"] == "read", held.get("findings")
    if observe_table_repair is not None:
        repair = f"/menu/{menu_index}/search_config/properties/5/itemset/instance_id"

        def changes(result):
            return [entry["id"] for entry in result["firstPublishPlaces"] if repair in entry["places"]]

        assert changes(held) == ["list-settings-respelled"], held["firstPublishPlaces"]
        [published] = retain.run_bundle([{
            "id": "restore-search-editor-table", "mode": "first-read", "input": reading,
            "emitApplication": {"appId": app_id, "domain": unit.domain},
        }])
        application = published["application"]
        upload = nova_shaped_upload(application, application["name"], app_id=app_id)
        result = operations.apply_upload(unit, upload)
        assert result.status == 200 and result.response["success"], result
        reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        observe_table_repair("first-publish")
        reading = capture(credential)
        [fresh] = retain.run_bundle([{
            "id": "fresh-search-editor-table", "mode": "first-read", "input": reading,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert fresh["kind"] == "read" and changes(fresh) == [], fresh
        evidence("restored-search-table-changes", {
            "first": held["firstPublishPlaces"], "fresh": fresh["firstPublishPlaces"],
        })
        held = fresh
    doc = held["held"][0]["found"]
    menu_uuid = doc["moduleOrder"][menu_index]
    [publication] = retain.run_bundle([{
        "id": "republish-search-app", "mode": "first-read", "input": reading,
        "emitApplication": {
            "appId": app_id, "domain": unit.domain,
            "mutations": [{"kind": "renameModule", "uuid": menu_uuid, "newId": changed_name}],
        },
    }])
    application = publication["application"]
    result = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
    assert result.status == 200 and result.response["success"], result
    edited = operations.held_app(unit, app_id)
    assert edited.modules[menu_index].unique_id == module.unique_id
    assert edited.modules[menu_index].name["en"] == changed_name
    if review_case_column is not None:
        sections = (pages.CASE_LIST, pages.CASE_DETAIL)
    elif detail_tab is not None or review_detail_language:
        sections = (pages.CASE_DETAIL,)
    else:
        sections = (pages.CASE_SEARCH,)
    for section in sections:
        reopened = pages.fresh_section_save(editor_driver, unit, section, app_id, module.unique_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
    saved_app = operations.held_app(unit, app_id)
    assert [(form.unique_id, form.xmlns) for form in saved_app.get_forms()] == original_forms
    if review_case_column is not None:
        request = {
            "id": "reopened-case-columns", "mode": "first-read", "input": capture(credential),
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        [adopted] = retain.run_bundle([request])
        assert adopted["kind"] == "read", adopted
        previous = {key: value for key, value in adopted["held"][0]["found"].items()
                    if key != "fieldParent"}
        [position] = [index for index, column in enumerate(saved_app.modules[menu_index].case_details.long.columns)
                      if column.header.get("en") == review_case_column]
        updated_label = "Calculated result edited in HQ"
        ops.set_json(authoring, app_id, f"/modules/{menu_index}/case_details/long/columns/{position}/header/en",
                     updated_label)
        reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_DETAIL, app_id, module.unique_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        [incoming] = retain.run_bundle([{
            **request, "id": "reviewed-case-column", "input": capture(credential),
            "expected": previous, "reviewChanges": True,
        }])
        assert incoming["kind"] == "read" and incoming["review"]["kind"] == "changes", incoming
        def columns(state):
            return state["modules"][menu_uuid]["caseListConfig"]["columns"]

        [old] = [column for column in columns(previous) if column["header"] == review_case_column]
        [new] = [column for column in columns(incoming["review"]["target"]) if column["header"] == updated_label]
        assert new == {**old, "header": updated_label}, incoming
        if evidence is not None:
            evidence("case-column-review", incoming["review"])
    if detail_tab is not None:
        tabs = saved_app.modules[menu_index].case_details.long.tabs
        position, = [index for index, tab in enumerate(tabs) if tab.header["en"] == detail_tab]
        request = {
            "id": "reopened-detail", "mode": "first-read", "input": capture(credential),
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        [adopted] = retain.run_bundle([request])
        assert adopted["kind"] == "read", adopted
        previous = {key: value for key, value in adopted["held"][0]["found"].items()
                    if key != "fieldParent"}
        updated_label = "Members edited in HQ"
        ops.set_json(authoring, app_id, f"/modules/{menu_index}/case_details/long/tabs/{position}/header/en",
                     updated_label)
        reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_DETAIL, app_id, module.unique_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        [incoming] = retain.run_bundle([{
            **request, "id": "reviewed-detail", "input": capture(credential),
            "expected": previous, "reviewChanges": True,
        }])
        assert incoming["kind"] == "read" and incoming["review"]["kind"] == "changes", incoming
        target = incoming["review"]["target"]
        old_tab = previous["modules"][menu_uuid]["caseListConfig"]["detailTabs"][position]
        new_tab = target["modules"][menu_uuid]["caseListConfig"]["detailTabs"][position]
        assert new_tab == {**old_tab, "title": updated_label}, incoming
        if evidence is not None:
            evidence("case-detail-review", incoming["review"])
    if review_detail_language:
        request = {
            "id": "reopened-detail-language", "mode": "first-read", "input": capture(credential),
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        [adopted] = retain.run_bundle([request])
        assert adopted["kind"] == "read", adopted
        previous = {key: value for key, value in adopted["held"][0]["found"].items()
                    if key != "fieldParent"}
        updated = "worker-zone-reviewed-in-hq"
        ops.set_json(authoring, app_id, "/translations/fr/lang.current", updated)
        [incoming] = retain.run_bundle([{
            **request, "id": "reviewed-detail-language", "input": capture(credential),
            "expected": previous, "reviewChanges": True,
        }])
        assert incoming["kind"] == "read" and incoming["review"]["kind"] == "changes", incoming
        key = "tu1:9:generated3:app14:detailLanguage"
        old_words = previous["localization"]["translations"]["fra"]
        new_words = incoming["review"]["target"]["localization"]["translations"]["fra"]
        assert old_words[key]["value"] == "worker-zone-2", old_words
        assert new_words == {**old_words, key: {**old_words[key], "value": updated}}, incoming
        if evidence is not None:
            evidence("case-detail-language-review", incoming["review"])
    if review_prompt is not None:
        position, = [
            index for index, field in enumerate(saved_app.modules[menu_index].search_config.properties)
            if field.name == review_prompt
        ]
        request = {
            "id": "reopened-search", "mode": "first-read", "input": capture(credential),
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        [adopted] = retain.run_bundle([request])
        assert adopted["kind"] == "read", adopted
        previous = {key: value for key, value in adopted["held"][0]["found"].items()
                    if key != "fieldParent"}
        updated_label = "District edited in HQ"
        ops.set_json(authoring, app_id, f"/modules/{menu_index}/search_config/properties/{position}/label/en",
                     updated_label)
        reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        [incoming] = retain.run_bundle([{
            **request, "id": "reviewed-search", "input": capture(credential),
            "expected": previous, "reviewChanges": True,
        }])
        assert incoming["kind"] == "read" and incoming["review"]["kind"] == "changes", incoming
        target = incoming["review"]["target"]

        def prompt(document):
            current = document["modules"][menu_uuid]
            assert current["name"] == changed_name
            [choice] = [field for field in current["caseListConfig"]["searchInputs"] if field["name"] == review_prompt]
            return choice

        assert prompt(target) == {**prompt(previous), "label": updated_label}
        if evidence is not None:
            evidence("queried-search-later-hq-review", incoming["review"])


@pytest.mark.parametrize(("typed", "filtered", "value_path"), [
    (True, False, "village"),
    (False, False, "village"),
    (True, True, "village"),
    (False, True, "@external_id"),
], ids=["one-type", "any-type", "typed-and-filtered", "filtered-case-attribute"])
def test_search_sends_a_property_from_the_second_restored_case(
    hq, editor_driver, formplayer_runner, evidence, typed, filtered, value_path,
):
    variant_id = ("hq-search/value-from-the-second-case-in-the-device-database" if typed
                  else "hq-search/value-from-a-restored-case-of-no-one-type")
    row, = [variant for variant in load_variants()
            if variant.id == variant_id]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    assert row.change["pointer"] == "/modules/1/search_config/default_properties/-"
    default = dict(row.change["value"])
    if filtered:
        type_filter = "[@case_type = 'client']" if typed else ""
        value = f"instance('casedb')/casedb/case{type_filter}[standing = 'active'][2]/{value_path}"
        default["defaultValue"] = f"""concat("village = '", {value}, "'")"""
    source["modules"][1]["search_config"]["default_properties"].append(default)
    source["cloudcare_enabled"] = True
    stamp = "2025-12-01T08:00:00.000Z"
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )

    def record(case_id, case_type, village, standing="active"):
        return casedata.CaseRecord(
            case_id, case_type, case_id, casedata.USER_ID, stamp, stamp, village,
            (("village", village), ("standing", standing), ("district", "d1")),
        )

    records = (
        record("a-household", "household", "Oak"),
        record("b-client", "client", "Cedar"),
        record("c-client", "client", "Pine"),
        record("d-client", "client", "Birch"),
    )
    if filtered:
        records = (record("00-inactive", "client", "Spruce", "inactive"), *records)
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), records)
    with hq_check(config) as (unit, _):
        with unit.operation("restored-case-position:import", row.id.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Second restored case Search")])

        module = operations.held_app(unit, app_id).modules[1]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        defaults = operations.held_app(unit, app_id).modules[1].search_config.default_properties
        assert defaults[-1].defaultValue == default["defaultValue"]

        def observe(stage):
            with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served:
                with served.run(f"restored-case-position:{stage}"):
                    web = apps.web(formplayer_runner, served)
                    screen = web.navigate(["1"])
                    if screen_kind(screen) == "commands":
                        assert len(screen["commands"]) == 1, screen
                        screen = web.navigate([*screen["selections"], "0"])
                    request, = served.hq.searches
                    restore, *_ = served.hq.restores
                    restored = casedata.database_of_restore(restore).cases
                    eligible = [case for case in restored
                                if (not typed or case.case_type == "client")
                                and (not filtered or dict(case.properties).get("standing") == "active")]
                    selected = eligible[1]
                    restored_properties = dict(selected.properties)
                    expected_village = restored_properties[
                        "external_id" if value_path == "@external_id" else "village"
                    ]
                    evidence(f"restored-case-position-{stage}", {
                        "restored": [case.case_id for case in restored],
                        "selected": selected.case_id, "request": request.params, "screen": screen,
                    })
                    assert expected_village, selected
                    expected_query = (
                        ("standing = 'active' and district = 'd1'", f"village = '{expected_village}'")
                        if stage == "source"
                        else ("standing = 'active'", "district = 'd1'", f'village = "{expected_village}"')
                    )
                    assert request.values("_xpath_query") == expected_query
                    if selected.case_type == "client":
                        assert screen_kind(screen) == "entities", screen
                        assert [entity["id"] for entity in screen["entities"]] == [selected.case_id], screen

        observe("source")
        _republish_search(unit, editor_driver, app_id, module, 1, "Clients by their restored village")
        observe("reopened")


def test_search_requires_an_answer_when_restored_text_matches_its_case_index(
    hq, editor_driver, formplayer_runner, evidence,
):
    row, = [variant for variant in load_variants()
            if variant.id == "hq-search/required-counting-a-case-list-with-an-index-container-read"]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    assert row.change["pointer"] == "/modules/0/search_config/properties/1"
    source["modules"][0]["search_config"]["properties"][1] = row.change["value"]
    source["cloudcare_enabled"] = True
    stamp = "2025-12-01T08:00:00.000Z"
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )

    def record(case_id, case_type, standing, *, indexes=()):
        return casedata.CaseRecord(
            case_id, case_type, case_id, casedata.USER_ID, stamp, stamp, None,
            (("standing", standing),), indexes,
        )

    traces = {}
    with hq_check(config) as (unit, _):
        with unit.operation("required-case-index:import", row.id.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Relationship requirement")])
        module = operations.held_app(unit, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        requirement = operations.held_app(unit, app_id).modules[0].search_config.properties[1].required
        assert requirement.test == row.change["value"]["required"]["test"]

        for standing in ("household-a", "elsewhere"):
            database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
                record("household-a", "household", "tracking"),
                record("client-a", "client", standing, indexes=(("household", "household", "household-a", "child"),)),
                record("other", "client", "household-a"),
                record("another-kind", "visitor", "household-a",
                       indexes=(("household", "household", "household-a", "child"),)),
            ))
            with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served:
                with served.run(f"required-case-index:{standing}"):
                    web = apps.web(formplayer_runner, served)
                    menu = web.navigate(["0"])
                    assert screen_kind(menu) == "commands", menu
                    path = [*menu["selections"], "1"]
                    screen = web.navigate(path)
                    if screen_kind(screen) == "entities":
                        action, = (index for index, item in enumerate(screen["actions"])
                                   if item["text"] == "Search All Cases")
                        screen = web.navigate([*screen["selections"], f"action {action}"])
                    assert screen_kind(screen) == "query", screen
                    village, = [display for display in screen["displays"] if display["id"] == "village"]
                    traces[standing] = village
                    assert bool(village["required"]) is (standing == "household-a"), village
        evidence("search-required-case-index", {"stored": requirement.to_json(), "screens": traces})


@pytest.mark.parametrize("worker_records", [False, True], ids=["without-worker-records", "with-worker-records"])
def test_search_requirement_counts_the_restore_across_case_types(
    hq, editor_driver, formplayer_runner, evidence, worker_records,
):
    row, = [variant for variant in load_variants()
            if variant.id == "hq-search/required-counting-an-untyped-case-list"]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    source["modules"][0]["search_config"]["properties"][1] = row.change["value"]
    source["cloudcare_enabled"] = True
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"} | ({"USERCASE"} if worker_records else set()),
        case_search_enabled=True,
    )
    stamp = "2025-12-01T08:00:00.000Z"
    foreign = casedata.CaseRecord("foreign-a", "visitor", "A visitor", casedata.USER_ID,
                                  stamp, stamp, None, (), ())
    primary = casedata.CaseRecord("client-a", "client", "A client", casedata.USER_ID,
                                  stamp, stamp, None, (), ())
    seen = {}
    with hq_check(config) as (unit, _):
        with unit.operation("required-untyped-count:import", row.id.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Any restored record")])
        module = operations.held_app(unit, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        requirement = operations.held_app(unit, app_id).modules[0].search_config.properties[1].required
        assert requirement.test == row.change["value"]["required"]["test"]
        for label, cases in (("none", ()), ("visitor", (foreign,)), ("mixed", (foreign, primary))):
            database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), cases)
            with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served:
                with served.run(f"required-untyped-count:{label}"):
                    web = apps.web(formplayer_runner, served)
                    menu = web.navigate(["0"])
                    assert screen_kind(menu) == "commands", menu
                    screen = web.navigate([*menu["selections"], "1"])
                    if screen_kind(screen) == "entities":
                        action, = (index for index, item in enumerate(screen["actions"])
                                   if item["text"] == "Search All Cases")
                        screen = web.navigate([*screen["selections"], f"action {action}"])
                    assert screen_kind(screen) == "query", screen
                    village, = [display for display in screen["displays"] if display["id"] == "village"]
                    restore, *_ = served.hq.restores
                    restored_types = [case.case_type for case in casedata.database_of_restore(restore).cases]
                    assert ("commcare-user" in restored_types) is worker_records, restored_types
                    seen[label] = village
        evidence("search-required-untyped-count", {"stored": requirement.to_json(), "screens": seen})
        assert {name: bool(prompt["required"]) for name, prompt in seen.items()} == {
            "none": worker_records, "visitor": True, "mixed": True,
        }


@pytest.mark.parametrize("linked", [False, True], ids=["numeric-filter", "relationship-and-attribute-filter"])
def test_search_check_reads_a_filtered_restore_before_sending_the_answer(
    hq, editor_driver, formplayer_runner, evidence, linked,
):
    row, = [variant for variant in load_variants()
            if variant.id == "hq-search/required-counting-an-untyped-case-list"]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    prompt = dict(row.change["value"])
    message = "Give a village with a restored visiting record."
    conditions = ("[index/visit.ref = 'clinic-a'][@external_id = 'external-visit']" if linked
                  else "[@status = 'open'][ward = 'north'][number(visits) > 1]")
    test = f". = 'Override' or count(instance('casedb')/casedb/case{conditions}) > 0"
    prompt["required"] = {"test": None, "text": {}, "doc_type": "Assertion"}
    prompt["validations"] = [{"test": test, "text": {"en": message}, "doc_type": "Assertion"}]
    source["modules"][0]["search_config"]["properties"][1] = prompt
    source["cloudcare_enabled"] = True
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )
    stamp = "2025-12-01T08:00:00.000Z"

    def visitor(case_id, ward, visits, *, external_id=None, destination=None):
        return casedata.CaseRecord(
            case_id, "visitor", case_id, casedata.USER_ID, stamp, stamp, external_id,
            (("ward", ward), ("visits", visits)),
            (("visit.ref", "clinic", destination, "child"),) if destination else (),
        )

    if linked:
        contrasting = (
            casedata.CaseRecord("clinic-a", "clinic", "Clinic A", casedata.USER_ID, stamp, stamp, None, ()),
            casedata.CaseRecord("clinic-b", "clinic", "Clinic B", casedata.USER_ID, stamp, stamp, None, ()),
            visitor("wrong-identifier", "north", "2", destination="clinic-a", external_id="other-visit"),
            visitor("wrong-clinic", "north", "2", destination="clinic-b", external_id="external-visit"),
        )
        wanted = visitor("wanted", "north", "2", destination="clinic-a", external_id="external-visit")
    else:
        contrasting = (visitor("not-many", "north", "1"), visitor("not-north", "south", "12"))
        wanted = visitor("wanted", "north", "2")
    with hq_check(config) as (unit, _):
        with unit.operation("validation-filtered-restore:import", row.id.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Check restored visiting records")])
        module = operations.held_app(unit, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        saved_check, = operations.held_app(unit, app_id).modules[0].search_config.properties[1].validations
        assert saved_check.test == test
        def observe(stage):
            for label, cases, answer, expect_sent in (
                ("no-match", contrasting, "North", False),
                ("answer-override", contrasting, "Override", True),
                ("other-type-matches", (*contrasting, wanted), "North", True),
            ):
                database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), cases)
                with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served, \
                        served.run(f"validation-filtered-restore:{stage}:{label}"):
                    web = apps.web(formplayer_runner, served)
                    menu = web.navigate(["0"])
                    assert screen_kind(menu) == "commands", menu
                    path = [*menu["selections"], "1"]
                    screen = web.navigate(path)
                    if screen_kind(screen) == "entities":
                        action, = (index for index, item in enumerate(screen["actions"])
                                   if item["text"] == "Search All Cases")
                        path = [*screen["selections"], f"action {action}"]
                        screen = web.navigate(path)
                    assert screen_kind(screen) == "query", screen
                    result = web.navigate(path, query_data={screen["queryKey"]: {
                        "inputs": {"village": answer}, "execute": True,
                    }})
                    evidence(f"validation-filtered-restore-{stage}-{label}", {
                        "response": result, "requests": [request.params for request in served.hq.searches],
                    })
                    if expect_sent:
                        sent, = served.hq.searches
                        assert sent.values("village") == (answer,), sent.params
                    else:
                        assert not served.hq.searches
                        assert screen_kind(result) == "query", result
                        village, = [display for display in result["displays"] if display["id"] == "village"]
                        assert village["error"] == message, village

        observe("source")
        _republish_search(unit, editor_driver, app_id, module, 0, "Check the worker’s visiting records")
        observe("reopened")


def _districts_with_value_details():
    from proof.hq.test_lookup_upload import workbook

    return workbook([
        ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1", "field 2", "field 2 : property 1"),
         [("N", "districts", "yes", "id", "name", "lang")]),
        ("districts", ("UID", "Delete(Y/N)", "field: id", "name: lang 1", "field: name 1"),
         [(None, "N", "d1", "en", "Upper valley"), (None, "N", "d2", "fr", "Lower valley")]),
    ])


@pytest.mark.parametrize(("leaf", "label", "value", "sort", "labels", "values"), [
    pytest.param("/code", "case_name", "case_name", "case_name", None, None, id="retained-absent-column"),
    pytest.param("/code", ".", ".", ".", None, None, id="absent-column-alone"),
    pytest.param("/id", ".", ".", ".", ["d1", "d2"], ["d1", "d2"], id="leaf-value"),
    pytest.param("/id", "../name", ".", "../name", None, None, id="parent-label"),
    pytest.param("/id[. = 'd2']", ".", ".", ".", ["d2"], ["d2"], id="self-filter"),
    pytest.param("/id[. = 'd2']", "../name", ".", "../name", None, None, id="parent-label-and-filter"),
    pytest.param("", "name", "id", "instance('item-list:districts')/districts_list/districts[1]/name",
                 ["Upper valley", "Lower valley"], ["d1", "d2"], id="absolute-sort"),
    pytest.param("", "name[. != '']", "id", "name",
                 ["Lower valley", "Upper valley"], ["d2", "d1"], id="filtered-label"),
    pytest.param("/name", ".", "@lang", "@lang",
                 ["Upper valley", "Lower valley"], ["en", "fr"], id="selected-value-detail"),
    pytest.param("/name[@lang = 'fr']", ".", "@lang", "@lang",
                 ["Lower valley"], ["fr"], id="filtered-value-detail"),
    pytest.param("", "jr:itext(name)", "id", "name",
                 [None, None], ["d2", "d1"], id="label-with-translation-marker"),
])
def test_search_itemset_over_lookup_nodes(
    hq, editor_driver, formplayer_runner, evidence, leaf, label, value, sort, labels, values,
):
    row, = [variant for variant in load_variants()
            if variant.id == "hq-search/choices-read-from-a-child-of-the-editor-itemset"]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    prompt = dict(row.change["value"])
    prompt["itemset"] = {
        **prompt["itemset"],
        "nodeset": f"instance('item-list:districts')/districts_list/districts{leaf}",
        "label": label, "value": value, "sort": sort,
    }
    source["modules"][0]["search_config"]["properties"][5] = prompt
    source["cloudcare_enabled"] = True
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), ())
    with hq_check(config) as (unit, _):
        with unit.operation("lookup-choice-node:import", leaf.encode()):
            tables = _districts_with_value_details() if value == "@lang" else _districts()
            assert operations.upload_lookup_workbook(unit, tables, replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Lookup node choices")])
        module = operations.held_app(unit, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        stored = operations.held_app(unit, app_id).modules[0].search_config.properties[5].itemset
        assert stored.to_json() == prompt["itemset"]
        def observe(stage):
            with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served, served.run(stage):
                web = apps.web(formplayer_runner, served)
                menu = web.navigate(["0"])
                if label == "../name":
                    evidence(f"lookup-node-{stage}-unresolvable-parent", {"stored": stored.to_json(), "screen": menu})
                    assert menu["status"] == "error"
                    assert "Binding path [../name] not allowed" in menu["exception"], menu
                    assert not served.hq.searches
                    return
                assert screen_kind(menu) == "commands", menu
                path = [*menu["selections"], "1"]
                search = web.navigate(path)
                if screen_kind(search) == "entities":
                    action, = (index for index, item in enumerate(search["actions"])
                               if item["text"] == "Search All Cases")
                    path = [*search["selections"], f"action {action}"]
                    search = web.navigate(path)
                evidence(f"lookup-node-{stage}-query", {"stored": stored.to_json(), "screen": search})
                if leaf == "/code":
                    assert search["status"] == "error" and "item-list:districts" in search["exception"], search
                    assert not served.hq.searches
                    return
                assert screen_kind(search) == "query", search
                display, = [entry for entry in search["displays"] if entry["id"] == "district"]
                assert (display["itemsetChoices"], display["itemsetChoicesKey"]) == (labels, values), display
                selected = values[-1]
                web.navigate(path, query_data={search["queryKey"]: {
                    "inputs": {"district": selected}, "execute": True,
                }})
                request, = served.hq.searches
                assert request.values("district") == (selected,), request.params
                evidence(f"lookup-node-{stage}-request", request.params)

        observe("source")
        if labels is not None:
            _republish_search(unit, editor_driver, app_id, module, 0, "Clients by district", evidence=evidence)
            assert operations.held_app(unit, app_id).modules[0].search_config.properties[5].itemset.to_json() == prompt["itemset"]
            observe("reopened")


@pytest.mark.parametrize("scenario", [
    "editor-table-is-different", "sort-table-unavailable", "sort-table-declared",
    "current-answer-path", "legacy-answer-path", "lookup-root-wildcard",
    "lookup-row-wildcard", "lookup-value-wildcard", "search-input-collection",
    "search-input-filtered-rows", "search-input-wildcard-rows",
    "no-editor-source-lookup-path", "no-editor-source-answer-path", "no-editor-source-group-path",
    "worker-without-groups",
    "search-input-named-inline", "search-input-wrong-instance",
    "search-input-first-position", "search-input-tied-sort",
    "nested-translation-label",
    "search-input-shared-alias", "group-sort-unavailable", "group-sort-declared",
    "conditional-projection-fixture", "conditional-projection-fixture-declared", "lookup-child-sibling-filter",
    "search-choice-case-write", "lookup-missing-column",
    "parent-binding-nodeset", "parent-binding-label", "parent-binding-value", "parent-binding-sort",
])
def test_search_choice_paths_share_the_devices_instances(
    hq, editor_driver, formplayer_runner, evidence, scenario,
):
    from proof.formplayer.test_parent_path_search import workbook

    variant_id = ("hq-search/choices-from-the-worker-groups" if scenario == "no-editor-source-group-path"
                  else "hq-search/choices-read-from-a-child-of-the-editor-itemset")
    row, = [variant for variant in load_variants() if variant.id == variant_id]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    source["cloudcare_enabled"] = True
    writes_case = scenario == "search-choice-case-write"
    if writes_case:
        followup = source["modules"][0]["forms"][1]
        followup["actions"]["update_case"]["update"]["visit_note"] = {
            "question_path": "/data/visit_note", "update_mode": "always",
            "doc_type": "ConditionalCaseUpdate",
        }
    if scenario == "search-input-named-inline":
        configuration = source["modules"][0]["search_config"]
        configuration.update(inline_search=True, auto_launch=True, instance_name="client_results")
        for default in configuration["default_properties"]:
            default["defaultValue"] = default["defaultValue"].replace(
                "instance('search-input:results')", "instance('search-input:results:client_results')",
            )
    properties = source["modules"][0]["search_config"]["properties"]
    prompt = dict(row.change["value"])
    nodes = "instance('item-list:districts')/districts_list/districts"
    wards = "instance('item-list:wards')/wards_list/wards"
    itemset = {
        "instance_id": "item-list:districts", "nodeset": nodes,
        "label": "name", "value": "id", "sort": "name", "doc_type": "Itemset",
    }
    if scenario == "editor-table-is-different":
        itemset["nodeset"] = wards
    if scenario == "lookup-root-wildcard":
        itemset["nodeset"] = "instance('item-list:districts')/*/districts"
    if scenario in {"lookup-row-wildcard", "search-choice-case-write"}:
        itemset["nodeset"] = "instance('item-list:districts')/districts_list/*"
    if scenario == "no-editor-source-group-path":
        itemset = dict(prompt["itemset"])
        assert "instance_id" not in itemset
    elif scenario == "worker-without-groups":
        itemset.update(nodeset="instance('groups')/groups/group", value="@id")
    elif scenario.startswith("no-editor-source-"):
        del itemset["instance_id"]
        if scenario == "no-editor-source-lookup-path":
            itemset["nodeset"] = "instance('item-list:districts')/districts_list/*"
        else:
            itemset.update(nodeset="instance('search-input:results')/input/field", label="@name",
                           value=".", sort=".")
    if scenario == "lookup-value-wildcard":
        itemset.update(nodeset=nodes + "/*[. = 'd2']", label=".", value=".", sort=".")
    if scenario == "lookup-missing-column":
        itemset.update(nodeset=nodes + "/missing_column", label=".", value=".", sort=".")
    if scenario.startswith("parent-binding-"):
        binding = scenario.removeprefix("parent-binding-")
        itemset[binding] = nodes + "/../name" if binding == "nodeset" else "../name"
    if scenario == "search-input-collection":
        itemset.update(nodeset="instance('search-input:results')/input/field[@name = 'seed']",
                       label="@name", value=".", sort=".")
    if scenario in {"search-input-named-inline", "search-input-wrong-instance"}:
        instance = "client_results" if scenario == "search-input-named-inline" else "different_query"
        itemset.update(nodeset=f"instance('search-input:results:{instance}')/input/field[@name = 'seed']",
                       label="@name", value=".", sort=".")
    if scenario in {"search-input-first-position", "search-input-tied-sort"}:
        field = "field[1]" if scenario == "search-input-first-position" else "field"
        itemset.update(nodeset=f"instance('search-input:results')/input/{field}",
                       label="@name", value=".", sort=".")
    if scenario == "search-input-shared-alias":
        itemset.update(
            nodeset="instance('search-input')/input/field[count(instance('search-input:results')/input/field) = 1]",
            label="@name", value=".", sort=".",
        )
    if scenario == "nested-translation-label":
        witness = next(row for row in load_variants()
                       if row.id == "hq-search/translation-choice-label-truncated-by-core")
        prompt = dict(witness.change["value"])
        itemset = dict(prompt["itemset"])
    if scenario.startswith("group-sort-"):
        itemset["sort"] = "instance('groups')/groups"
    if scenario == "conditional-projection-fixture":
        itemset["label"] = f"name[if(true(), true(), count({wards}) > 0)]"
    if scenario == "conditional-projection-fixture-declared":
        itemset["label"] = f"name[count({wards}[id = 'w2']) > 0]"
        properties.append({
            "name": "declares_wards", "label": {"en": "Starting ward"}, "exclude": True,
            "default_value": f"{wards}[1]/name", "doc_type": "CaseSearchProperty",
        })
    if scenario == "lookup-child-sibling-filter":
        itemset.update(nodeset=nodes + "/id[../name = 'Lower valley']", label=".", value=".", sort=".")
    if scenario in {"search-input-filtered-rows", "search-input-wildcard-rows"}:
        field = "*" if scenario == "search-input-wildcard-rows" else "field"
        itemset.update(nodeset=f"instance('search-input:results')/input/{field}[. = 'd2']",
                       label="@name", value=".", sort=".")
    if scenario.startswith("sort-table-"):
        itemset["sort"] = wards + "[1]/name"
    if scenario.endswith("answer-path"):
        alias = "search-input" if scenario.startswith("legacy") else "search-input:results"
        itemset["sort"] = f"instance('{alias}')/input/field[@name = 'seed']"
    prompt["itemset"] = itemset
    properties[5] = prompt
    if scenario in {"search-input-first-position", "search-input-tied-sort", "search-input-shared-alias"}:
        for name, value in [("b", "d2" if scenario == "search-input-tied-sort" else "d1"), ("a", "d2")]:
            properties.append({
                "name": name, "label": {"en": name}, "exclude": True, "default_value": f"'{value}'",
                "doc_type": "CaseSearchProperty",
            })
    elif scenario in {"sort-table-declared", "current-answer-path", "legacy-answer-path", "group-sort-declared"} or scenario.startswith("search-input-"):
        properties.append({
            "name": "seed", "label": {"en": "Starting field"}, "exclude": True,
            "default_value": (
                wards + "[1]/name" if scenario == "sort-table-declared" else
                "count(instance('groups')/groups)" if scenario == "group-sort-declared" else "'d2'"
            ),
            "doc_type": "CaseSearchProperty",
        })
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )
    fixtures = workbook([
        ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1", "field 2"),
         [("N", "districts", "yes", "id", "name"), ("N", "wards", "yes", "id", "name")]),
        ("districts", ("UID", "Delete(Y/N)", "field: id", "field: name"),
         [(None, "N", "d1", "Upper valley"), (None, "N", "d2", "Lower valley")]),
        ("wards", ("UID", "Delete(Y/N)", "field: id", "field: name"),
         [(None, "N", "w1", "Coastal ward"), (None, "N", "w2", "Inland ward")]),
    ])
    targets = ()
    if writes_case:
        stamp = "2025-01-01T08:00:00.000Z"
        targets = tuple(
            casedata.CaseRecord(
                case_id, "client", "Amina", casedata.USER_ID, stamp, stamp, None,
                (("district", district), ("last_visit", "2025-01-01"), ("visit_note", "Original")), (),
            )
            for case_id, district in (("selected-district-client", "d2"), ("other-district-client", "d1"))
        )
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), targets)
    with hq_check(config) as (unit, _):
        with unit.operation("author device instance choices", scenario.encode()):
            assert operations.upload_lookup_workbook(unit, fixtures, replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Shared choice instances")])
        module = operations.held_app(unit, app_id).modules[0]
        recoverable = scenario == "no-editor-source-lookup-path"
        if scenario.startswith("no-editor-source-"):
            from proof.editors.hq import EditorRunFailed

            with pytest.raises(EditorRunFailed, match=r"Cannot read properties of undefined \(reading 'includes'\)") as failure:
                pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id, deadline=8)
            evidence("choice-path-without-editor-source", {
                "failure": str(failure.value), "stored": module.search_config.properties[5].itemset.to_json(),
            })
            stored = operations.held_app(unit, app_id).modules[0].search_config.properties[5].itemset
            assert stored.to_json() == itemset
            if not recoverable:
                _republish_search(
                    unit, editor_driver, app_id, module, 0, "Clients by district", evidence=evidence,
                    expected_finding=("case-search/itemset-nodeset-other-than-a-table-s-item-list", "district"),
                )
                return
        else:
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts

        bad_binding = scenario == "lookup-missing-column" or scenario.startswith("parent-binding-")

        def observe(stage):
            stored = operations.held_app(unit, app_id).modules[0].search_config.properties[5].itemset.to_json()
            expected = {**itemset, "instance_id": "item-list:districts"} if recoverable and stage != "source" else itemset
            assert stored == expected, stored
            with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served, served.run(stage):
                web = apps.web(formplayer_runner, served)
                menu = web.navigate(["0"])
                if bad_binding and menu.get("status") == "error":
                    assert not served.hq.searches
                    evidence(f"search-instances-{stage}", menu)
                    return
                if scenario == "nested-translation-label":
                    assert menu["status"] == "error" and "name[position(" in menu["exception"], menu
                    assert "Mismatched brackets or parentheses" in menu["exception"]
                    assert not served.hq.searches
                    evidence(f"search-instances-{stage}", menu)
                    return
                if scenario in {"group-sort-unavailable", "worker-without-groups"} and menu.get("status") == "error":
                    assert "groups" in menu["exception"] and not served.hq.searches, menu
                    evidence(f"search-instances-{stage}", menu)
                    return
                assert screen_kind(menu) == "commands", menu
                path = [*menu["selections"], "1"]
                search = web.navigate(path)
                if screen_kind(search) == "entities":
                    action, = (index for index, item in enumerate(search["actions"])
                               if item["text"] == "Search All Cases")
                    path = [*search["selections"], f"action {action}"]
                    search = web.navigate(path)
                evidence(f"search-instances-{stage}", {"screen": search, "stored": stored})
                if scenario == "sort-table-unavailable":
                    assert search["status"] == "error" and "item-list:wards" in search["exception"], search
                    assert not served.hq.searches
                    return
                if bad_binding:
                    assert search["status"] == "error" and search.get("exception"), search
                    assert not served.hq.searches
                    return
                if scenario == "lookup-root-wildcard":
                    assert search["status"] == "error" and "item-list:districts" in search["exception"], search
                    assert not served.hq.searches
                    return
                if scenario in {"group-sort-unavailable", "worker-without-groups"}:
                    assert search["status"] == "error" and "groups" in search["exception"], search
                    assert not served.hq.searches
                    return
                assert screen_kind(search) == "query", search
                field, = (entry for entry in search["displays"] if entry["id"] == "district")
                if scenario == "editor-table-is-different":
                    assert field["itemsetChoices"] == ["Coastal ward", "Inland ward"]
                    assert field["itemsetChoicesKey"] == ["w1", "w2"]
                    selected = "w2"
                elif scenario in {"lookup-value-wildcard", "lookup-child-sibling-filter"}:
                    assert field["itemsetChoices"] == ["d2"]
                    assert field["itemsetChoicesKey"] == ["d2"]
                    selected = "d2"
                elif scenario in {"search-input-first-position", "search-input-tied-sort", "search-input-shared-alias"}:
                    first_only = scenario == "search-input-first-position"
                    alias = scenario == "search-input-shared-alias"
                    assert field["itemsetChoices"] == (["a"] if first_only else ["b", "a"] if alias else ["a", "b"])
                    assert field["itemsetChoicesKey"] == (
                        ["d2"] if first_only else ["d1", "d2"] if alias else ["d2", "d2"]
                    )
                    selected = "d2"
                elif scenario.startswith("search-input-"):
                    assert field["itemsetChoices"] == ["seed"]
                    assert field["itemsetChoicesKey"] == ["d2"]
                    selected = "d2"
                elif recoverable or scenario in {"lookup-row-wildcard", "conditional-projection-fixture", "conditional-projection-fixture-declared", "search-choice-case-write"}:
                    assert field["itemsetChoices"] == ["Lower valley", "Upper valley"]
                    assert field["itemsetChoicesKey"] == ["d2", "d1"]
                    selected = "d2"
                else:
                    assert field["itemsetChoices"] == ["Upper valley", "Lower valley"]
                    assert field["itemsetChoicesKey"] == ["d1", "d2"]
                    selected = "d2"
                inputs = {"district": selected}
                if scenario in {"search-input-first-position", "search-input-tied-sort", "search-input-shared-alias"}:
                    inputs.update(a="d2", b="d2" if scenario == "search-input-tied-sort" else "d1")
                elif scenario.startswith("search-input-"):
                    inputs["seed"] = "d2"
                query_data = {search["queryKey"]: {"inputs": inputs, "execute": True}}
                executed = web.navigate(path, query_data=query_data)
                evidence(f"search-instances-completed-{stage}", executed)
                if scenario == "search-input-named-inline":
                    assert served.hq.searches, executed
                [request] = served.hq.searches
                assert request.values("district") == (selected,), request.params
                evidence(f"search-instances-request-{stage}", request.params)
                if writes_case:
                    from corehq.form_processor.models import CommCareCase, XFormInstance

                    chosen, control = targets
                    assert screen_kind(executed) == "entities", executed
                    assert [entity["id"] for entity in executed["entities"]] == [chosen.case_id]
                    opened = web.navigate([*map(str, executed["selections"]), chosen.case_id], query_data=query_data)
                    assert screen_kind(opened) == "form" and opened["title"] == "Followup Form", opened
                    [question] = [
                        node for node in opened["tree"]
                        if node["type"] == "question" and node["caption"] == "How did the visit go?"
                    ]
                    answer = f"Follow-up from {stage}"
                    submitted = web.submit(opened["session_id"], {question["ix"]: answer})
                    assert submitted["status"] == "success", submitted
                    [receipt] = served.hq.submissions
                    payload = ElementTree.fromstring(receipt.instance)
                    case = payload.find("{http://commcarehq.org/case/transaction/v2}case")
                    assert case is not None and case.get("case_id") == chosen.case_id
                    assert case.findtext("{*}update/{*}visit_note") == answer
                    actual = {
                        target.case_id: CommCareCase.objects.get_case(target.case_id, served.domain).get_case_property("visit_note")
                        for target in targets
                    }
                    assert actual == {chosen.case_id: answer, control.case_id: "Original"}, actual
                    instance_id = payload.findtext("{*}meta/{*}instanceID")
                    stored = XFormInstance.objects.get_form(instance_id, served.domain)
                    assert stored.is_normal and stored.xmlns == operations.held_app(unit, app_id).modules[0].forms[1].xmlns
                    evidence(f"search-write-{stage}", {
                        "form": stored.xmlns, "selections": opened["selections"], "actual": actual,
                    })

        if scenario == "search-input-wrong-instance":
            from proof.webapps.hq import ReleaseRefused

            with pytest.raises(ReleaseRefused, match="UnknownInstanceError.*search-input:results:different_query") as release:
                observe("source")
            evidence("search-choice-unrecognized-instance", str(release.value))
            _republish_search(
                unit, editor_driver, app_id, module, 0, "Clients with device choices", evidence=evidence,
                expected_finding=("case-search/choice-reads-an-unavailable-search-answer-instance", "district"),
            )
            return
        observe("source")
        expected_finding = {
            "sort-table-unavailable": ("expressions-and-data/lookup-table-instance-undiscovered-in-suite", "wards"),
            "lookup-root-wildcard": ("case-search/choice-binding-does-not-name-the-lookup-root", "district"),
            "nested-translation-label": ("case-search/choice-translation-key-label-closes-early", "district"),
            "group-sort-unavailable": ("case-search/choice-projection-fixture-is-not-loaded", "groups"),
            "lookup-missing-column": ("case-search/choice-nodes-from-a-missing-lookup-column", "missing_column"),
        }.get(scenario)
        if scenario.startswith("parent-binding-"):
            expected_finding = ("case-search/choice-binding-climbs-to-a-parent", binding)
        _republish_search(unit, editor_driver, app_id, module, 0, "Clients with device choices", evidence=evidence,
                          expected_finding=expected_finding,
                          observe_table_repair=observe if recoverable else None,
                          review_prompt="district" if recoverable or scenario in {"lookup-row-wildcard", "search-choice-case-write"} else None)
        if expected_finding is None:
            observe("reopened")
