"""The order the worker sees after Search is independent of the order HQ uses to limit hits.

HQ's Case List editor keeps the calculation on the short detail. Formplayer
builds fresh entities before paging even when it can reuse the Search response.
Sending the calculation to HQ, ordering before the cutoff, drawing just once
for the list, or keeping the first draw across requests each changes a control.
"""

import pytest

from proof.matrix.search_order_calculations import (
    COALESCE_WAIT, FILTER_TERMS, LIMIT, LOADING, MATCHES, NEGATIVE_WAIT, ORDERS, case_name_order, check_searches,
    publish_search_order, returned_cases, save_search_order, search_order_cases, search_order_project,
    visit_loaded_order, visit_quick_filter,
)
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import SMALL_SCREEN, Session
from proof.webapps.test_search import HQ_SEARCH


pytestmark = pytest.mark.reader("webapps")


@pytest.mark.parametrize("inline", [False, True], ids=["standalone", "inline"])
@pytest.mark.parametrize(("calculation", "fn"), ORDERS)
def test_search_orders_the_returned_cases_again_on_each_page(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, monkeypatch, inline, calculation, fn,
):
    from corehq.apps.case_search import utils as case_search

    # The same small project limit used by the Search order controls in test_search.py.
    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", LIMIT)
    document = webapps_documents["hq-search"]
    database = search_order_cases(document)
    with webapps_hq.authored_project(document, "A", configure=search_order_project) as project:
        identities = save_search_order(project, editor_driver, inline, calculation, web=True)

        def visit(stage, label):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                _pages(release, database, editor_driver, evidence, calculation, fn, stage, label)

        publish_search_order(project, editor_driver, inline, calculation, fn, identities, evidence,
                             web=True, visit=visit)


@pytest.mark.parametrize("loading", LOADING)
def test_web_apps_quick_filter_reads_the_hidden_order_only_when_code_is_deferred(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, monkeypatch, loading,
):
    from corehq.apps.case_search import utils as case_search

    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", LIMIT)

    def visit(release, database, stage, label):
        release.hq.capture_search_fixtures = True
        journey = [
            *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
            *steps.arrive(any_screen=True), steps.SCREEN,
        ]
        for term in FILTER_TERMS:
            journey.extend([*steps.search_list(term), steps.SCREEN])
        run = Session(release, editor_driver).run(journey)
        searches = returned_cases(release.hq.searches)
        replies = [(item.request_json(), item.json()) for item in run.answered("navigate_menu")]
        evidence(f"quick-filter-{stage}", {
            "loading": loading, "label": label, "searches": searches, "replies": replies, "screens": run.screens,
            "errors": run.page_errors, "dialogs": run.dialogs,
        })
        assert not run.page_errors and not run.dialogs, run.screens
        assert not any(step.get("missed") for step in run.outcomes), run.outcomes
        check_searches(searches)
        # EntityScreenHelper selects AsyncNodeEntityFactory for deferred loading.
        # Cache alone keeps accents in the order and matches the visible fields.
        deferred = loading == "lazy_load"
        order = case_name_order(normalized=deferred)
        expected = {
            "": order,
            "emile": ["result-04"] if deferred else [],
            "code04": [] if deferred else ["result-04"],
            "Clinic": [] if deferred else order,
            "Amina": [],
        }
        names = {case.case_id: dict(case.properties)["client_name"] for case in database.cases}
        lists = [(sent, answer) for sent, answer in replies if answer.get("type") == "entities"]
        for (term, ids), (sent, answer), screen in zip(expected.items(), lists, run.screens, strict=True):
            assert (sent.get("search_text") or "") == term, sent
            assert [row["id"] for row in answer["entities"]] == ids, (term, answer)
            rows = screen["list"]["rows"]
            assert [row["id"] for row in rows] == [f"row-{key}" for key in ids], (term, screen)
            assert [[cell["text"] for cell in row["cells"]] for row in rows] == [
                [names[key], f"code{key[-2:]}"] for key in ids
            ], (term, screen)

    visit_quick_filter(webapps_documents["hq-search"], editor_driver, formplayer_runner, evidence,
                       loading, visit, web=True)


