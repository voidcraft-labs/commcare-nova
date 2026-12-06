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


def test_search_sends_a_property_from_the_second_restored_case(hq, editor_driver, formplayer_runner, evidence):
    row, = [variant for variant in load_variants()
            if variant.id == "hq-search/value-from-the-second-case-in-the-device-database"]
    source = json.loads((HQ_APPS / row.base / "app.json").read_bytes())
    assert row.change["pointer"] == "/modules/1/search_config/default_properties/-"
    source["modules"][1]["search_config"]["default_properties"].append(row.change["value"])
    source["cloudcare_enabled"] = True
    stamp = "2025-12-01T08:00:00.000Z"
    config = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )

    def record(case_id, case_type, village):
        return casedata.CaseRecord(
            case_id, case_type, case_id, casedata.USER_ID, stamp, stamp, None,
            (("village", village), ("standing", "active"), ("district", "d1")),
        )

    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        record("a-household", "household", "Oak"),
        record("b-client", "client", "Cedar"),
        record("c-client", "client", "Pine"),
        record("d-client", "client", "Birch"),
    ))
    with hq_check(config) as (unit, _):
        with unit.operation("restored-case-position:import", row.id.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Second restored case Search")])

        module = operations.held_app(unit, app_id).modules[1]
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        defaults = operations.held_app(unit, app_id).modules[1].search_config.default_properties
        assert defaults[-1].defaultValue == row.change["value"]["defaultValue"]

        with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served:
            with served.run("restored-case-position"):
                web = apps.web(formplayer_runner, served)
                screen = web.navigate(["1"])
                if screen_kind(screen) == "commands":
                    assert len(screen["commands"]) == 1, screen
                    screen = web.navigate([*screen["selections"], "0"])
                request, = served.hq.searches
                evidence("restored-case-position", {"request": request.params, "screen": screen})
                assert request.values("_xpath_query") == (
                    "standing = 'active' and district = 'd1'", "village = 'Pine'",
                )
                assert screen_kind(screen) == "entities", screen
                assert [entity["id"] for entity in screen["entities"]] == ["c-client"], screen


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
