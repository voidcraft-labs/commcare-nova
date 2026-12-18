"""Web Apps opens the ordinary case list when the app carries an Android lookup."""

from io import BytesIO
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.editors.test_case_list_lookup_page import (
    WORKER_LOOKUP, publish_worker_lookup, worker_lookup_entry, worker_lookup_list,
)
from proof.formplayer import hq as formplayer
from proof.hq.check import hq_check
from proof.observe import casedata
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session


@pytest.mark.parametrize("tile", [False, True], ids=["plain", "custom-tile"])
def test_web_apps_opens_a_list_whose_lookup_alone_reads_the_worker(
    hq, formplayer_runner, editor_driver, evidence, tile,
):
    """The original and both publishes show the same cases without offering a companion action.

    Web Apps keeps the single placed cell of the Web Apps only tile and hides the plain list's added field.
    """
    moment = "2025-12-01T08:00:00.000000Z"
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (), tuple(
            casedata.CaseRecord(f"lookup-{name.lower()}", "visit", name, casedata.USER_ID, moment, moment, None, ())
            for name in ("Cedar", "Juniper")
        ),
    )
    label = "worker-lookup-web-tile" if tile else "worker-lookup-web-list"
    with hq_check(WORKER_LOOKUP) as (state, _):
        app_id, menu_id = worker_lookup_list(state, editor_driver, tile=tile, column_reads_worker=False)

        def observe(stage, generated):
            with formplayer.serve(
                state, None, app_id, runner=formplayer_runner, database=database, label=f"{label}-{stage}",
            ) as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                    detail, commands, declarations = worker_lookup_entry(suite, generated=generated)
                assert declarations == (["jr://instance/session"] if generated else [])
                run = Session(release, editor_driver).run([
                    *steps.open_app(release.doc["name"]), *steps.choose("Visits"),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ])
                evidence(stage, {
                    "commands": commands, "detail": etree.tostring(detail, encoding="unicode"), "screens": run.screens,
                })
                assert not run.page_errors and not run.dialogs, run.screens
                [screen] = run.screens
                listing = screen["list"]
                assert listing["tiles"] is tile and "Find a visit" not in listing["actions"], listing
                assert [(row["id"], [cell["text"] for cell in row["cells"] if not cell.get("hidden")])
                        for row in listing["rows"]] == [
                    ("row-lookup-cedar", ["Cedar"]), ("row-lookup-juniper", ["Juniper"]),
                ], listing

        observe("source", False)
        publish_worker_lookup(
            state, editor_driver, app_id, menu_id, tile=tile, supplied=False, label=label, observe=observe,
        )


def test_web_apps_keeps_ordinary_cases_and_omits_the_android_lookup(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["targeted-case-list-device-lookup"]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            short = release.doc["modules"][0]["case_details"]["short"]
            assert short["lookup_enabled"] and short["lookup_name"] == "Find a visit"
            assert short["lookup_autolaunch"]
            run = Session(release, editor_driver).run([
                *steps.open_app("Case list lookup"),
                *steps.choose("Visits"),
                steps.SCREEN,
                *steps.select_case("lookup-cedar"),
                *steps.choose("Visit"),
                steps.SCREEN,
            ])
    assert not run.page_errors, run.page_errors
    case_list, form = run.screens
    evidence("android-lookup-ignored", run.screens)
    assert "Find a visit" not in case_list["list"]["actions"]
    assert {row["id"] for row in case_list["list"]["rows"]} == {"row-lookup-cedar", "row-lookup-juniper"}
    assert form["form"]["questions"], form
