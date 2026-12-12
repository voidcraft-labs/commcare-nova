"""The order the worker sees after Search is independent of the order HQ uses to limit hits.

HQ's Case List editor keeps the calculation on the short detail. Formplayer
builds fresh entities before paging even when it can reuse the Search response.
Sending the calculation to HQ, ordering before the cutoff, drawing just once
for the list, or keeping the first draw across requests each changes a control.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.editors import pages
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.matrix.registry import case_lists, search
from proof.observe import casedata
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import SMALL_SCREEN, Session


pytestmark = pytest.mark.reader("webapps")


REQUEST_ORDER = "-client_code:exact"
LIMIT = 10
MATCHES = [f"result-{index:02}" for index in range(1, LIMIT + 1)]
ORDERS = [
    pytest.param("@case_id", None, id="stable"),
    pytest.param("sleep(0, @case_id)", "sleep", id="returned-value"),
    pytest.param("random()", "random", id="random"),
    pytest.param("uuid(12)", "uuid", id="uuid"),
]


def search_order_project(config):
    return replace(
        config,
        privileges=config.privileges | {"CLOUDCARE"},
        flags=config.flags | {"SORT_CALCULATION_IN_CASE_LIST", "CASE_SEARCH_ADVANCED"},
    )


def search_order_cases(document):
    """One matching case below the cap and a nonmatch with the highest code.

    The order of the displayed names differs from both ID and request order.
    """
    database = casedata.document_case_database(document)
    template = next(case for case in database.cases if case.case_type == "client")
    cases = []
    for index in range(LIMIT + 2):
        name = f"Clinic Visit {(index + 4) % (LIMIT + 2):02}"
        cases.append(replace(
            template, case_id=f"result-{index:02}", name=name, indices=(), external_id=None,
            properties=(("client_name", name), ("client_code", f"code{index:02}"),
                        ("village", "north" if index <= LIMIT else "south")),
        ))
    return replace(database, cases=tuple(cases))


def save_search_order(project, driver, inline, calculation, *, web):
    """Save through HQ's views, then open both editor sections and save their own posts."""
    author = Authoring(project.unit, {}, project.document.id, driver, operation=project.unit.operation)
    with author.step("search-order:web" if web else "search-order:android"):
        app = operations.held_app(project.unit, project.app_id)
        if not web:
            # The other menus exercise Web Apps features outside this installed journey.
            app.modules = app.modules[:1]
        app.cloudcare_enabled = web
        app.save()
    search.save_search(
        author, project.app_id, 0, fields=[search.field("village", "Village")],
        filters=[("commcare_sort", f"'{REQUEST_ORDER}'")], auto_launch=True, inline_search=inline,
    )
    case_lists.save_list(
        author, project.app_id, 0, columns=[case_lists._column("name", "Name")], filter="",
        sort_elements=[{
            **case_lists._sort("", "plain", "ascending", "first", "Visit order"),
            "sort_calculation": calculation,
        }],
    )
    menu_id = project.module_id(0)
    for section in (pages.CASE_SEARCH, pages.CASE_LIST):
        saved = pages.fresh_section_save(driver, project.unit, section, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
    menu = operations.held_app(project.unit, project.app_id).get_module(0)
    [rule] = menu.case_details.short.sort_elements
    assert rule.field == "" and rule.sort_calculation == calculation, rule.to_json()
    assert menu.search_config.inline_search is inline
    assert [(item.property, item.defaultValue) for item in menu.search_config.default_properties] == [
        ("commcare_sort", f"'{REQUEST_ORDER}'"),
    ]


def _reader_control(project, refused, evidence):
    from proof.matrix.retain import run_bundle
    from proof.matrix.search_address_publication import saved_receiver_source

    with saved_receiver_source(project) as (_, _, source):
        source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
        [reading] = run_bundle([{
            "id": "search-order", "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
    evidence("reader", {"kind": reading["kind"], "findings": reading.get("findings", [])})
    if refused is None:
        assert reading["kind"] == "read", reading
        doc = reading["held"][0]["found"]
        [rule] = doc["modules"][doc["moduleOrder"][0]]["caseListConfig"]["calculatedSorts"]
        # Case IDs already compare as text. The reader removes a redundant
        # override so subsequent edits use the new expression's own type.
        assert rule["direction"] == "asc" and "comparator" not in rule, rule
        assert rule["expression"]["kind"] == "term", rule
        key = rule["expression"]["term"]
        assert key["kind"] == "prop" and key["property"] == "case_id", rule
    else:
        assert reading["kind"] == "account", reading
        [finding] = reading["findings"]
        assert finding["code"] == "menus-and-case-lists/sort-calculation-without-a-typed-value", finding
        assert finding["detail"]["reason"] == f"call:{refused}", finding


@pytest.mark.parametrize("inline", [False, True], ids=["standalone", "inline"])
@pytest.mark.parametrize(("calculation", "refused"), ORDERS)
def test_search_orders_the_returned_cases_again_on_each_page(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, monkeypatch, inline, calculation, refused,
):
    from corehq.apps.case_search import utils as case_search

    # The same small project limit used by the Search order controls in test_search.py.
    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", LIMIT)
    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=search_order_project) as project:
        save_search_order(project, editor_driver, inline, calculation, web=True)
        with project.released(formplayer_runner, database=search_order_cases(document)) as release:
            release.hq.capture_search_fixtures = True
            turns = [0, 1, 0, 1, 0] if refused in ("random", "uuid") else [0, 1]
            journey = [
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                *steps.arrive(any_screen=True), steps.SCREEN,
                *steps.type_prompt(0, "north"), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
            ]
            for page in turns[1:]:
                journey.extend([*steps.turn_to(page), steps.SCREEN])
            run = Session(release, editor_driver).run(journey, viewport=SMALL_SCREEN)
            searches = [
                {"params": request.params,
                 "returned": etree.fromstring(request.fixture).xpath("//*[local-name()='case']/@case_id")}
                for request in release.hq.searches
            ]
            navigations = [
                (exchange.request_json(), answer) for exchange in run.answered("navigate_menu")
                if (answer := exchange.json()).get("type") == "entities"
            ]
            evidence("pages", {
                "calculation": calculation, "searches": searches, "navigations": navigations,
                "screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs,
            })
            assert not run.page_errors and not run.dialogs, run.screens
            assert not any(step.get("missed") for step in run.outcomes), run.outcomes
            assert searches, run.screens
            for search in searches:
                params = dict(search["params"])
                assert params["village"] == ("north",) and params["commcare_sort"] == (REQUEST_ORDER,), params
                assert search["returned"] == MATCHES[::-1], search
            query, *screens = run.screens
            assert "query-submit-button" in query["query"]["buttons"], query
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
                if refused in (None, "sleep"):
                    assert ids == MATCHES[start:start + steps.SMALL_SCREEN_PAGE], ids
                windows.append(tuple(ids))
            if refused in ("random", "uuid"):
                # A fixed order always gives the same first window. Three independent
                # draws sharing all five positions have probability below 1 in 900 million.
                assert len(set(windows[::2])) > 1, windows
        _reader_control(project, refused, evidence)
