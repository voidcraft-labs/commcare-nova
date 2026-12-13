"""Android clears an empty text answer and sends Search without running either check."""

from urllib.parse import parse_qs, urlsplit

import pytest

from proof.android import observe
from proof.android.predicates import texts
from proof.matrix.search_answer_checks import COMMAND, built_checks, checked_database, exercise_search_checks
from proof.observe import services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq


pytestmark = pytest.mark.reader("android")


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
