"""Android keeps the Search sort keys it loaded while the worker filters a list.

An order cached across loads, a new draw on each filter, or the request order
winning over the short detail would each contradict these visits.
"""

from io import BytesIO
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.android import observe
from proof.android.test_case_lists import _texts
from proof.matrix.search_order_calculations import (
    EDITED_LABEL, LIMIT, MATCHES, ORDERS, REQUEST_ORDER, SOURCE_LABEL, publish_search_order, save_search_order,
    search_order_cases, search_order_project,
)
from proof.observe import services
from proof.observe.record import Blobs
from proof.webapps import hq as webapps_hq


pytestmark = pytest.mark.reader("android")


@pytest.mark.parametrize("inline", [False, True], ids=["standalone", "inline"])
@pytest.mark.parametrize(("calculation", "fn"), ORDERS)
def test_android_keeps_one_order_per_search_results_load(
    android_documents, hq, editor_driver, android_evidence, monkeypatch, inline, calculation, fn,
):
    from corehq.apps.case_search import utils as case_search

    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", LIMIT)
    document = android_documents["hq-search"]
    database = search_order_cases(document)
    with webapps_hq.authored_project(document, "A", configure=search_order_project) as project:
        identities = save_search_order(project, editor_driver, inline, calculation, web=False)
        with project.released(services.formplayer(), database=database, label="source") as release:
            _visit(release, database, inline, fn, android_evidence, "source", SOURCE_LABEL)
        publish_search_order(project, editor_driver, inline, calculation, fn, identities, android_evidence, web=False)
        with project.released(services.formplayer(), database=database, label="published") as release:
            _visit(release, database, inline, fn, android_evidence, "published", EDITED_LABEL)


def _visit(release, database, inline, fn, android_evidence, stage, label):
    storage = "results:inline" if inline else "results"
    archive = observe.release_archive(release)
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
    if inline:
        commands = suite.xpath("//entry[session/query/@storage-instance=$storage]/command/@id", storage=storage)
        command = next(command for command in commands if command.startswith("m0-f"))
    else:
        [command] = suite.xpath(
            "//remote-request[session/query/@storage-instance=$storage]/command/@id", storage=storage,
        )
        assert command == "search_command.m0"
    blobs = Blobs()
    record = observe.app(
        release, blobs, label=f"search-order-{storage}-{stage}", archive=archive, commands=[command],
        searches=["Clinic", "Visit"], search_answers={storage: {"village": "north"}},
    )
    answer = blobs.get_json(record["answer"])
    exchanges = blobs.get_json(record["hq"])
    android_evidence(f"search-order-{stage}", {"label": label, "answer": answer, "exchanges": exchanges})
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    walk = answer["walks"][command]
    assert not walk.get("raised"), walk
    [completed] = answer["completedSearches"]
    assert completed["query"] == storage and completed["sources"][storage], completed
    assert completed["submitted"] == {"village": "north"}, completed
    [request] = [
        exchange for exchange in exchanges
        if "/phone/search/" in exchange["url"] and parse_qs(urlsplit(exchange["url"]).query).get("village") == ["north"]
    ]
    assert request["status"] == 200, request
    assert parse_qs(urlsplit(request["url"]).query)["commcare_sort"] == [REQUEST_ORDER], request

    listing = next(step["list"] for step in walk["steps"] if step.get("list"))
    names = {row.case_id: row.name for row in database.cases}
    assert sorted(listing["order"]) == MATCHES, listing
    opened = [names[key] for key in listing["order"]]
    assert [_texts(row) for row in listing["rows"]] == [[name] for name in opened], listing
    # Lists.sorted opens a second list. Its first pick is the visible Name,
    # the second is the named hidden calculation. Both use the loaded cases.
    by_name, by_calculation = listing["sorted"]
    assert by_name["option"] == "Name" and by_name["rows"] == sorted(opened), by_name
    assert by_calculation["option"] == f"(^) {label}", by_calculation
    assert sorted(by_calculation["rows"]) == sorted(opened), by_calculation
    visits = [opened]
    # Each setting opens another list. Within one, the worker enters two
    # words that match every name exactly. The adapter must keep that order.
    for setting in ("asInstalled", "fuzzyOff"):
        matches = listing["searches"][setting]
        assert matches["Clinic"] == matches["Visit"], matches
        visits.append(matches["Clinic"])
    assert all(sorted(visit) == sorted(opened) for visit in visits), visits
    if fn in ("random", "uuid"):
        # Exclude the pick above. With every key tied it could inherit the
        # Name pick's order and appear to be a fresh draw.
        assert len({tuple(visit) for visit in visits}) > 1, visits
    else:
        expected = [names[key] for key in MATCHES]
        assert by_calculation["rows"] == expected, by_calculation
        assert all(visit == expected for visit in visits), visits
