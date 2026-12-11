"""An editor-saved icon updates exactly the clicked record and keeps the worker on Results."""
from lxml import etree
import pytest

from proof.editors import pages, vellum
from proof.hq.operations import held_app
from proof.observe import casedata
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session

DOCUMENT = "targeted-case-list-icon-action"


@pytest.mark.parametrize("scenario", ["case-list", "inline-search", "other-menu-excludes-case"])
def test_click_after_form_and_case_list_saves_submits_only_the_second_record(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence, scenario,
):
    import json
    from dataclasses import replace

    from corehq.apps.app_manager.views.modules import _form_endpoint_options

    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    document = webapps_documents[DOCUMENT]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    inline_search = scenario != "case-list"
    excluded = scenario == "other-menu-excludes-case"
    if excluded:
        database = replace(database, cases=tuple(
            replace(case, properties=(*case.properties, ("region", "south" if case.case_id == "second-visit" else "north")))
            for case in database.cases
        ))

    def configure(config):
        return replace(config, flags=config.flags | {"CASE_SEARCH_ADVANCED", "SYNC_SEARCH_CASE_CLAIM"},
                       case_search_enabled=True)

    with webapps_hq.project(document, configure=configure if inline_search else None) as project:
        target_menu, target_form = 0, 0
        if inline_search:
            author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            menu = held_app(project.unit, project.app_id).get_module(0)
            if excluded:
                original = menu.get_form(0)
                _pages.save_form_attributes(
                    author, project.app_id, 0, 0, [("session_endpoint_id", "")], "clear the old action target",
                )
                target_menu = len(held_app(project.unit, project.app_id).modules)
                _pages.new_case_module(author, project.app_id, name="Follow-up actions", case_type=menu.case_type)
                _pages.delete_form(author, project.app_id, target_menu, 0)
                body, content_type = ops.form_body([("to_module_id", str(target_menu))])
                ops.post(author, "copy_form", [project.app_id, original.unique_id], body,
                         content_type, "copy the action form into a menu with its own Search", redirects=True)
                menu = held_app(project.unit, project.app_id).get_module(target_menu)
                target_form = len(menu.forms) - 1
                _pages.save_form_attributes(
                    author, project.app_id, target_menu, target_form,
                    [("session_endpoint_id", "mark-visit")], "direct the icon to the copied action form",
                )
            search = {
                "properties": [{"name": "name", "label": "Name", "appearance": ""}],
                "default_properties": [{"property": "region", "defaultValue": "'north'"}] if excluded else [],
                "custom_sort_properties": [],
                "auto_launch": True,
                "default_search": True,
                "inline_search": True,
            }
            body, content_type = ops.form_body([
                ("type", json.dumps("case")), ("search_properties", json.dumps(search)),
            ])
            ops.post(author, "edit_module_detail_screens", [project.app_id, menu.unique_id],
                     body, content_type, "turn on inline Search on the action form's case list")

            def read_results(root, _form):
                [model] = root.xpath("//*[local-name()='model']")
                [data] = model.xpath("./*[local-name()='instance'][1]/*")
                xf = f"{{{etree.QName(model).namespace}}}"
                ns = f"{{{etree.QName(data).namespace}}}"
                etree.SubElement(data, f"{ns}search_members")
                etree.SubElement(model, f"{xf}instance", id="results:inline", src="jr://instance/remote/results:inline")
                etree.SubElement(model, f"{xf}bind", nodeset="/data/search_members",
                                 calculate="join(' ', instance('results:inline')/results/case/@case_id)",
                                 type="xsd:string")

            ops.set_form_source(author, project.app_id, target_menu, target_form, read_results, what="read Search in the action form")
            _pages.save_form_attributes(author, project.app_id, target_menu, target_form, [("post_form_workflow", "root")],
                                        "save the automatic form with a workflow supported by inline Search")

        held = held_app(project.unit, project.app_id)
        form = held.get_module(target_menu).get_form(target_form)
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
            updated, search_members = [], []
            for submission in session.hq.submissions:
                if submission.instance:
                    root = etree.fromstring(submission.instance)
                    search_members.extend(root.xpath("./*[local-name()='search_members']/text()"))
                    for block in root.xpath("//*[local-name()='case'][@case_id]"):
                        updated.append((block.get("case_id"), block.xpath("string(./*[local-name()='update']/*[local-name()='visit_state'])")))
            evidence("saved-list-icon", {
                "offered": offered, "updated": updated, "search_members": search_members,
                "endpoint": [request.request_json() for request in requests], "after": run.screens[-1],
                "endpointResponses": [request.json() for request in requests],
                "detailRefresh": [
                    {"request": detail.request_json(), "response": detail.json()}
                    for detail in run.answered("get_details")
                ],
                "pageErrors": run.page_errors,
            })
            assert not run.page_errors, run.page_errors
            if excluded:
                [request] = requests
                response = request.json()
                assert "Could not select case second-visit" in response["notification"]["message"]
                assert not updated and not session.hq.submissions
                [detail] = run.answered("get_details")
                assert detail.request_json()["selections"][-1] == "second-visit"
                assert run.screens[-1]["alerts"] == []
                assert [row["id"] for row in run.screens[-1]["list"]["rows"]] == ["row-first-visit"]
                return
            assert len(requests) == 1 and run.answered("get_details"), run.formplayer
            assert updated == [("second-visit", "visited")]
            if inline_search:
                assert search_members == ["second-visit"]
            assert run.screens[-1]["list"], run.screens[-1]


