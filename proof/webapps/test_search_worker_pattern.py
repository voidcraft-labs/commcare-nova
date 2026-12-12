"""Web Apps must show the selected village in the same order as the saved Search."""

from proof.formplayer.hq import serve
from proof.matrix.search_worker_pattern import MATCHES, check_search, exercise_search
from proof.webapps import steps
from proof.webapps.session import Session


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
