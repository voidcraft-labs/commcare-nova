"""Read the rendered Web Apps list cells and case IDs before and after both publishes."""

import pytest

from proof.matrix import mixed_case_columns as mixed
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session


def _rows(listing):
    return [(row["id"].removeprefix("row-"), [cell["text"] for cell in row["cells"]]) for row in listing["rows"]]


@pytest.mark.reader("webapps")
def test_web_apps_displays_mixed_values_and_filters_by_the_selected_type(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    document = formplayer_documents["hq-case-lists"]
    with webapps_hq.authored_project(document, "A", configure=mixed.web_apps) as project:
        database = mixed.patients(document)
        for stage in mixed.stages(project, editor_driver, evidence):
            with project.released(formplayer_runner, database=database, label=f"mixed-{stage}") as release:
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
                mixed.check(stage, [header["text"] for header in lists[0]["headers"]], *map(_rows, lists))