@pytest.mark.parametrize(("loading", "names", "calculation", "expected"), [
    # Name wraps from Clinic Visit 11 to Clinic Visit 00 at result-08.
    pytest.param("lazy_load", "distinct", NEGATIVE_WAIT, MATCHES[7:] + MATCHES[:7], id="deferred-distinct"),
    pytest.param("lazy_load", "single", NEGATIVE_WAIT, ["result-10"], id="deferred-single"),
    pytest.param("lazy_load", "tied", NEGATIVE_WAIT, None, id="deferred-tied"),
    pytest.param("ordinary", "distinct", NEGATIVE_WAIT, None, id="ordinary-distinct"),
    # The tie reaches the calculation. A short-circuiting coalesce would show the list.
    pytest.param("lazy_load", "tied", COALESCE_WAIT, None, id="eager-coalesce"),
])
def test_web_apps_reads_only_the_deferred_sort_keys_needed_to_open_search_results(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, monkeypatch,
    loading, names, calculation, expected,
):
    """EntitySorter stops at the first difference. A lone hit needs no comparison at all.
    The ordinary factory evaluates the same hidden sort while creating each entity.
    """
    from corehq.apps.case_search import utils as case_search

    limit = 1 if names == "single" else LIMIT
    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", limit)
    document = webapps_documents["hq-search"]

    def visit(release, database, stage, label):
        release.hq.capture_search_fixtures = True
        journey = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form")]
        if expected is not None:
            journey.extend(steps.arrive(any_screen=True))
        journey.append(steps.SCREEN)
        probe_filter = loading == "lazy_load" and names == "distinct"
        if probe_filter:
            # EntitySortUtil stops reading a row as soon as Name matches.
            # A miss reaches the hidden sort even though no names tie.
            journey.extend([*steps.search_list("Clinic"), steps.SCREEN, *steps.search_list("missing"), steps.SCREEN])
        run = Session(release, editor_driver).run(journey)
        searches = returned_cases(release.hq.searches)
        replies = [(exchange.request_json(), exchange.json()) for exchange in run.answered("navigate_menu")]
        evidence(f"order-comparison-{stage}", {
            "loading": loading, "names": names, "label": label, "searches": searches, "replies": replies,
            "screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs,
        })
        assert not run.page_errors and not run.dialogs, run.screens
        assert not any(step.get("missed") for step in run.outcomes), run.outcomes
        check_searches(searches, limit=limit)
        screens = run.screens
        if probe_filter:
            *screens, missed = screens
            [(index, sent, failure)] = [
                (i, sent, answer) for i, (sent, answer) in enumerate(replies) if answer.get("status") == "error"
            ]
            assert sent.get("search_text") == "missing", sent
            results = [answer for sent, answer in replies
                       if sent.get("search_text") == "missing" and answer.get("type") == "entities"]
            _check_negative_wait(results, [failure], missed)
            # Web Apps navigates back after an error. Check the original
            # opening and match before any automatic return to that list.
            replies = replies[:index]
        lists = [(sent, answer) for sent, answer in replies if answer.get("type") == "entities"]
        errors = [answer for _, answer in replies if answer.get("status") == "error"]
        if expected is None:
            [screen] = screens
            _check_negative_wait(lists, errors, screen)
            return
        assert not errors, errors
        visible = {case.case_id: dict(case.properties) for case in database.cases}
        terms = ("", "Clinic") if probe_filter else ("",)
        for term, (sent, answer), screen in zip(terms, lists, screens, strict=True):
            assert (sent.get("search_text") or "") == term, sent
            assert [row["id"] for row in answer["entities"]] == expected, answer
            rows = screen["list"]["rows"]
            assert [row["id"] for row in rows] == [f"row-{key}" for key in expected], screen
            assert [[cell["text"] for cell in row["cells"]] for row in rows] == [
                [visible[key]["client_name"], visible[key]["client_code"]] for key in expected
            ], screen

    visit_loaded_order(
        document, editor_driver, formplayer_runner, evidence, loading, visit, web=True,
        database=search_order_cases(document, tie_names=names == "tied"), calculation=calculation,
        name_first=names != "single",
    )


