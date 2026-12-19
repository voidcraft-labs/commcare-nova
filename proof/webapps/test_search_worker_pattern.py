"""Web Apps must show the selected village in the same order as the saved Search."""

import pytest

from proof.formplayer.hq import serve
from proof.matrix.search_phone import MESSAGE, MIXED, PHONE_MENUS, SEARCHES, check_phone, exercise_phone_search, phone_response
from proof.matrix.search_worker_pattern import (
    COUNT_ANSWERS, COUNT_MESSAGE, MATCHES, check_child_count, check_search, exercise_child_count, exercise_search,
)
from proof.webapps import steps
from proof.webapps.session import Session

pytestmark = pytest.mark.reader("webapps")


@pytest.mark.parametrize("empty_pattern", [False, True], ids=["anchored", "empty"])
def test_web_search_follows_the_workers_name_pattern(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, empty_pattern,
):
    def worker(project, stage, database, village):
        label = f"{stage}-{database.username}"
        with serve(
            project.unit, None, project.app_id, runner=formplayer_runner, database=database, label=label,
        ) as release:
            release.hq.capture_search_fixtures = True
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Active clients"),
                *steps.arrive(any_screen=True), steps.SCREEN,
            ])
            assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
            [request] = release.hq.searches
            response = check_search(dict(request.params), request.fixture, village)
            [screen] = run.screens
            evidence(label, {"request": response, "screen": screen})
            assert [row["id"] for row in screen["list"]["rows"]] == [f"row-{key}" for key in MATCHES[village]]

    exercise_search(webapps_documents["hq-search"], editor_driver, worker, empty_pattern=empty_pattern)


def test_web_search_enforces_a_table_requirement_and_a_join(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from proof.matrix.search_prompt_functions import MISSING, WRONG, built_assertions, exercise_prompt_functions

    def worker(project, stage, database, expected):
        with serve(project.unit, None, project.app_id, runner=formplayer_runner, database=database, label=stage) as release:
            evidence(f"{stage}-suite", built_assertions(release.archive(), expected, stage))
            for value in ("", "north", "south"):
                first = len(release.hq.searches)
                label = f"{stage}-{value or 'blank'}"
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Active clients"), *steps.arrive(any_screen=True),
                    *(steps.type_prompt(0, value) if value else []), *steps.run_search(),
                    *(steps.arrive(any_screen=True) if value == expected else []), steps.SCREEN,
                ], name=label)
                requests = release.hq.searches[first:]
                evidence(label, {"screens": run.screens, "requests": [item.params for item in requests]})
                assert not run.dialogs and not run.page_errors, run.screens
                [screen] = run.screens
                if value == expected:
                    [request] = requests
                    assert request.values("village") == (value,)
                    assert [row["id"] for row in screen["list"]["rows"]] == [f"row-{value}"]
                else:
                    assert not requests
                    assert screen["query"]["prompts"][0]["error"] == (WRONG if value else MISSING)

    exercise_prompt_functions(webapps_documents["hq-search"], editor_driver, worker)


@pytest.mark.parametrize("slot", ["required", "validation", "filter"])
def test_web_search_stops_on_missing_inline_answers(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, slot,
):
    from proof.formplayer import apps
    from proof.formplayer.test_search import _query_data
    from proof.formplayer.walk import screen_kind
    from proof.formplayer.webapps import FormplayerRefused
    from proof.matrix.search_prompt_functions import assert_missing_instance, exercise_stale_answer

    def worker(project, database):
        label = f"stale-{slot}"
        with serve(project.unit, None, project.app_id, runner=formplayer_runner, database=database, label=label) as release:
            with release.run(label):
                web = apps.web(formplayer_runner, release)
                home = web.navigate()
                [index] = [str(i) for i, row in enumerate(home["commands"]) if row["displayText"] == "Active clients"]
                try:
                    screen = web.navigate([*map(str, home.get("selections", ())), index])
                    if screen_kind(screen) == "query":
                        data = _query_data(screen["queryKey"], {"village": "north"})
                        screen = web.navigate(screen["selections"], query_data=data)
                except FormplayerRefused as refused:
                    screen = {"refused": refused.exchange.response.status,
                              "exception": refused.exchange.response.body.decode("utf-8", "replace")}
                evidence(label, {"screen": screen, "requests": [row.params for row in release.hq.searches]})
                assert not release.hq.searches and not screen.get("entities"), screen
                assert_missing_instance(screen["exception"])

    exercise_stale_answer(webapps_documents["hq-search"], editor_driver, slot, worker)


