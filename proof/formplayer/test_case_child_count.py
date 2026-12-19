"""Web Apps reads the counted case children from the worker's restore."""

import pytest

from proof.formplayer.test_mixed_case_columns import _rows
from proof.matrix import case_child_count as counts
from proof.matrix.mixed_case_columns import web_apps
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session


@pytest.mark.reader("webapps")
def test_web_apps_counts_and_filters_case_children(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    document = formplayer_documents["hq-case-lists"]
    with webapps_hq.authored_project(document, "A", configure=web_apps) as project:
        database = counts.patients(document)
        for stage in counts.stages(project, editor_driver, evidence):
            with project.released(formplayer_runner, database=database, label=f"count-{stage}") as release:
                lists = []
                for title in ("Patients", "Follow-ups", "Visits due"):
                    path = [*steps.open_app(release.doc["name"]), *steps.choose(title)]
                    if title == "Patients":
                        path.extend(steps.choose("Followup Form"))
                    run = Session(release, editor_driver).run([*path, *steps.arrive(any_screen=True), steps.SCREEN])
                    assert not run.page_errors and not run.dialogs, run
                    [screen] = run.screens
                    lists.append(screen["list"])
                evidence(stage, lists)
                counts.check(stage, [header["text"] for header in lists[0]["headers"]], *map(_rows, lists))
