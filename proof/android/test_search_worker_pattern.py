"""The installed app sends worker-dependent filters and Search answers to HQ."""

from io import BytesIO
from urllib.parse import parse_qs
from zipfile import ZipFile

from lxml import etree
import pytest

from proof.android import observe
from proof.android.hq import DevicePeer
from proof.android.predicates import texts
from proof.android.test_case_lists import _first_list
from proof.checks.compare.app_strings import parse_app_strings
from proof.formplayer.hq import serve
from proof.matrix.search_phone import MESSAGE, MIXED, PHONE_MENUS, check_phone, exercise_phone_search, phone_response
from proof.matrix.search_worker_pattern import (
    COUNT_ANSWERS, LOCAL, MATCHES, check_child_count, check_search, exercise_child_count, exercise_search,
)
from proof.observe import services
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")
COMMAND = "search_command.m1"


def _installed(release, archive, label, monkeypatch, commands, answers):
    original = DevicePeer.http
    requests = []

    # Keep HQ's actual response before the device sorts the cases. The exchange
    # index ties a response to the press, independent of the reader's earlier probes.
    def capture(peer, request):
        response = original(peer, request)
        if "/phone/search/" in request.path:
            status, _, body = response
            requests.append((len(peer.exchanges) - 1, parse_qs(request.query, keep_blank_values=True), status, body))
        return response

    with monkeypatch.context() as patch:
        patch.setattr(DevicePeer, "http", capture)
        blobs = Blobs()
        record = observe.app(
            release, blobs, label=label, archive=archive, views=True, commands=commands,
            search_answers={"results": answers},
        )
        answer = blobs.get_json(record["answer"])
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    assert requests, answer
    return answer, requests


@pytest.mark.parametrize("empty_pattern", [False, True], ids=["anchored", "empty"])
def test_installed_search_follows_the_workers_name_pattern(
    hq, editor_driver, android_documents, android_walk_evidence, monkeypatch, empty_pattern,
):
    observations = {}

    def worker(project, stage, database, village):
        label = f"{stage}-{database.username}"
        with serve(
            project.unit, None, project.app_id, runner=services.formplayer(), database=database, label=label,
        ) as release:
            answer, requests = _installed(
                release, observe.release_archive(release), label, monkeypatch, ["m1-f0", COMMAND], {},
            )
        responses = []
        for _, params, status, body in requests:
            assert status == 200, (params, status, body[:300])
            responses.append(check_search(params, body, village))
        local = _first_list(answer["walks"]["m1-f0"])
        results = _first_list(answer["walks"][COMMAND])
        observations[label] = {"requests": responses, "local": local, "results": results}
        assert local["order"] == LOCAL, local
        assert results["order"] == MATCHES[village], results
        assert results["chose"] == MATCHES[village][0], results

    exercise_search(android_documents["hq-search"], editor_driver, worker, empty_pattern=empty_pattern)
    android_walk_evidence(observations)


def test_installed_search_loads_a_required_table_and_submits_even_when_a_join_fails(
    hq, editor_driver, android_documents, android_evidence, monkeypatch,
):
    from proof.matrix.search_prompt_functions import built_assertions, exercise_prompt_functions

    def worker(project, stage, database, expected):
        with serve(project.unit, None, project.app_id, runner=services.formplayer(), database=database, label=stage) as release:
            archive = observe.release_archive(release)
            android_evidence(f"{stage}-suite", built_assertions(archive, expected, stage))
            for value in ("north", "south"):
                label = f"{stage}-{value}"
                answer, requests = _installed(release, archive, label, monkeypatch, [COMMAND], {"village": value})
                walk = answer["walks"][COMMAND]
                responses = {index: phone_response(*request) for index, *request in requests}
                android_evidence(label, {"walk": walk, "requests": responses})
                [query] = [step["query"] for step in walk["steps"] if "query" in step]
                before, after = query["hqAnsweredBeforePress"], query["hqAnsweredAfterPress"]
                [response] = [row for index, row in responses.items() if before <= index < after]
                assert response["status"] == 200 and response["ids"] == [value], response
                assert query["RemoteQuerySessionManager.getUserQueryValues"] == {"village": value}
                assert _first_list(walk)["order"] == [value], walk

    exercise_prompt_functions(android_documents["hq-search"], editor_driver, worker)


@pytest.mark.parametrize("slot", ["required", "validation", "filter"])
def test_installed_search_stops_on_missing_inline_answers(
    hq, editor_driver, android_documents, android_walk_evidence, slot,
):
    from proof.matrix.search_prompt_functions import assert_missing_instance, exercise_stale_answer

    def worker(project, database):
        label = f"stale-{slot}"
        with serve(project.unit, None, project.app_id, runner=services.formplayer(), database=database, label=label) as release:
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=label, archive=observe.release_archive(release), views=True,
                commands=[COMMAND], search_answers={"results": {"village": "north"}},
            )
            answer = blobs.get_json(record["answer"])
        assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
        walk = answer["walks"][COMMAND]
        android_walk_evidence({"slot": slot, "walk": walk, "completed": answer["completedSearches"]})
        assert not answer["completedSearches"] and "steps" not in walk, walk
        error = walk["raised"]
        if slot == "filter":
            assert error["class"] == "org.javarosa.xpath.XPathMissingInstanceException", error
            assert_missing_instance(error["message"])
        else:
            # The paired Core session asserts the missing instance in the
            # opening check itself. QueryRequestActivity catches that XPath
            # error and returns without creating its UI controller. Android
            # then fails in onCreate, before the worker can start a query.
            assert error["class"] == "java.lang.NullPointerException", error
            assert "CommCareActivity.getUIManager()" in error["message"], error
            assert "CommCareActivity.isManagedUiActivity" in error["stack"], error
            assert "Queries.open" in error["stack"], error

    exercise_stale_answer(android_documents["hq-search"], editor_driver, slot, worker)


