"""The Case List editor keeps the worker's Search choice separate from the restored list."""

from proof.editors import compare
from proof.editors.conftest import corpus_document, write_evidence
from proof.matrix.search_worker_pattern import LOCAL, MATCHES, check_search, exercise_search
from proof.observe import casedata
from proof.observe.build import arrange
from proof.observe.sessions import HqSearches, admitted


def test_worker_pattern_survives_search_editor_save_and_republish(hq, core_runner, editor_driver, tmp_path):
    """Core must choose a single server clause before HQ reads the request."""
    def worker(project, stage, database, village):
        unit = project.unit
        label = f"{stage}-{database.username}"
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
                app["app"], restore=restore, script=[[{"command": "m1"}, {"search": {}}]], searches=search,
            )
        [run] = trace["runs"]
        assert len(requests) == 1, run
        [(params, status, body)] = requests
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
