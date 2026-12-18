"""Android shows names locally and reads only the selected branch of each Search result."""

import pytest

from proof.android import observe
from proof.android.test_case_list_moments import _texts
from proof.formplayer.hq import SEARCHES
from proof.matrix import mixed_search_columns as mixed
from proof.matrix.search_order_calculations import returned_cases
from proof.observe import services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq


def _visit(release, archive, stage, evidence, *, village=None):
    blobs = Blobs()
    fixtures = []
    local = village is None
    command = mixed.LOCAL_COMMAND if local else mixed.COMMAND
    label = f"local-{stage}" if local else f"results-{stage}-{village}"
    # Naming the query even on the local visit makes Queries.read record any accidental submission.
    answers = {} if local else {"village": village}
    record = observe.app(
        release, blobs, label=label, archive=archive, commands=[command], views=True,
        search_answers={"results": answers}, search_fixtures=fixtures,
    )
    answer = blobs.get_json(record["answer"])
    searches = returned_cases(fixtures)
    requests = [entry for entry in blobs.get_json(record["hq"]) if entry["url_name"] in SEARCHES]
    evidence(label, {"answer": answer, "searches": searches, "requests": requests})
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    walk = answer["walks"][command]
    assert "raised" not in walk, walk
    if local:
        assert not any(step["screen"] == "QueryRequestActivity" for step in walk["steps"]), walk
        assert not requests and not searches, (requests, searches)
        assert answer["completedSearches"] == []
    else:
        assert requests and all(entry["walk"] == command for entry in requests), requests
        assert answer["completedSearches"] == [{
            "query": "results", "submitted": {"village": village},
            "sources": {"results": True, "search-input:results": False},
        }]
        # Exclude the Android reader's two text probes, which never match these cases.
        *probes, request = searches
        assert all(not probe["returned"] for probe in probes), probes
        mixed.check_hits(request, village)
    step = next(step for step in walk["steps"] if step["screen"] == "EntitySelectActivity")
    return walk, step


def _check_list(step, header, case_ids, rows):
    listing = step["list"]
    assert listing and not listing["alert"], step
    assert [_texts(cell) for cell in listing["header"][0]["children"]] == ["Name", header]
    assert listing["order"] == list(case_ids)
    assert [[_texts(cell) for cell in row["children"]] for row in listing["rows"]] == rows


@pytest.mark.reader("android")
def test_android_loads_numeric_results_and_stops_only_when_a_row_reads_the_answer(
    android_documents, hq, editor_driver, android_evidence,
):
    document = android_documents["hq-search"]
    database = mixed.database(document)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        for stage, header in mixed.stages(project, editor_driver, android_evidence):
            with project.released(services.formplayer(), database=database, label=stage) as release:
                archive = observe.release_archive(release)
                mixed.check_suite(archive)
                _, local = _visit(release, archive, stage, android_evidence)
                assert local["session"]["command"] == mixed.LOCAL_COMMAND
                _check_list(local, header, mixed.MATCHES["north"] + mixed.MATCHES["south"], [
                    ["Ada", "Ada"], ["Bea", "Bea"], ["Cora", "Cora"], ["Dan", "Dan"],
                ])
                _, loaded = _visit(release, archive, stage, android_evidence, village="south")
                _check_list(loaded, header, mixed.MATCHES["south"], [["Cora", "2"], ["Dan", "2"]])
                walk, failed = _visit(release, archive, stage, android_evidence, village="north")
                assert failed["list"] is None and failed["alert"]["title"] == "List failed to load", failed
                message = failed["alert"]["msg"]
                assert "instance(search-input:results)" in message and "has not been loaded" in message, failed
                assert not any(item.get("form", {}).get("loaded") for item in walk["steps"]), walk

@pytest.mark.reader("android")
def test_android_roster_paths(android_documents, hq, editor_driver, android_evidence):
    document = android_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        mixed.inspect_roster(project, editor_driver, automatic=True)
        with project.released(services.formplayer(), database=mixed.database(document), label="roster") as release:
            archive = observe.release_archive(release)
            for label, command in [("local", mixed.LOCAL_COMMAND), ("remote", mixed.COMMAND)]:
                blobs = Blobs()
                fixtures = []
                record = observe.app(
                    release, blobs, label=label, archive=archive, commands=[command], views=True,
                    search_answers={"results": {"village": "north"}}, search_fixtures=fixtures,
                )
                answer = blobs.get_json(record["answer"])
                android_evidence(f"roster-{label}", {"answer": answer, "requests": blobs.get_json(record["hq"])})
                walk = answer["walks"][command]
                step = next(step for step in walk["steps"] if step["screen"] == "EntitySelectActivity")
                assert not step.get("alert"), step
                assert step["list"]["rows"]
                assert bool(answer["completedSearches"]) == (label == "remote"), answer

