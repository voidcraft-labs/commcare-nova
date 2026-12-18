"""Android keeps the Search sort keys it loaded while the worker filters or sorts a list.

An order cached across loads, a new draw on each filter, or the request order
winning over the short detail would each contradict these visits.
"""

from io import BytesIO
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.android import observe
from proof.android.client import FAILURE_HEADER, AndroidRequestRaised
from proof.android.test_case_lists import _texts
from proof.matrix.search_order_calculations import (
    COALESCE_WAIT, FAILING_WAITS, FILTER_ORDER, FILTER_TERMS, LIMIT, LOADING, MATCHES, ORDERS,
    REQUEST_ORDER, case_name_order, check_searches, publish_search_order, returned_cases,
    save_search_order, search_order_cases, search_order_project, visit_loaded_order, visit_quick_filter,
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
        orders = {}

        def visit(stage, label):
            with project.released(services.formplayer(), database=database, label=stage) as release:
                orders[stage] = _visit(release, database, inline, calculation, fn, android_evidence, stage, label)

        publish_search_order(project, editor_driver, inline, calculation, fn, identities, android_evidence,
                             web=False, visit=visit)
        if calculation not in FAILING_WAITS:
            # A single random order may happen to be alphabetical. Prove a
            # real change and restoration across the two independent loads.
            assert any(orders[stage] != sorted(orders[stage]) for stage in ("source", "published")), orders


def test_android_evaluates_the_coalesce_fallback_even_with_a_case_id(
    android_documents, hq, editor_driver, android_evidence, monkeypatch,
):
    from corehq.apps.case_search import utils as case_search

    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", LIMIT)
    document = android_documents["hq-search"]

    def visit(release, database, stage, label):
        _visit(release, database, False, COALESCE_WAIT, "sleep", android_evidence, stage, label, loading="ordinary")

    visit_loaded_order(document, editor_driver, services.formplayer(), android_evidence, "ordinary", visit,
                       web=False, database=search_order_cases(document), calculation=COALESCE_WAIT)


@pytest.mark.parametrize("loading", LOADING)
def test_android_quick_filter_reads_the_hidden_order_when_code_is_cached_or_deferred(
    android_documents, hq, editor_driver, android_evidence, monkeypatch, loading,
):
    from corehq.apps.case_search import utils as case_search

    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", LIMIT)

    def visit(release, database, stage, label):
        _visit(release, database, False, FILTER_ORDER, "sleep", android_evidence, stage, label, loading=loading)

    visit_quick_filter(android_documents["hq-search"], editor_driver, services.formplayer(),
                       android_evidence, loading, visit, web=False)


def _visit(release, database, inline, calculation, fn, android_evidence, stage, label, *, loading=None):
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
    fixtures = []
    try:
        record = observe.app(
            release, blobs, label=f"search-order-{storage}-{stage}", archive=archive, commands=[command],
            searches=list(FILTER_TERMS) if loading else ["Clinic", "Visit"], capture_sort_rows=True,
            search_answers={storage: {"village": "north"}},
            search_fixtures=fixtures,
        )
    except AndroidRequestRaised as error:
        if calculation not in FAILING_WAITS:
            raise
        # An uncaught exception on the loader thread can stop the reader
        # itself. The walk records a crash it sees on its own thread.
        stopped, header, report = error.log.rpartition(FAILURE_HEADER)
        if header:
            # afterTest prints only the first background error. A second
            # failure must remain visible even if the first was our wait.
            one_crash = "junit.framework.AssertionFailedError: Test failed due to 1 threads crashing off the main thread."
            if (FAILURE_HEADER in stopped or not report.startswith(one_crash)
                    or "CommCareTestApplication.afterTest" not in report):
                raise
        else:
            stopped = error.log
        details = {"stopped": stopped[-5000:], "report": report[:1200] if header else None}
    else:
        answer = blobs.get_json(record["answer"])
        exchanges = blobs.get_json(record["hq"])
        details = {"answer": answer, "exchanges": exchanges}
        walk = answer["walks"][command]
        stopped = (walk.get("raised") or {}).get("stack", "")
    searches = returned_cases(fixtures)
    android_evidence(f"search-order-{stage}", {"label": label, **details, "searches": searches})
    # The Android reader probes the input before submitting the chosen village.
    # Neither probe may supply the rows the worker sees.
    quoted, plain, submitted = searches
    for probe, village in ((quoted, 'it\'s "x"'), (plain, "proof")):
        params = dict(probe["params"])
        assert params["village"] == (village,) and params["commcare_sort"] == (REQUEST_ORDER,), probe
        assert probe["returned"] == [], probe
    check_searches([submitted])
    if calculation in FAILING_WAITS:
        # Require evaluation on a returned case. The same error raised in
        # a filter during expandReferenceList would never reach getEntity.
        assert "IllegalArgumentException: timeout value is negative" in stopped, stopped[-5000:]
        assert "XPathSleepFunc.evalBody" in stopped, stopped[-5000:]
        if loading == "ordinary":
            assert "NodeEntityFactory.getEntity" in stopped, stopped[-5000:]
        else:
            assert ("NodeEntityFactory.getEntity" in stopped or
                    "AsyncEntity.evaluateSortData" in stopped), stopped[-5000:]
        return
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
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
    names = {row.case_id: dict(row.properties)["client_name"] if loading else row.name for row in database.cases}
    assert sorted(listing["order"]) == MATCHES, listing
    opened = [names[key] for key in listing["order"]]
    if loading:
        # EntityLoaderHelper uses AsyncEntity for both cached and deferred Code.
        order = case_name_order(normalized=loading != "ordinary")
        assert listing["order"] == order, listing
        assert [_texts(row) for row in listing["rows"]] == [
            [names[key], f"code{key[-2:]}"] for key in order
        ], listing
        # The last Sort by choice restores the calculation after the Code pick.
        by_calculation = listing["sorted"][-1]
        assert by_calculation["option"] == f"(^) {label}", by_calculation
        assert by_calculation["before"] == [names[key] for key in MATCHES], by_calculation
        assert by_calculation["rows"] == opened, by_calculation
        # AsyncEntity reads the sort text of every field. Only a cache-enabled
        # detail falls back to the template for an uncached field without a sort.
        # Émile and Code identify the same row. Amina missed HQ's cut.
        matches = listing["searches"]["fuzzyOff"]
        target = [names["result-04"]]
        assert matches["emile"] == ([] if loading == "ordinary" else target), matches
        assert matches["code04"] == (target if loading == "ordinary" else []), matches
        assert matches["Clinic"] == ([] if loading == "lazy_load" else opened), matches
        assert matches["Amina"] == [], matches
        return
    assert [_texts(row) for row in listing["rows"]] == [[name] for name in opened], listing
    # Lists.sorted opens a second list with fresh keys. Switching back from
    # Name must restore this adapter's initial order, including its draws.
    by_name, by_calculation = listing["sorted"]
    initial = by_name["before"]
    assert sorted(initial) == sorted(opened), by_name
    assert by_name["option"] == "Name" and by_name["rows"] == sorted(opened), by_name
    assert by_calculation["before"] == by_name["rows"], by_calculation
    descending = stage == "published" and fn == "sleep"
    arrow = "(v)" if descending else "(^)"
    assert by_calculation["option"] == f"{arrow} {label}", by_calculation
    assert by_calculation["rows"] == initial, listing["sorted"]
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
        expected = [names[key] for key in (MATCHES[::-1] if descending else MATCHES)]
        assert by_calculation["rows"] == expected, by_calculation
        assert all(visit == expected for visit in visits), visits
    return initial