def test_installed_child_count_distinguishes_a_refused_date_from_an_empty_search(
    hq, editor_driver, android_documents, android_evidence, monkeypatch,
):
    def worker(project, database):
        with serve(project.unit, None, project.app_id, runner=services.formplayer(), database=database) as release:
            archive = observe.release_archive(release)
            for value in COUNT_ANSWERS:
                name = f"child-count-{value}"
                answer, requests = _installed(release, archive, name, monkeypatch, [COMMAND], {"children": value})
                walk = answer["walks"][COMMAND]
                completed = answer["completedSearches"]
                responses = {index: phone_response(*request) for index, *request in requests}
                android_evidence(name, {"walk": walk, "requests": responses, "completed": completed})
                [query] = [step["query"] for step in walk["steps"] if "query" in step]
                assert query["RemoteQuerySessionManager.getUserQueryValues"] == {"children": value}, query
                # Earlier probes press Search too. Only this worker's own press counts.
                before, after = query["hqAnsweredBeforePress"], query["hqAnsweredAfterPress"]
                [response] = [row for index, row in responses.items() if before <= index < after]
                assert query["RemoteQuerySessionManager.getRawQueryParams"] == response["params"], response
                check_child_count(value, response)
                if value == "2":
                    [search] = completed
                    assert search["submitted"] == {"children": value} and search["sources"]["results"], search
                    assert _first_list(walk)["order"] == ["two"], walk
                else:
                    assert not completed and not query["finishing"], query
                    assert not any("list" in step for step in walk["steps"]), walk
                    if value == "-1":
                        assert query["toast"] == "Query response had no results" and "errorText" not in query, query
                    else:
                        message = "Client-side error (code 400) received from network request."
                        assert query["errorText"] == message, query

    exercise_child_count(android_documents["hq-search"], editor_driver, worker)


@pytest.mark.parametrize("menu_index", PHONE_MENUS, ids=["own-forms", "listed-forms"])
def test_installed_phone_search_sends_a_guarded_query_for_mixed_quotes(
    hq, editor_driver, android_documents, android_evidence, monkeypatch, menu_index,
):
    command = f"search_command.m{menu_index}"

    def worker(project, stage, database, label):
        with serve(
            project.unit, None, project.app_id, runner=services.formplayer(), database=database, label=stage,
        ) as release:
            archive = observe.release_archive(release)
            # Check the validation is in the actual installed build even though Android skips it.
            with ZipFile(BytesIO(archive)) as files:
                suite = etree.fromstring(files.read("suite.xml"))
                strings = parse_app_strings(files.read("en/app_strings.txt"))
            queries = suite.xpath(".//remote-request[command/@id=$command]//query", command=command)
            assert queries
            android_evidence(f"{stage}-suite", [etree.tostring(q, encoding="unicode") for q in queries])
            for query in queries:
                assert query.get("storage-instance") == "results"
                assert not query.xpath("prompt[@key='phone']/validation")
                guards = query.xpath("prompt[@key='lookup']/validation")
                if stage == "source":
                    assert not guards
                else:
                    [guard] = guards
                    [locale] = guard.xpath("text/locale/@id")
                    assert guard.get("test") and strings[locale] == MESSAGE
            for key in ("lookup", "phone"):
                name = f"{stage}-{key}"
                answer, requests = _installed(release, archive, name, monkeypatch, [command], {key: MIXED})
                walk = answer["walks"][command]
                completed = answer["completedSearches"]
                responses = {index: phone_response(*request) for index, *request in requests}
                android_evidence(name, {"walk": walk, "requests": responses, "completed": completed})
                [query] = [step["query"] for step in walk["steps"] if "query" in step]
                assert query["opened"] and not query["finishingBeforePress"], query
                assert not query["withAnswer"]["RemoteQuerySessionManager.getErrors"], query
                assert label in texts(query["controls"]) and MIXED in texts(query["controls"]), query
                assert query["RemoteQuerySessionManager.getUserQueryValues"] == {key: MIXED}, query
                # The reader's earlier withAnswer and typed presses fill both text fields.
                # This press has just one answer and must issue its own request to HQ.
                before, after = query["hqAnsweredBeforePress"], query["hqAnsweredAfterPress"]
                [response] = [row for index, row in responses.items() if before <= index < after]
                assert query["RemoteQuerySessionManager.getRawQueryParams"] == response["params"], response
                check_phone(stage, key, MIXED, response)
                if key == "phone":
                    [search] = completed
                    assert search["submitted"] == {"phone": MIXED} and search["sources"]["results"], search
                    results = _first_list(walk)
                    assert results["order"] == ["quoted"] and results["chose"] == "quoted", results
                else:
                    assert not completed and not query["finishing"] and not any("list" in step for step in walk["steps"])
                    if stage == "source":
                        assert query["errorText"] == "Client-side error (code 400) received from network request.", query
                    else:
                        assert query["toast"] == "Query response had no results" and "errorText" not in query, query

    exercise_phone_search(android_documents["hq-search"], editor_driver, worker, menu_index=menu_index)
