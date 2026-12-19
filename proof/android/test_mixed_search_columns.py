"""Android can reach the Search calculation before loading the results."""

import pytest

from proof.android import observe
from proof.android.test_case_list_moments import _texts
from proof.editors import pages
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
def test_android_counts_the_same_root_before_and_after_search(
    android_documents, hq, editor_driver, android_evidence,
):
    document = android_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        mixed.roster_control(project, editor_driver, automatic=True)
        with project.released(services.formplayer(), database=mixed.database(document), label="roster") as release:
            archive = observe.release_archive(release)
            for village in (None, "north"):
                _, step = _visit(release, archive, "roster", android_evidence, village=village)
                ids = mixed.MATCHES["north"] + (() if village else mixed.MATCHES["south"])
                names = ("Ada", "Bea") if village else ("Ada", "Bea", "Cora", "Dan")
                _check_list(step, "Route", ids, [[name, mixed.ROSTER_VALUE] for name in names])


def _missing_prompt(walk, step):
    assert step["list"] is None and step["alert"]["title"] == "List failed to load", step
    message = step["alert"]["msg"]
    assert "instance(search-input:results)" in message and "has not been loaded" in message, step
    assert not any(item.get("form", {}).get("loaded") for item in walk["steps"]), walk


@pytest.mark.reader("android")
def test_android_cannot_read_the_answer_when_automatic_search_is_hidden(
    android_documents, hq, editor_driver, android_evidence,
):
    document = android_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        mixed.hide_search(project, mixed.save_status(project, editor_driver))
        with project.released(services.formplayer(), database=mixed.database(document), label="hidden") as release:
            archive = observe.release_archive(release)
            mixed.check_suite(archive)
            walk, local = _visit(release, archive, "hidden", android_evidence)
            assert local["session"]["command"] == mixed.LOCAL_COMMAND
            _missing_prompt(walk, local)


@pytest.mark.reader("android")
def test_android_loads_numeric_results_and_stops_only_when_a_row_reads_the_answer(
    android_documents, hq, editor_driver, android_evidence,
):
    document = android_documents["hq-search"]
    database = mixed.database(document)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        # Install the HQ source. Nova offers its republished copies on Web Apps only.
        mixed.save_status(project, editor_driver)
        saves = [(page, project.module_id(0)) for page in (pages.CASE_SEARCH, pages.CASE_LIST)]
        with project.released(services.formplayer(), database=database, label="source",
                              driver=editor_driver, saves=saves) as release:
            archive = observe.release_archive(release)
            mixed.check_suite(archive)
            walk, local = _visit(release, archive, "source", android_evidence)
            assert local["session"]["command"] == mixed.LOCAL_COMMAND
            _missing_prompt(walk, local)
            _, loaded = _visit(release, archive, "source", android_evidence, village="south")
            _check_list(loaded, "Status", mixed.MATCHES["south"], [["Cora", "2"], ["Dan", "2"]])
            walk, failed = _visit(release, archive, "source", android_evidence, village="north")
            _missing_prompt(walk, failed)
