"""Android Search answers as workers type, change a dropdown and submit to HQ."""

import json
from dataclasses import replace
from urllib.parse import parse_qs, urlsplit

import pytest

from proof.android import observe
from proof.android.predicates import texts
from proof.editors import pages
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.search_answer_checks import (
    CODE, COMMAND, COUNT_MESSAGE, built_checks, checked_database, exercise_search_checks, save_failing_start,
)
from proof.observe import services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq


pytestmark = pytest.mark.reader("android")


def test_typing_keeps_a_filtered_district_until_another_dropdown_changes(
    android_documents, hq, editor_driver, android_evidence,
):
    from proof.matrix.bases.search import field, save_search

    document = android_documents["hq-search"]
    seed = checked_database(document)
    # Both cases match the stale answer. Only the second matches the extra dropdown.
    database = replace(seed, cases=tuple(
        replace(case, case_id=f"client-{code}", properties=(
            ("standing", "active"), ("village", "d2"), ("district", "d1"), ("client_code", code),
        ))
        for case, code in zip(seed.cases, ("d1", "d2"), strict=True)
    ))
    table = {
        "instance_id": "item-list:districts", "nodeset": "instance('item-list:districts')/districts_list/districts",
        "label": "name", "value": "id", "sort": "name",
    }
    village = "instance('search-input:results')/input/field[@name='village']"
    filtered = {**table, "nodeset": f"{table['nodeset']}[id = {village}]"}
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, editor_driver, project.unit.operation)
        _pages.turn_web_apps_on(author, project.app_id)
        save_search(
            author, project.app_id, 1, auto_launch=True,
            fields=[
                field("village", "Village", default_value="'d1'"),
                field("district", "District", appearance="fixture", fixture=json.dumps(filtered), default_value="'d1'"),
                # Same choices as District. Keep this answer local so the two HQ searches stay comparable.
                field("service_area", "Service area", appearance="checkbox", fixture=json.dumps(filtered),
                      default_value="'d1'", exclude=True),
                field("client_code", "Referral district", appearance="fixture", fixture=json.dumps(table)),
            ],
        )
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, project.module_id(1))
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        prompts = operations.held_app(project.unit, project.app_id).get_module(1).search_config.properties
        for name, widget in (("district", "select1"), ("service_area", "checkbox")):
            prompt = next(p for p in prompts if p.name == name)
            assert (prompt.input_, prompt.itemset.nodeset, prompt.default_value) == (widget, filtered["nodeset"], "'d1'")
            assert bool(prompt.exclude) == (name == "service_area")

        with project.released(services.formplayer(), database=database) as release:
            archive = observe.release_archive(release)

            def search(label, edits, expected, matches):
                blobs = Blobs()
                record = observe.app(
                    release, blobs, label=label, archive=archive, commands=[COMMAND], search_answers={"results": edits},
                )
                answer = blobs.get_json(record["answer"])
                assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
                walk = answer["walks"][COMMAND]
                [query] = [step["query"] for step in walk["steps"] if "query" in step]
                exchanges = blobs.get_json(record["hq"])[query["hqAnsweredBeforePress"]:query["hqAnsweredAfterPress"]]
                android_evidence(label, {"walk": walk, "requests": exchanges, "completed": answer["completedSearches"]})
                [request] = [item for item in exchanges if "/phone/search/" in item["url"]]
                params = parse_qs(urlsplit(request["url"]).query, keep_blank_values=True)
                assert request["status"] == 200 and params == {
                    "case_type": ["client"], **{key: [value] for key, value in expected.items() if key != "service_area"},
                }, request
                assert query["RemoteQuerySessionManager.getRawQueryParams"] == params, query
                assert query["RemoteQuerySessionManager.getUserQueryValues"] == expected, query
                [completed] = answer["completedSearches"]
                assert completed["submitted"] == expected, completed
                [results] = [step["list"] for step in walk["steps"] if "list" in step]
                assert sorted(results["order"]) == matches, results
                return query["editStates"]

            # The screen writes a text answer before checking whether choices need refreshing.
            typed = {"village": "d2"}
            starting_choices = {"district": "d1", "service_area": "d1"}
            opened, stale = search(
                "typed-village", [typed], {**typed, **starting_choices}, ["client-d1", "client-d2"],
            )
            for state, value in ((opened, "d1"), (stale, "d2")):
                assert state["displayed"] == {"village": value, "district": "Upper valley", "client_code": ""}, state
                assert state["items"]["district"] == ["", "Upper valley"], state
                assert state["answers"] == {"village": value, **starting_choices}, state

            # Repeat on a fresh screen and change only the independent dropdown after typing.
            again, before, refreshed = search(
                "changed-dropdown", [typed, {"client_code": "Lower valley"}],
                {**typed, "client_code": "d2"}, ["client-d2"],
            )
            assert (again, before) == (opened, stale)
            assert refreshed["displayed"] == {"village": "d2", "district": "", "client_code": "Lower valley"}, refreshed
            assert refreshed["items"]["district"] == ["", "Lower valley"], refreshed
            assert refreshed["answers"] == {**typed, "client_code": "d2"}, refreshed
            # Core dropped both selected values. Android refreshed only the spinner.
            for state in (opened, stale, refreshed):
                assert state["items"]["service_area"] == ["Upper valley"], state
                assert state["checked"] == {"service_area": ["Upper valley"]}, state