def _check_negative_wait(lists, errors, screen):
    # Only Default order contains sleep(). HQ has returned matches before
    # Thread.sleep rejects the negative wait and Web Apps shows that error.
    assert not lists, lists
    [failure] = errors
    assert "timeout value is negative" in failure["exception"], failure
    assert failure["exception"] in screen["alerts"], screen


def _pages(release, database, editor_driver, evidence, calculation, fn, stage, label):
    release.hq.capture_search_fixtures = True
    turns = [0, 1] * (4 if fn in ("random", "uuid") else 1)
    journey = [
        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
        *steps.arrive(any_screen=True), steps.SCREEN,
        *steps.type_prompt(0, "north"), *steps.run_search(),
    ]
    if calculation == NEGATIVE_WAIT:
        journey.append(steps.SCREEN)
    else:
        journey.extend([*steps.arrive(any_screen=True), steps.SCREEN])
        for page in turns[1:]:
            journey.extend([*steps.turn_to(page), steps.SCREEN])
    run = Session(release, editor_driver).run(journey, viewport=SMALL_SCREEN)
    searches = returned_cases(release.hq.searches)
    replies = [(exchange, exchange.json()) for exchange in run.answered("navigate_menu")]
    errors = [answer for _, answer in replies if answer.get("status") == "error"]
    navigations = [
        (exchange.request_json(), answer, any(HQ_SEARCH in path for _, path in exchange.asked))
        for exchange, answer in replies if answer.get("type") == "entities"
    ]
    evidence(f"pages-{stage}", {
        "label": label, "calculation": calculation, "searches": searches, "navigations": navigations,
        "screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs, "failures": errors,
    })
    assert not run.page_errors and not run.dialogs, run.screens
    assert not any(step.get("missed") for step in run.outcomes), run.outcomes
    check_searches(searches)
    query, *screens = run.screens
    assert "query-submit-button" in query["query"]["buttons"], query
    if calculation == NEGATIVE_WAIT:
        [screen] = screens
        _check_negative_wait(navigations, errors, screen)
        return
    assert not errors, errors
    names = {case.case_id: case.name for case in database.cases}
    expected = MATCHES[::-1] if stage == "published" and fn == "sleep" else MATCHES
    windows = []
    for page, (sent, answer, searched), screen in zip(turns, navigations, screens, strict=True):
        start = page * steps.SMALL_SCREEN_PAGE
        assert sent["cases_per_page"] == steps.SMALL_SCREEN_PAGE, sent
        assert (sent["offset"] if sent["offset"] is not None else 0) == start, sent
        assert answer["currentPage"] == page and answer["pageCount"] == 2, answer
        ids = [row["id"] for row in answer["entities"]]
        assert len(set(ids)) == len(ids) == steps.SMALL_SCREEN_PAGE, ids
        assert set(ids) <= set(MATCHES), ids
        rows = screen["list"]["rows"]
        assert [row["id"] for row in rows] == [f"row-{identity}" for identity in ids]
        assert [[cell["text"] for cell in row["cells"]] for row in rows] == [[names[key]] for key in ids], screen
        if page == 1:
            assert not searched, "The page turn must reuse the same Search response"
        if fn in (None, "sleep"):
            assert ids == expected[start:start + steps.SMALL_SCREEN_PAGE], ids
        windows.append(tuple(ids))
    if fn in ("random", "uuid"):
        # A fixed pair of overlapping pages must not count as a fresh draw.
        for page in (0, 1):
            assert len(set(windows[page::2])) > 1, windows
        # Offset zero can start another Search. Compare only consecutive
        # pages from the same response. Four fresh pairs all landing on
        # complementary sets has probability 1 / choose(10, 5)^4.
        assert any(set(first) & set(second) for first, second in zip(windows[::2], windows[1::2], strict=True)), windows
