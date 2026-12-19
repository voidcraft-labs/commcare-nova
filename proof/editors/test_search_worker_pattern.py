"""The Case List editor keeps the worker's Search choice separate from the restored list."""

import pytest

from proof.editors import compare
from proof.editors.conftest import corpus_document, write_evidence
from proof.matrix.search_phone import MESSAGE, MIXED, PHONE_MENUS, SEARCHES, check_phone, exercise_phone_search, phone_response
from proof.matrix.search_worker_pattern import LOCAL, MATCHES, check_search, exercise_search
from proof.observe import casedata
from proof.observe.build import arrange
from proof.observe.sessions import HqSearches, admitted


def _core_searches(project, database, label, core_runner, tmp_path, answers, *, menu_index=1, fixtures=()):
    unit = project.unit
    built = compare.build(unit, project.app_id, unit.record)
    assert not built.errors, built.errors
    restore = casedata.restore(database, unit.domain, fixtures)
    hq_search = HqSearches(unit, database, label, unit.operation, project.app_id)
    requests = []

    def search(url, params):
        status, body = hq_search(url, params)
        requests.append((params, status, body))
        return status, body

    with admitted(core_runner, arrange(built.files, tmp_path / label)) as app, hq_search.stack:
        assert app["admitted"], app["problems"]
        trace = core_runner.session(
            app["app"], restore=restore, script=[[{"command": f"m{menu_index}"}, {"search": value}] for value in answers],
            searches=search,
        )
    assert len(requests) == len(answers), trace
    return zip(trace["runs"], requests, strict=True)


@pytest.mark.parametrize("empty_pattern", [False, True], ids=["anchored", "empty"])
def test_worker_pattern_survives_search_editor_save_and_republish(hq, core_runner, editor_driver, tmp_path, empty_pattern):
    """Core must choose a single server clause before HQ reads the request."""
    def worker(project, stage, database, village):
        label = f"{stage}-{database.username}"
        [(run, (params, status, body))] = _core_searches(project, database, label, core_runner, tmp_path, [{}])
        assert status == 200, (params, status, body[:300])
        response = check_search(params, body, village)
        # SessionOp records the local list before Core launches Search on this menu.
        lists = [
            [row["caseId"] for row in step["rows"]]
            for step in run["trace"] if step["screen"] == "case-list"
        ]
        write_evidence(f"worker-pattern-{label}", {"request": response, "lists": lists, "trace": run})
        assert lists == [LOCAL, MATCHES[village]], run

    exercise_search(corpus_document("hq-search"), editor_driver, worker, empty_pattern=empty_pattern)


def test_search_prompt_functions_survive_hq_save_and_republish(hq, core_runner, editor_driver, tmp_path):
    from proof.matrix.search_prompt_functions import MISSING, WRONG, exercise_prompt_functions

    def worker(project, stage, database, expected):
        answers = [{}, {"village": "north"}, {"village": "south"}]
        runs = _core_searches(
            project, database, stage, core_runner, tmp_path, answers,
            fixtures=casedata.served_fixtures(project.unit, database.user_id),
        )
        for answer, (run, request) in zip(answers, runs, strict=True):
            value = answer.get("village")
            response = phone_response(*request)
            write_evidence(f"prompt-functions-{stage}-{value}", {"request": response, "trace": run})
            [search] = [step for step in run["trace"] if step["screen"] == "search"]
            assert search["promptErrors"] == ({} if value == expected else {"village": WRONG if value else MISSING}), run
            assert response["status"] == 200
            assert sorted(response["ids"]) == ([value] if value else ["north", "south"])

    exercise_prompt_functions(corpus_document("hq-search"), editor_driver, worker)


@pytest.mark.parametrize("slot", ["required", "validation", "filter"])
def test_search_stops_on_missing_inline_answers(hq, core_runner, editor_driver, tmp_path, slot):
    from proof.matrix.search_prompt_functions import assert_missing_instance, exercise_stale_answer

    def worker(project, database):
        unit = project.unit
        built = compare.build(unit, project.app_id, unit.record)
        assert not built.errors, built.errors

        def unexpected(url, params):
            pytest.fail(f"Reached HQ with {params}")

        with admitted(core_runner, arrange(built.files, tmp_path / slot)) as app:
            assert app["admitted"], app["problems"]
            trace = core_runner.session(
                app["app"], restore=casedata.restore(database, unit.domain), searches=unexpected,
                script=[[{"command": "m1"}, {"search": {"village": "north"}}]],
            )
        write_evidence(f"stale-{slot}", trace)
        [run] = trace["runs"]
        assert run["end"] == "error", run
        failure = run["trace"][-1]["error"]
        assert failure["class"] == "org.javarosa.xpath.XPathMissingInstanceException", failure
        assert_missing_instance(failure["message"])

    exercise_stale_answer(corpus_document("hq-search"), editor_driver, slot, worker)


@pytest.mark.parametrize("menu_index", PHONE_MENUS, ids=["own-forms", "listed-forms"])
def test_saved_phone_search_separates_validation_from_the_query_for_mixed_quotes(
    hq, core_runner, editor_driver, tmp_path, menu_index,
):
    """Core records validation errors but SessionOp still puts each raw request to HQ."""
    def worker(project, stage, database, label):
        answers = [{key: value} for key, value in SEARCHES]
        runs = _core_searches(project, database, stage, core_runner, tmp_path, answers, menu_index=menu_index)
        for (key, value), (run, request) in zip(SEARCHES, runs, strict=True):
            response = phone_response(*request)
            suffix = "mixed" if value == MIXED else "plain"
            write_evidence(f"phone-m{menu_index}-{stage}-{key}-{suffix}", {"request": response, "trace": run})
            check_phone(stage, key, value, response)
            [search] = [step for step in run["trace"] if step["screen"] == "search"]
            assert {p["text"] for p in search["prompts"]} == {label, "Phone"}, search
            guarded = stage != "source" and key == "lookup" and value == MIXED
            assert search["promptErrors"] == ({"lookup": MESSAGE} if guarded else {}), search

    exercise_phone_search(corpus_document("hq-search"), editor_driver, worker, menu_index=menu_index)
