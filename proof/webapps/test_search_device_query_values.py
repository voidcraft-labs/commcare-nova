"""Search values can read the worker's restored cases, lookup rows, and places."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.editors import pages
from proof.editors.conftest import write_evidence
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.search import BASE, save_list_filter, save_search
from proof.observe import casedata
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session


@pytest.mark.parametrize(("kind", "operand", "value"), [
    ("cases", "count(instance('casedb')/casedb/case[@case_type = 'client'][standing = 'source'])", "1"),
    ("lookup-count", "count(instance('item-list:districts')/districts_list/districts[id = 'd1'])", "1"),
    ("lookup-value", "instance('item-list:districts')/districts_list/districts[id = 'd1'][1]/id", "d1"),
    ("lookup-later", "instance('item-list:districts')/districts_list/districts[2]/id", "d2"),
    ("lookup-first-matching", "instance('item-list:districts')/districts_list/districts[id = 'd2']/id", "d2"),
    ("lookup-nested-text", "concat('Site: ', instance('item-list:districts')/districts_list/districts[id = 'd1'][1]/id)", "Site: d1"),
    ("places", "count(instance('locations')/locations/location[@type = 'district'])", "1"),
    ("place-field", "count(instance('locations')/locations/location[location_data/zone = 'north'])", "1"),
    ("worker-field", "count(instance('casedb')/casedb/case[@case_type = 'client'][standing = instance('commcaresession')/session/user/data/zone])", "1"),
    ("case-sum", "sum(instance('casedb')/casedb/case[@case_type = 'client']/visit_weight)", "7"),
    ("case-position", "count(instance('casedb')/casedb/case[@case_type = 'client'][position() <= 2])", "2"),
    ("empty-count", "count(instance('casedb')/casedb/case[@case_type = 'client'][standing = 'missing'])", "0"),
    ("case-id", "instance('casedb')/casedb/case[@case_id = 'device-query-target']/standing", "source"),
    ("typed-case-id", "instance('casedb')/casedb/case[@case_type = 'client'][@case_id = 'device-query-target']/standing", "source"),
    ("finite-property-by-code", None, "source"),
    ("finite-property-by-status", None, "source"),
    ("finite-property-with-lookup", "instance('item-list:districts')/districts_list/districts[2]/id", "d2"),
], ids=[
    "cases", "lookup-count", "lookup-value", "lookup-later", "lookup-first-matching", "lookup-nested-text",
    "places", "place-field", "worker-field",
    "case-sum", "case-position", "empty-count", "case-id", "typed-case-id",
    "finite-property-by-code", "finite-property-by-status", "finite-property-with-lookup",
])
def test_search_device_value_survives_editor_and_same_app_publish(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, kind, operand, value,
):
    from corehq.form_processor.models import CommCareCase

    document = webapps_documents["hq-search"]
    seed = casedata.document_case_database(document)
    sample = next(case for case in seed.cases if case.case_type == "client")
    properties = (("visit_weight", "3"),) if kind == "case-sum" else ()
    control_properties = (("visit_weight", "4"),) if kind == "case-sum" else ()
    cases = (
        replace(sample, case_id="device-query-target", name="Search match", indices=(),
                properties=(("client_code", value), ("standing", "source"), *properties)),
        replace(sample, case_id="device-query-control", name="Another client", indices=(),
                properties=(("client_code", "unmatched"), ("standing", "other"), *control_properties)),
    )
    needs_location = kind in {"places", "place-field"}
    user_data = (*seed.user_data, ("zone", "source")) if kind == "worker-field" else seed.user_data
    if kind.startswith("finite-property-"):
        mode = "status" if kind == "finite-property-by-status" else "code"
        user_data = (*user_data, ("matching_rule", mode))
    database = replace(seed, cases=cases, location="main-district" if needs_location else None, user_data=user_data)

    def configuration(held):
        held = enable_address_search(held)
        return replace(held, privileges=held.privileges | {"LOCATIONS"})

    with webapps_hq.authored_project(document, "A", configure=configuration) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        if needs_location:
            with unit.committing(), author.step("search-worker-place"):
                if kind == "place-field":
                    operations.save_authored_places(unit, {
                        "fields": [{"slug": "zone", "label": "Zone"}],
                        "levels": [{"code": "district", "name": "district", "parent": None}],
                        "places": [{
                            "location_id": "1065d97d57324abda2697b6f1d5f35e2",
                            "name": "Main district", "site_code": "main-district", "level": "district",
                            "parent": None, "metadata": {"zone": "north"}, "archived": False,
                        }],
                    })
                else:
                    operations.seed_location(unit, "Main district", "main-district")
        _pages.turn_web_apps_on(author, app_id)
        _pages.save_case_actions(author, app_id, 1, 0, updates={"check_note": "/data/check_note"})
        save_list_filter(author, app_id, 1, "")
        if kind.startswith("finite-property-"):
            rule = "instance('commcaresession')/session/user/data/matching_rule"
            property_choice = f"if({rule} = 'code', 'client_code', 'standing')"
            source_row = (f'''concat({property_choice}, " = 'source'")''' if operand is None
                          else f'''concat({property_choice}, " = '", {operand}, "'")''')
            property_name = "standing" if mode == "status" else "client_code"
        else:
            source_row = f'''concat("client_code = '", {operand}, "'")'''
            property_name = "client_code"
        save_search(author, app_id, 1, rows=[source_row], auto_launch=True)
        menu_id = project.module_id(1)
        later_review = None
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    author, BASE, app_id, 1, 0, "/data/check_note", f"search-device-value-{kind}",
                    capture_source=lambda source: write_evidence(f"search-device-value-{kind}-reader-source", source),
                )
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            held = operations.held_app(unit, app_id).get_module_by_unique_id(menu_id)
            rows = [row.defaultValue for row in held.search_config.default_properties if row.property == "_xpath_query"]
            assert rows and (phase != "source" or rows == [source_row]), rows
            with project.released(formplayer_runner, database=database, label=phase) as release, release.run(phase):
                answer = f"Reviewed from the {phase} app"
                run = Session(release, editor_driver)._run([
                    *steps.open_app("Client search"), *steps.choose("Active clients"), *steps.arrive(any_screen=True),
                    *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                    *steps.select_case("device-query-target"), *steps.choose("Followup Form"),
                    *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", answer), *steps.submit_form(),
                ], release.acting, deadline=60)
                requests = [request.values("_xpath_query") for request in release.hq.searches]
                observation = {"rows": rows, "requests": requests, "screens": run.screens,
                               "errors": run.page_errors, "dialogs": run.dialogs}
                evidence(phase, observation)
                assert not run.page_errors and not run.dialogs, observation
                assert any(clause in (f"{property_name} = '{value}'", f'{property_name} = "{value}"')
                           for request in requests for clause in request), observation
                assert [row["id"] for row in run.screens[0]["list"]["rows"]] == ["row-device-query-target"], observation
                [question] = run.screens[-1]["form"]["questions"]
                assert question["label"] == (
                    "What did you check?" if phase == "source" else "Record the visit for the linked case"
                ), observation
                [response] = run.answered("submit-all")
                assert response.json()["status"] == "success", response.json()
                [submission] = release.hq.submissions
                posted = etree.fromstring(submission.instance)
                assert posted.findtext(".//{*}case/{*}update/{*}check_note") == answer
                for case in cases:
                    stored = CommCareCase.objects.get_case(case.case_id, unit.domain)
                    assert stored.case_json["client_code"] == dict(case.properties)["client_code"]
                    assert stored.case_json.get("check_note") == (
                        answer if case.case_id == "device-query-target" else None
                    )
        assert later_review is not None
        later_review()