def test_installed_search_keeps_an_empty_starting_code_until_its_widget_changes(
    android_documents, hq, android_evidence,
):
    from proof.matrix.bases.search import ACTIVE_FILTER, RECUT_ROW, field, save_search

    document = android_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        _pages.turn_web_apps_on(author, project.app_id)
        # Both filters admit both cases. The clause sent to HQ shows whether Core counted a code node.
        save_search(
            author, project.app_id, 1, auto_launch=True,
            fields=[
                field("village", "Village"),
                field("client_code", "Client code", default_value="''"),
                field("last_visit", "Last visit between", appearance="daterange", default_value="''"),
            ],
            rows=[f"if(count({CODE}) = 1, {RECUT_ROW}, 'match-all()')"],
        )
        with project.released(services.formplayer(), database=checked_database(document)) as release:
            archive = observe.release_archive(release)
            # Queries.read sets text only on named widgets. An empty map still records the untouched manager.
            village = {"village": "north"}
            village_and_blank = {**village, "client_code": ""}
            for label, edits, expected, clause, matches in (
                ("untouched", {}, {"client_code": ""}, ACTIVE_FILTER, ["no-code"]),
                ("village", village, village_and_blank, ACTIVE_FILTER, ["no-code"]),
                ("cleared", village_and_blank, village, "match-all()", ["no-code", "with-code"]),
            ):
                blobs = Blobs()
                record = observe.app(
                    release, blobs, label=f"empty-code-{label}", archive=archive, commands=[COMMAND],
                    search_answers={"results": edits},
                )
                answer = blobs.get_json(record["answer"])
                assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
                walk = answer["walks"][COMMAND]
                [query] = [step["query"] for step in walk["steps"] if "query" in step]
                # Exclude the reader's own earlier presses on separate screens.
                exchanges = blobs.get_json(record["hq"])[query["hqAnsweredBeforePress"]:query["hqAnsweredAfterPress"]]
                android_evidence(label, {"walk": walk, "requests": exchanges, "completed": answer["completedSearches"]})
                [request] = [item for item in exchanges if "/phone/search/" in item["url"]]
                params = parse_qs(urlsplit(request["url"]).query, keep_blank_values=True)
                # A range is a separate control. Typing in another field leaves its
                # blank initial answer in the manager, request and completed Search.
                expected = {**expected, "last_visit": ""}
                assert query["RemoteQuerySessionManager.getUserQueryValues"] == expected, query
                assert query["RemoteQuerySessionManager.getRawQueryParams"] == params, request
                assert request["status"] == 200 and params == {
                    "case_type": ["client"], "_xpath_query": [clause],
                    **{name: [value] for name, value in expected.items()},
                }, request
                [completed] = answer["completedSearches"]
                assert completed["submitted"] == expected, completed
                [results] = [step["list"] for step in walk["steps"] if "list" in step]
                assert sorted(results["order"]) == matches, results


def test_installed_case_id_search_distinguishes_an_empty_default_from_a_cleared_field(
    android_documents, hq, editor_driver, android_evidence, monkeypatch,
):
    """Only an absent answer disables Nova's case ID comparison. A blank ID cannot offer a real case."""
    from proof.android.test_search_worker_pattern import _installed
    from proof.matrix.bases.search import field, save_list_filter, save_search
    from proof.matrix.search_phone import phone_response
    from proof.matrix.search_worker_pattern import exercise_saved_search

    document = android_documents["hq-search"]

    def configure(author, app_id):
        save_list_filter(author, app_id, 1, "")
        save_search(author, app_id, 1, fields=[field("case_id", "Client ID")])

    def inspect(project, stage, menu, read, adopted):
        if stage == "published":
            # Use Nova's simple field. HQ's own field sends a bare case_id parameter instead.
            doc = adopted["doc"]
            module = doc["moduleOrder"][1]
            [prompt] = doc["modules"][module]["caseListConfig"]["searchInputs"]
            return {"kind": "updateSearchInput", "moduleUuid": module, "uuid": prompt["uuid"], "searchInput": {
                "kind": "simple", "name": "case_id", "label": "Client ID", "type": "text", "property": "case_id",
                "default": {"kind": "term", "term": {"kind": "literal", "value": ""}},
            }}
        if stage != "edited":
            return
        [prompt] = menu.search_config.properties
        assert prompt.name == "case_id" and prompt.exclude and prompt.default_value == "''"
        with project.released(services.formplayer(), database=checked_database(document)) as release:
            archive = observe.release_archive(release)
            blank = {"case_id": ""}
            entered = {"case_id": "with-code"}
            for label, edits, held, clause, ids in (
                ("untouched", {}, blank, '@case_id = ""', []),
                ("cleared", blank, {}, "match-all()", ["no-code", "with-code"]),
                ("entered", entered, entered, '@case_id = "with-code"', ["with-code"]),
            ):
                answer, requests = _installed(release, archive, label, monkeypatch, [COMMAND], edits)
                walk = answer["walks"][COMMAND]
                completed = answer["completedSearches"]
                responses = {index: phone_response(*request) for index, *request in requests}
                android_evidence(label, {"walk": walk, "requests": responses, "completed": completed})
                [query] = [step["query"] for step in walk["steps"] if "query" in step]
                assert query["RemoteQuerySessionManager.getUserQueryValues"] == held, query
                before, after = query["hqAnsweredBeforePress"], query["hqAnsweredAfterPress"]
                [response] = [row for index, row in responses.items() if before <= index < after]
                params = response["params"]
                assert query["RemoteQuerySessionManager.getRawQueryParams"] == params, response
                assert "case_id" not in params and params["_xpath_query"] == [clause], response
                assert response["status"] == 200 and sorted(response["ids"]) == ids, response
                lists = [step["list"] for step in walk["steps"] if "list" in step]
                if not ids:
                    assert not lists and not completed and not query["finishing"], walk
                    assert query["toast"] == "Query response had no results", query
                else:
                    [result] = lists
                    [search] = completed
                    assert sorted(result["order"]) == ids and search["submitted"] == held, (result, search)

    exercise_saved_search(document, editor_driver, "case-id-search", configure, inspect)