def test_grouped_tile_body_checks_the_header_action_at_its_physical_position(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from dataclasses import replace

    from proof.matrix.authoring import Authoring
    from proof.matrix import ops
    from proof.matrix.bases import _pages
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
        for setting in ("no-header", "same-endpoint", "different-endpoint", "nova-republished"):
            with unit.fork():
                authoring = Authoring(unit, {}, f"grouped-tile-action-{setting}", editor_driver, unit.operation)
                body_endpoint = "mark-visit"
                if setting in ("different-endpoint", "nova-republished"):
                    menu = held_app(unit, project.app_id).get_module(0)
                    original = menu.get_form(0)
                    body, content_type = ops.form_body([("to_module_id", "0")])
                    ops.post(authoring, "copy_form", [project.app_id, original.unique_id], body,
                             content_type, "give the body a different automatic form", redirects=True)
                    body_endpoint = "other-visit-action"
                    _pages.save_form_attributes(authoring, project.app_id, 0, 1,
                                                [("session_endpoint_id", body_endpoint)], "give that form a separate deep link")
                header = {**(plain if setting == "no-header" else icon), "grid_x": 0, "grid_y": 0, "width": 12}
                body = {**icon, "endpoint_action_id": body_endpoint, "grid_x": 0, "grid_y": 1, "width": 12}
                set_json(authoring, project.app_id, f"{path}/columns", [header, body])
                set_json(authoring, project.app_id, f"{path}/case_tile_template", "custom")
                set_json(authoring, project.app_id, f"{path}/case_tile_group", {
                    "doc_type": "CaseTileGroupConfig", "index_identifier": "parent", "header_rows": 1,
                })
                later_review = None
                if setting == "nova-republished":
                    from types import SimpleNamespace

                    from proof.editors.test_first_advanced_parent_write import republish_linked_form
                    from proof.matrix.registry import Declaration

                    def add_note(root, _form):
                        [model] = root.xpath("//*[local-name()='model']")
                        [instance] = model.xpath("./*[local-name()='instance'][1]/*")
                        [body_node] = root.xpath("//*[local-name()='body']")
                        xf = f"{{{etree.QName(model).namespace}}}"
                        ns = f"{{{etree.QName(instance).namespace}}}"
                        etree.SubElement(instance, f"{ns}note")
                        etree.SubElement(model, f"{xf}bind", nodeset="/data/note", type="xsd:string")
                        control = etree.SubElement(body_node, f"{xf}input", ref="/data/note")
                        etree.SubElement(control, f"{xf}label").text = "Visit note"

                    ops.set_form_source(authoring, project.app_id, 0, 0, add_note,
                                        what="add a note beside the automatic action")

                    def saved_alignments():
                        columns = held_app(unit, project.app_id).get_module(0).case_details.short.columns
                        return [(column.horizontal_align, column.vertical_align, column.font_size)
                                for column in columns]

                    before_save = saved_alignments()
                    saved_list = pages.fresh_section_save(
                        editor_driver, unit, pages.CASE_LIST, project.app_id, project.module_id(0), unit=unit,
                    )
                    assert saved_list.save and saved_list.save.status == 200 and not saved_list.refused
                    after_save = saved_alignments()
                    assert any(horizontal is None for horizontal, _, _ in before_save)
                    assert all(all(value is not None for value in cell) for cell in after_save)
                    evidence("grouped-icon-editor-defaults", {"before": before_save, "after": after_save})

                    def change_saved_value(imported):
                        [heading] = [
                            field for field in imported["fields"].values()
                            if field["id"] == "state" and field["uuid"] in
                            imported["fieldOrder"][imported["formOrder"][imported["moduleOrder"][0]][0]]
                        ]
                        return [{
                            "kind": "updateField", "uuid": heading["uuid"], "targetKind": heading["kind"],
                            "patch": {"default_value": {"kind": "term", "term": {"kind": "literal", "value": "reviewed"}}},
                        }]

                    later_review = republish_linked_form(
                        authoring, SimpleNamespace(id="grouped-icon-hq", declaration=Declaration("web-apps"),
                                                   owner_rule_choices={}),
                        project.app_id, 0, 0, "/data/note", setting,
                        capture_source=lambda value: evidence("grouped-icon-reader-source", value),
                        extra_mutations=change_saved_value,
                    )
                    form = held_app(unit, project.app_id).get_module(0).get_form(0)
                    reopened = vellum.fresh_open_and_save(editor_driver, unit, project.app_id, form.unique_id)
                    assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
                with project.released(
                    formplayer_runner, saves=((pages.CASE_LIST, project.module_id(0)),),
                    driver=editor_driver, label=f"grouped-action-{setting}", database=database,
                ) as release:
                    saved = release.doc["modules"][0]["case_details"]["short"]
                    assert saved["case_tile_group"]["header_rows"] == 1
                    assert saved["columns"][1]["format"] == "clickable-icon"
                    assert saved["columns"][1]["endpoint_action_id"] == body_endpoint
                    session = Session(release, editor_driver)
                    itinerary = [
                        *steps.open_app("Visit actions"), *steps.choose("Visits"), steps.SCREEN,
                        *steps.click("#row-first-visit .group-row:nth-child(2) button.clickable-icon img", visible=True, within=5000),
                        *steps.arrive(any_screen=True), steps.SCREEN,
                    ]
                    with release.run(setting):
                        from corehq.form_processor.models import CaseTransaction, CommCareCase

                        run = session._run(itinerary, release.acting, deadline=40)
                        case_ids = (group.case_id, "first-visit", "second-visit")
                        held = {case_id: CommCareCase.objects.get_case(case_id, release.domain)
                                for case_id in case_ids}
                        persisted = {case_id: case.case_json["visit_state"] for case_id, case in held.items()}
                        if setting == "nova-republished":
                            [submission] = session.hq.submissions
                            form_id = etree.fromstring(submission.instance).findtext("{*}meta/{*}instanceID")
                            assert [
                                case_id for case_id in case_ids
                                if any(row.form_id == form_id for row in CaseTransaction.objects.get_transactions(case_id))
                            ] == [group.case_id]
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
                    observed[setting] = {
                        "errors": run.page_errors, "cards": run.screens[0]["list"]["rows"],
                        "requests": [request.request_json() for request in requests],
                        "responses": [request.json() for request in requests], "updates": updates,
                        "stored": persisted,
                    }
                if later_review is not None:
                    later_review()
    evidence("grouped-body-icon", observed)
    for run in observed.values():
        assert any(card["id"] == "row-first-visit" for card in run["cards"]), run
    ordinary = observed["no-header"]
    assert ordinary["requests"] == [] and ordinary["updates"] == [], ordinary
    assert any("urlTemplate" in str(error) for error in ordinary["errors"]), ordinary
    for setting in ("same-endpoint", "different-endpoint", "nova-republished"):
        actionable = observed[setting]
        assert actionable["errors"] == [], actionable
        [request] = actionable["requests"]
        assert request["endpoint_id"] == "mark-visit", actionable
        assert list(request["endpoint_args"].values()) == [group.case_id], actionable
        value = "reviewed" if setting == "nova-republished" else "visited"
        assert actionable["updates"] == [(group.case_id, value)], actionable
        assert actionable["stored"] == {
            group.case_id: value, "first-visit": "ready", "second-visit": "ready",
        }, actionable
