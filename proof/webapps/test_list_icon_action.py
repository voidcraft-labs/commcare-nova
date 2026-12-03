"""An editor-saved icon updates exactly the clicked record and keeps the worker on Results."""
from lxml import etree

from proof.editors import pages, vellum
from proof.hq.operations import held_app
from proof.observe import casedata
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session

DOCUMENT = "targeted-case-list-icon-action"


def test_click_after_form_and_case_list_saves_submits_only_the_second_record(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from corehq.apps.app_manager.views.modules import _form_endpoint_options

    document = webapps_documents[DOCUMENT]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document) as project:
        held = held_app(project.unit, project.app_id)
        form = held.get_module(0).get_form(0)
        saved = vellum.open_and_save(editor_driver, project.unit, project.app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.save_button == "saved", (saved.load_error, saved.save_refusal)
        reopened = held_app(project.unit, project.app_id)
        module = reopened.get_module(0)
        offered = _form_endpoint_options(reopened, module, "en")
        assert [target["id"] for target in offered] == ["mark-visit"]
        with project.released(
            formplayer_runner, saves=((pages.CASE_LIST, project.module_id(0)),),
            driver=editor_driver, label="saved-list-action", database=database
        ) as release:
            column = release.doc["modules"][0]["case_details"]["short"]["columns"][1]
            assert (column["format"], column["endpoint_action_id"]) == ("clickable-icon", "mark-visit")
            session = Session(release, editor_driver)
            display = session.run([
                *steps.open_app("Visit actions"), *steps.choose("Visits"), steps.SCREEN,
            ], name="display-only")
            assert display.screens[-1]["list"], display.screens[-1]
            assert not display.answered("get_endpoint")
            assert not session.hq.submissions
            run = session.run([
                *steps.open_app("Visit actions"), *steps.choose("Visits"),
                *steps.click("#row-second-visit button.clickable-icon img", visible=True),
                steps.SCREEN,
            ])
            requests = run.answered("get_endpoint")
            updated = []
            for submission in session.hq.submissions:
                if submission.instance:
                    root = etree.fromstring(submission.instance)
                    for block in root.xpath("//*[local-name()='case'][@case_id]"):
                        updated.append((block.get("case_id"), block.xpath("string(./*[local-name()='update']/*[local-name()='visit_state'])")))
            evidence("saved-list-icon", {"offered":offered, "updated":updated, "after":run.screens[-1]})
            assert not run.page_errors, run.page_errors
            assert len(requests) == 1 and run.answered("get_details"), run.formplayer
            assert updated == [("second-visit", "visited")]
            assert run.screens[-1]["list"], run.screens[-1]


def test_grouped_tile_body_checks_the_header_action_at_its_physical_position(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from dataclasses import replace

    from proof.matrix.authoring import Authoring
    from proof.matrix.ops import set_json

    document = webapps_documents[DOCUMENT]
    original = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    first = next(case for case in original.cases if case.case_id == "first-visit")
    group = replace(first, case_id="group-visit", name="Group visit", indices=())
    database = replace(original, cases=(
        group,
        *(replace(case, indices=(*case.indices, ("parent", case.case_type, group.case_id, "child")))
          for case in original.cases),
    ))
    observed = {}
    with webapps_hq.project(document, "maximum") as project:
        unit = project.unit
        columns = tuple(column.to_json() for column in held_app(unit, project.app_id).modules[0].case_details.short.columns)
        plain = columns[0]
        icon, = [column for column in columns if column["format"] == "clickable-icon"]
        path = "/modules/0/case_details/short"
        for header_is_action in (False, True):
            with unit.fork():
                authoring = Authoring(unit, {}, f"grouped-tile-action-{header_is_action}", operation=unit.operation)
                header = {**(icon if header_is_action else plain), "grid_x": 0, "grid_y": 0, "width": 12}
                body = {**icon, "grid_x": 0, "grid_y": 1, "width": 12}
                set_json(authoring, project.app_id, f"{path}/columns", [header, body])
                set_json(authoring, project.app_id, f"{path}/case_tile_template", "custom")
                set_json(authoring, project.app_id, f"{path}/case_tile_group", {
                    "doc_type": "CaseTileGroupConfig", "index_identifier": "parent", "header_rows": 1,
                })
                with project.released(
                    formplayer_runner, saves=((pages.CASE_LIST, project.module_id(0)),),
                    driver=editor_driver, label=f"grouped-action-{header_is_action}", database=database,
                ) as release:
                    saved = release.doc["modules"][0]["case_details"]["short"]
                    assert saved["case_tile_group"]["header_rows"] == 1
                    assert saved["columns"][1]["format"] == "clickable-icon"
                    session = Session(release, editor_driver)
                    run = session.run([
                        *steps.open_app("Visit actions"), *steps.choose("Visits"), steps.SCREEN,
                        *steps.click("#row-first-visit .group-row:nth-child(2) button.clickable-icon img", visible=True, within=5000),
                        *steps.arrive(any_screen=True), steps.SCREEN,
                    ], deadline=40)
                    updates = []
                    for submission in session.hq.submissions:
                        if submission.instance:
                            instance = etree.fromstring(submission.instance)
                            for block in instance.xpath("//*[local-name()='case'][@case_id]"):
                                updates.append((
                                    block.get("case_id"),
                                    block.xpath("string(./*[local-name()='update']/*[local-name()='visit_state'])"),
                                ))
                    requests = run.answered("get_endpoint")
                    observed[str(header_is_action)] = {
                        "errors": run.page_errors, "cards": run.screens[0]["list"]["rows"],
                        "requests": [request.request_json() for request in requests],
                        "responses": [request.json() for request in requests], "updates": updates,
                    }
    evidence("grouped-body-icon", observed)
    ordinary, actionable = observed["False"], observed["True"]
    for result in (ordinary, actionable):
        assert any(card["id"] == "row-first-visit" for card in result["cards"]), result
    assert ordinary["requests"] == [] and ordinary["updates"] == [], ordinary
    assert any("urlTemplate" in str(error) for error in ordinary["errors"]), ordinary
    assert actionable["errors"] == [], actionable
    [request] = actionable["requests"]
    assert request["endpoint_id"] == "mark-visit", actionable
    assert list(request["endpoint_args"].values()) == [group.case_id], actionable
    assert actionable["updates"] == [(group.case_id, "visited")], actionable
