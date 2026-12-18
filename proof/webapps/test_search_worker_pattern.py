"""Web Apps must show the selected village in the same order as the saved Search."""

import pytest

from proof.formplayer.hq import serve
from proof.matrix.search_phone import MESSAGE, MIXED, PHONE_MENUS, SEARCHES, check_phone, exercise_phone_search, phone_response
from proof.matrix.search_worker_pattern import MATCHES, check_search, exercise_search
from proof.webapps import steps
from proof.webapps.session import Session

pytestmark = pytest.mark.reader("webapps")


def test_web_search_follows_the_workers_name_pattern(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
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

    exercise_search(webapps_documents["hq-search"], editor_driver, worker)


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
