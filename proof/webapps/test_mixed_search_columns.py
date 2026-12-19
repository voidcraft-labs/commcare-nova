"""Web Apps reads the submitted Village on one result and a number on the other."""

import pytest

from proof.matrix import inline_search_order as inline
from proof.matrix import mixed_search_columns as mixed
from proof.matrix.search_order_calculations import returned_cases
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session


@pytest.mark.reader("webapps")
@pytest.mark.parametrize("automatic,hidden", [(True, False), (False, False), (True, True)],
                         ids=["automatic", "list-first", "hidden-automatic"])
def test_web_apps_counts_the_same_root_before_and_after_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, automatic, hidden,
):
    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        mixed.roster_control(project, editor_driver, automatic=automatic, hidden=hidden)
        searched = automatic and not hidden
        with project.released(formplayer_runner, database=mixed.database(document), label="roster") as release:
            release.hq.capture_search_fixtures = True
            route = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                     *steps.arrive(any_screen=True), steps.SCREEN]
            if searched:
                route += [*steps.type_prompt(0, "north"), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN]
            run = Session(release, editor_driver).run(route, name="roster")
            evidence("roster", {"screens": run.screens, "dialogs": run.dialogs, "errors": run.page_errors})
            assert not run.page_errors and not run.dialogs, run.screens
            assert not any(step.get("missed") for step in run.outcomes), run.outcomes
            assert bool(release.hq.searches) == searched
            rows = run.screens[-1]["list"]["rows"]
            ids = mixed.MATCHES["north"] + (() if searched else mixed.MATCHES["south"])
            assert [(row["id"], row["cells"][1]["text"]) for row in rows] == [
                (f"row-{key}", mixed.ROSTER_VALUE) for key in ids
            ]


@pytest.mark.reader("webapps")
def test_web_apps_cannot_read_the_answer_when_automatic_search_is_hidden(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        mixed.hide_search(project, mixed.save_status(project, editor_driver))
        with project.released(formplayer_runner, database=mixed.database(document), label="hidden") as release:
            mixed.check_suite(release.archive())
            release.hq.capture_search_fixtures = True
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                steps.SCREEN,
            ], name="hidden")
            evidence("hidden", {"screens": run.screens, "dialogs": run.dialogs, "errors": run.page_errors})
            assert not run.page_errors and not run.dialogs, run.screens
            assert not release.hq.searches
            [screen] = run.screens
            assert not screen.get("list") and not screen.get("query"), screen
            assert any("instance(search-input:results)" in alert and "has not been loaded" in alert
                       for alert in screen.get("alerts", [])), screen


@pytest.mark.reader("webapps")
def test_web_apps_skips_an_unreachable_answer_in_a_sorted_local_list(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    document = webapps_documents["hq-search"]
    database = mixed.database(document)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        for stage, header in mixed.stages(project, editor_driver, evidence, formula=mixed.UNREACHED):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                mixed.check_suite(release.archive(), ordered=True, formula=mixed.UNREACHED)
                release.hq.capture_search_fixtures = True
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ], name=f"skipped-{stage}")
                evidence(f"skipped-{stage}", {"screens": run.screens, "dialogs": run.dialogs, "errors": run.page_errors})
                assert not run.page_errors and not run.dialogs, run.screens
                assert not release.hq.searches
                [screen] = run.screens
                listing = screen["list"]
                assert [column["text"] for column in listing["headers"]] == ["Name", header]
                assert [[cell["text"] for cell in row["cells"]] for row in listing["rows"]] == [
                    [name, name] for name in ("Ada", "Bea", "Cora", "Dan")
                ]


@pytest.mark.reader("webapps")
def test_web_apps_displays_the_chosen_answer_or_number_on_the_same_results_list(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    document = webapps_documents["hq-search"]
    database = mixed.database(document)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        for stage, header in mixed.stages(project, editor_driver, evidence):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                mixed.check_suite(release.archive(), ordered=True)
                release.hq.capture_search_fixtures = True
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                    *steps.type_prompt(0, "north"), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                ], name=f"mixed-{stage}")
                searches = returned_cases(release.hq.searches)
                evidence(f"results-{stage}", {
                    "searches": searches, "screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs,
                })
                assert not run.page_errors and not run.dialogs, run.screens
                assert not any(step.get("missed") for step in run.outcomes), run.outcomes
                [request] = searches
                mixed.check_hits(request, "north")
                query, results = run.screens
                assert "query-submit-button" in query["query"]["buttons"], query
                listing = results["list"]
                assert [column["text"] for column in listing["headers"]] == ["Name", header]
                # "2" precedes "north". The saved case name would put Ada first.
                assert [(row["id"], [cell["text"] for cell in row["cells"]]) for row in listing["rows"]] == [
                    ("row-north-bea", ["Bea", "2"]),
                    ("row-north-ada", ["Ada", "north"]),
                ]


@pytest.mark.reader("webapps")
def test_web_apps_sorted_inline_answer_reverses_the_returned_order(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    document = webapps_documents["hq-search"]
    database = inline.database(document)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        for stage, header in inline.stages(project, editor_driver, evidence):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                inline.check_suite(release.archive(), stage)
                release.hq.capture_search_fixtures = True
                # HQ always sends Ada first. As text, 10 comes before 2 and 30 comes after it.
                # When both display 2, the second rule compares the names in descending order.
                for village, expected in (
                    ("10", [("row-bea-10", ["Bea", "10", "Bea"]), ("row-ada-10", ["Ada", "2", "Ada"])]),
                    ("30", [("row-ada-30", ["Ada", "2", "Ada"]), ("row-bea-30", ["Bea", "30", "Bea"])]),
                    ("2", [("row-bea-2", ["Bea", "2", "Bea"]), ("row-ada-2", ["Ada", "2", "Ada"])]),
                ):
                    label = f"inline-{stage}-{village}"
                    start = len(release.hq.searches)
                    run = Session(release, editor_driver).run([
                        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                        *steps.arrive(any_screen=True), steps.SCREEN,
                        *steps.type_prompt(0, village), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                    ], name=label)
                    searches = returned_cases(release.hq.searches[start:])
                    evidence(label, {
                        "searches": searches, "screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs,
                    })
                    assert not run.page_errors and not run.dialogs, run.screens
                    assert not any(step.get("missed") for step in run.outcomes), run.outcomes
                    [request] = searches
                    inline.check_hits(request, village)
                    query, results = run.screens
                    assert "query-submit-button" in query["query"]["buttons"], query
                    listing = results["list"]
                    assert [column["text"] for column in listing["headers"]] == [
                        "Name", header, inline.SAVED, inline.VILLAGE, inline.BACKUP,
                    ]
                    assert [(row["id"], [cell["text"] for cell in row["cells"]]) for row in listing["rows"]] == [
                        (row, [*values, village, values[1]]) for row, values in expected
                    ]
