"""Android can load the numeric branch but has no submitted-answer instance for the other branch."""

import pytest

from proof.android import observe
from proof.android.test_case_list_moments import _texts
from proof.matrix import mixed_search_columns as mixed
from proof.matrix.search_order_calculations import returned_cases
from proof.observe import services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq


def _search(release, archive, stage, village, evidence):
    blobs = Blobs()
    fixtures = []
    label = f"results-{stage}-{village}"
    record = observe.app(
        release, blobs, label=label, archive=archive, commands=[mixed.COMMAND], views=True,
        search_answers={"results": {"village": village}}, search_fixtures=fixtures,
    )
    answer = blobs.get_json(record["answer"])
    searches = returned_cases(fixtures)
    evidence(label, {"answer": answer, "searches": searches})
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    assert answer["completedSearches"] == [{
        "query": "results", "submitted": {"village": village},
        "sources": {"results": True, "search-input:results": False},
    }]
    # Exclude the Android reader's two text probes, which never match these cases.
    *probes, request = searches
    assert all(not probe["returned"] for probe in probes), probes
    mixed.check_hits(request, village)
    walk = answer["walks"][mixed.COMMAND]
    assert "raised" not in walk, walk
    step = next(step for step in walk["steps"] if step["screen"] == "EntitySelectActivity")
    return walk, step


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
                _, loaded = _search(release, archive, stage, "south", android_evidence)
                listing = loaded["list"]
                assert listing and not listing["alert"], loaded
                assert [_texts(cell) for cell in listing["header"][0]["children"]] == ["Name", header]
                assert listing["order"] == list(mixed.MATCHES["south"])
                assert [[_texts(cell) for cell in row["children"]] for row in listing["rows"]] == [
                    ["Cora", "2"], ["Dan", "2"],
                ]
                walk, failed = _search(release, archive, stage, "north", android_evidence)
                assert failed["list"] is None and failed["alert"]["title"] == "List failed to load", failed
                message = failed["alert"]["msg"]
                assert "instance(search-input:results)" in message and "has not been loaded" in message, failed
                assert not any(item.get("form", {}).get("loaded") for item in walk["steps"]), walk
