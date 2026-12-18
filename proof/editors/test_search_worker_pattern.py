"""The Case List editor keeps the worker's Search choice separate from the restored list."""

import pytest

from proof.editors import compare
from proof.editors.conftest import corpus_document, write_evidence
from proof.matrix.search_phone import MESSAGE, MIXED, PHONE_MENUS, SEARCHES, check_phone, exercise_phone_search, phone_response
from proof.matrix.search_worker_pattern import LOCAL, MATCHES, check_search, exercise_search
from proof.observe import casedata
from proof.observe.build import arrange
from proof.observe.sessions import HqSearches, admitted


def _core_searches(project, database, label, core_runner, tmp_path, answers, *, menu_index=1):
    unit = project.unit
    built = compare.build(unit, project.app_id, unit.record)
    assert not built.errors, built.errors
    restore = casedata.restore(database, unit.domain)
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


def test_worker_pattern_survives_search_editor_save_and_republish(hq, core_runner, editor_driver, tmp_path):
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

    exercise_search(corpus_document("hq-search"), editor_driver, worker)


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