def test_web_child_count_shows_hq_refusal_for_a_date_that_passed_the_prompt_check(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    def worker(project, database):
        with serve(project.unit, None, project.app_id, runner=formplayer_runner, database=database) as release:
            release.hq.capture_search_fixtures = True
            for value in COUNT_ANSWERS:
                name = f"child-count-{value}"
                first = len(release.hq.searches)
                start = len(release.hq.exchanges)
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Active clients"),
                    *steps.arrive(any_screen=True), *steps.type_prompt(0, value), steps.SCREEN,
                    *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                ], name=name)
                statuses = [item.status for item in release.hq.exchanges[start:]
                            if item.method == "POST" and "/phone/search/" in item.path]
                responses = [phone_response(dict(item.params), status, item.fixture)
                             for item, status in zip(release.hq.searches[first:], statuses, strict=True)]
                evidence(name, {"requests": responses, "screens": run.screens,
                                "errors": run.page_errors, "dialogs": run.dialogs})
                assert not run.page_errors and not run.dialogs, run.screens
                before, after = run.screens
                [prompt] = before["query"]["prompts"]
                if value == "-1":
                    assert not responses and prompt["error"] == after["query"]["prompts"][0]["error"] == COUNT_MESSAGE
                    continue
                assert not prompt["error"], before
                [response] = responses
                check_child_count(value, response)
                if value == "2":
                    assert [row["id"] for row in after["list"]["rows"]] == ["row-two"], after
                else:
                    # The prompt sits beside an initial list with a placeholder row.
                    # A failed query must leave it there, without offering registration.
                    assert response["refusal"] in after["alerts"], after
                    assert after["list"] == before["list"] and not after["list"]["actions"], after
                    assert after["list"]["empty"]["visible"] and after["list"]["pages"] == 0, after

    exercise_child_count(webapps_documents["hq-search"], editor_driver, worker)


@pytest.mark.parametrize("menu_index", PHONE_MENUS, ids=["own-forms", "listed-forms"])
def test_web_search_stops_only_the_alias_before_sending_mixed_quotes(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, menu_index,
):
    def worker(project, stage, database, label):
        with serve(
            project.unit, None, project.app_id, runner=formplayer_runner, database=database, label=stage,
        ) as release:
            release.hq.capture_search_fixtures = True
            for key, value in SEARCHES:
                guarded = stage != "source" and key == "lookup" and value == MIXED
                suffix = "mixed" if value == MIXED else "plain"
                name = f"{stage}-{key}-{suffix}"
                first = len(release.hq.searches)
                start = len(release.hq.exchanges)
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose(PHONE_MENUS[menu_index]),
                    *steps.arrive(any_screen=True), *steps.type_prompt(0 if key == "lookup" else 1, value),
                    steps.SCREEN, *steps.run_search(),
                    *([] if guarded else steps.arrive(any_screen=True)), steps.SCREEN,
                ], name=name)
                requests = release.hq.searches[first:]
                statuses = [item.status for item in release.hq.exchanges[start:]
                            if item.method == "POST" and "/phone/search/" in item.path]
                responses = [phone_response(dict(item.params), status, item.fixture)
                             for item, status in zip(requests, statuses, strict=True)]
                evidence(name, {"screens": run.screens, "requests": responses,
                                "errors": run.page_errors, "dialogs": run.dialogs})
                before, after = run.screens
                lookup, phone = before["query"]["prompts"]
                assert lookup["label"] == label and phone["label"] == "Phone"
                assert not phone["error"], before
                if guarded:
                    assert not responses and not run.page_errors and not run.dialogs, run.screens
                    assert lookup["error"] == after["query"]["prompts"][0]["error"] == MESSAGE
                    continue
                assert not lookup["error"], before
                [response] = responses
                check_phone(stage, key, value, response)
                if response["status"] == 200:
                    assert not run.page_errors and not run.dialogs, run.screens
                    assert [row["id"] for row in after["list"]["rows"]] == [f"row-{response['ids'][0]}"], after

    exercise_phone_search(webapps_documents["hq-search"], editor_driver, worker, menu_index=menu_index)