def test_search_submits_despite_an_error_on_the_starting_answer(android_documents, hq, android_evidence):
    document = android_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        save_failing_start(project)
        with project.released(services.formplayer(), database=checked_database(document)) as release:
            blobs = Blobs()
            record = observe.app(
                release, blobs, label="invalid-start", archive=observe.release_archive(release), commands=[COMMAND],
                search_answers={"results": {}},
            )
            answer = blobs.get_json(record["answer"])
            walk = answer["walks"][COMMAND]
            [query] = [step["query"] for step in walk["steps"] if "query" in step]
            exchanges = blobs.get_json(record["hq"])[query["hqAnsweredBeforePress"]:query["hqAnsweredAfterPress"]]
            android_evidence("invalid-start", {"walk": walk, "requests": exchanges})
            assert query["openingErrors"] == {"village": COUNT_MESSAGE}, query
            assert query["RemoteQuerySessionManager.getUserQueryValues"] == {"village": "north"}, query
            [request] = [item for item in exchanges if "/phone/search/" in item["url"]]
            params = parse_qs(urlsplit(request["url"]).query, keep_blank_values=True)
            assert request["status"] == 200 and params["village"] == ["north"] and "client_code" not in params
            [results] = [step["list"] for step in walk["steps"] if "list" in step]
            assert sorted(results["order"]) == ["no-code", "with-code"], results


def test_installed_search_submits_for_a_missing_code_and_mixed_quotes(
    android_documents, hq, editor_driver, android_evidence,
):
    document = android_documents["hq-search"]
    database = checked_database(document)

    def worker(stage, label):
        with project.released(services.formplayer(), database=database, label=stage) as release:
            archive = observe.release_archive(release)
            suite = built_checks(archive)
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=f"answer-checks-{stage}", archive=archive, commands=[COMMAND], views=True,
                search_answers={"results": {"village": "north", "client_code": ""}},
            )
            answer = blobs.get_json(record["answer"])
            searches = [
                {"status": item["status"], "params": parse_qs(urlsplit(item["url"]).query, keep_blank_values=True)}
                for item in blobs.get_json(record["hq"]) if "/phone/search/" in item["url"]
            ]
            assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
            walk = answer["walks"][COMMAND]
            android_evidence(stage, {"suite": suite, "walk": walk, "requests": searches, "completed": answer["completedSearches"]})
            [query] = [step["query"] for step in walk["steps"] if "query" in step]
            assert label in texts(query["controls"]), query
            assert query["RemoteQuerySessionManager.getUserQueryValues"] == {"village": "north"}, query
            assert "client_code" not in query["RemoteQuerySessionManager.getRawQueryParams"]
            [omitted] = [item for item in searches if item["params"].get("village") == ["north"]]
            assert omitted["status"] == 200 and "client_code" not in omitted["params"], omitted
            assert answer["completedSearches"] == [{
                "query": "results", "submitted": {"village": "north"},
                "sources": {"results": True, "search-input:results": False},
            }]
            [results] = [step["list"] for step in walk["steps"] if "list" in step]
            assert results["count"] == 2, results
            # Queries.withAnswer enters both quote marks into the actual text fields and presses Search.
            assert not query["withAnswer"]["RemoteQuerySessionManager.getErrors"], query
            [quoted] = [item for item in searches if item["params"].get("client_code") == [observe.QUERY_ANSWER]]
            assert quoted["status"] == 200 and quoted["params"]["village"] == [observe.QUERY_ANSWER], quoted

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        exercise_search_checks(project, editor_driver, worker, property_filter=True)
