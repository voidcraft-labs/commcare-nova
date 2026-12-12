"""The order the worker sees after Search is independent of the order HQ uses to limit hits.

HQ's Case List editor keeps the calculation on the short detail. Formplayer
builds fresh entities before paging even when it can reuse the Search response.
Sending the calculation to HQ, ordering before the cutoff, drawing just once
for the list, or keeping the first draw across requests each changes a control.
"""

import pytest

from proof.matrix.search_order_calculations import (
    LIMIT, MATCHES, NEGATIVE_WAIT, ORDERS, check_searches, publish_search_order, returned_cases,
    save_search_order, search_order_cases, search_order_project,
)
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import SMALL_SCREEN, Session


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
        with project.released(formplayer_runner, database=database, label="source") as release:
            _pages(release, editor_driver, evidence, calculation, fn, "source")
        publish_search_order(project, editor_driver, inline, calculation, fn, identities, evidence, web=True)
        with project.released(formplayer_runner, database=database, label="published") as release:
            _pages(release, editor_driver, evidence, calculation, fn, "published")


def _pages(release, editor_driver, evidence, calculation, fn, stage):
    release.hq.capture_search_fixtures = True
    turns = [0, 1, 0, 1, 0] if fn in ("random", "uuid") else [0, 1]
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
    replies = [(exchange.request_json(), exchange.json()) for exchange in run.answered("navigate_menu")]
    errors = [answer for _, answer in replies if answer.get("status") == "error"]
    navigations = [
        (sent, answer) for sent, answer in replies if answer.get("type") == "entities"
    ]
    evidence(f"pages-{stage}", {
        "calculation": calculation, "searches": searches, "navigations": navigations,
        "screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs, "failures": errors,
    })
    assert not run.page_errors and not run.dialogs, run.screens
    assert not any(step.get("missed") for step in run.outcomes), run.outcomes
    check_searches(searches)
    query, *screens = run.screens
    assert "query-submit-button" in query["query"]["buttons"], query
    if calculation == NEGATIVE_WAIT:
        # The only sleep() is in Default order. Formplayer has already
        # received matches when Thread.sleep rejects the negative wait.
        assert not navigations, navigations
        [failure] = errors
        assert "timeout value is negative" in failure["exception"], failure
        [screen] = screens
        assert failure["exception"] in screen["alerts"], screen
        return
    assert not errors, errors
    windows = []
    for page, (sent, answer), screen in zip(turns, navigations, screens, strict=True):
        start = page * steps.SMALL_SCREEN_PAGE
        assert sent["cases_per_page"] == steps.SMALL_SCREEN_PAGE, sent
        assert (sent["offset"] if sent["offset"] is not None else 0) == start, sent
        assert answer["currentPage"] == page and answer["pageCount"] == 2, answer
        ids = [row["id"] for row in answer["entities"]]
        assert len(set(ids)) == len(ids) == steps.SMALL_SCREEN_PAGE, ids
        assert set(ids) <= set(MATCHES), ids
        assert [row["id"] for row in screen["list"]["rows"]] == [f"row-{identity}" for identity in ids]
        assert all(len(row["cells"]) == 1 for row in screen["list"]["rows"]), screen
        if fn in (None, "sleep"):
            assert ids == MATCHES[start:start + steps.SMALL_SCREEN_PAGE], ids
        windows.append(tuple(ids))
    if fn in ("random", "uuid"):
        # Reordering within each fixed page would also change positions.
        # Across five draws, the chance of always getting the same partition
        # is 1 / choose(10, 5)^4. The two pages must share at least one ID.
        assert len(set(windows[::2])) > 1, windows
        first, second = (set().union(*windows[start::2]) for start in (0, 1))
        assert first & second, windows
