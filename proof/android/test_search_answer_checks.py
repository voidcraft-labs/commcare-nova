"""Android keeps an empty starting answer until the worker edits it and skips Search checks."""

from urllib.parse import parse_qs, urlsplit

import pytest

from proof.android import observe
from proof.android.predicates import texts
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.search_answer_checks import CODE, COMMAND, built_checks, checked_database, exercise_search_checks
from proof.observe import services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq


pytestmark = pytest.mark.reader("android")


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
            fields=[field("village", "Village"), field("client_code", "Client code", default_value="''")],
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


def test_installed_search_skips_validation_for_a_missing_code_and_mixed_quotes(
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
        exercise_search_checks(project, editor_driver, worker)
