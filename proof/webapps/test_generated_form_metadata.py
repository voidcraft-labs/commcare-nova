"""Observe what a form's own calculations can read from HQ's generated metadata."""

import json
from dataclasses import replace

import pytest
from lxml import etree

from proof.editors import pages
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.hq import operations
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe import casedata
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session


def test_hq_worker_can_copy_generated_metadata_into_answers_and_case_properties(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase

    fields = {
        "submission_id": "instanceID",
        "worker_id": "userID",
        "worker_name": "username",
        "device_id": "deviceID",
        "started_at": "timeStart",
        "finished_at": "timeEnd",
        "installation": "appVersion",
        "clock_drift": "drift",
    }
    formulae = {
        name: f"string(/data/meta/{role})"
        for name, role in fields.items()
    }
    formulae["meta_count"] = "count(/data/meta/*)"
    formulae["form_root"] = "count(/data)"
    formulae["first_meta"] = "string(/data/meta/*[1])"
    formulae["case_meta"] = "concat(/data/patient_name, ' by ', /data/meta/username)"
    name = "Patient with submission details"
    revised = "Patient name for this submission"

    def source(title):
        form = XFormBuilder(title)
        form.new_question("patient_name", "Patient name", "string")
        for question, calculate in formulae.items():
            form.new_question(question, None, None, calculate=calculate)
        return form.tostring(xml_declaration=True).decode()

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, registry.base(document.id).id, operation=state.operation, driver=editor_driver)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        app.save()
        ops.upload_form_source(author, app_id, 0, 0, source, "Add calculations using generated submission metadata")
        ops.builder_save(author, app_id, 0, 0)
        _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/patient_name", updates={
            question: f"/data/{question}" for question in ("submission_id", "started_at", "case_meta")
        })
        current = operations.held_app(state, app_id)
        menu = current.get_module(0)
        register = menu.get_form(0)
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, register.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        held = operations.held_app(state, app_id).get_form(register.unique_id)
        root = etree.fromstring(held.source.encode())
        assert {
            bind.get("nodeset").removeprefix("/data/"): bind.get("calculate")
            for bind in root.xpath("//*[local-name()='bind'][@calculate]")
        } == formulae

        def worker(stage):
            with project.released(formplayer_runner, database=database, label=f"read-generated-form-metadata-{stage}") as release:
                with release.run("submit-metadata-calculations"):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(menu.name["en"]), *steps.choose(register.name["en"]),
                        *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", name),
                        *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    assert not run.page_errors and not run.dialogs
                    if stage == "nova-reopened":
                        assert any(
                            question["label"] in (revised, f"{revised} A response is required for this question.")
                            for question in run.screens[0]["form"]["questions"]
                        ), run.screens[0]
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    meta = xml.find("{*}meta")
                    observed = {question: xml.findtext(f"{{*}}{question}") for question in formulae}
                    metadata = {etree.QName(node).localname: node.text or "" for node in meta}
                    evidence(f"native-generated-metadata-{stage}", {
                        "answers": observed, "metadata": metadata, "screens": run.screens,
                    })
                    assert observed["submission_id"] == metadata["instanceID"] and metadata["instanceID"]
                    assert observed["worker_id"] == metadata["userID"] and metadata["userID"]
                    assert observed["worker_name"] == metadata["username"] and metadata["username"]
                    assert observed["device_id"] == metadata["deviceID"]
                    assert observed["started_at"] and observed["installation"] == metadata["appVersion"]
                    assert observed["meta_count"] == str(len(meta))
                    assert observed["form_root"] == "1"
                    assert observed["first_meta"] == (meta[0].text or "")
                    assert observed["case_meta"] == f"{name} by {metadata['username']}"
                    [case_id] = xml.xpath("//*[local-name()='case'][*[local-name()='create']]/@case_id")
                    stored = CommCareCase.objects.get_case(case_id, state.domain)
                    assert stored.name == name and stored.type == "patient"
                    for question in ("submission_id", "started_at", "case_meta"):
                        assert stored.case_json[question] == observed[question]
                    return observed

        original = worker("hq-source")
        later_review = republish_linked_form(
            author, registry.base(document.id), app_id, 0, 0, "/data/patient_name", "generated-form-metadata",
            capture_source=lambda source: evidence("generated-form-metadata-source", source),
            first_edit=(revised, {"label": {"parts": [{"kind": "text", "text": revised}]}}),
        )
        reopened = worker("nova-reopened")
        assert original["submission_id"] != reopened["submission_id"]
        assert original["case_meta"] == reopened["case_meta"]
        later_review()


@pytest.mark.parametrize("reference", ["form-root", "root-children", "case-id", "case-name"])
def test_hq_source_form_reads_its_instance_and_case_effect(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, reference,
):
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase

    formula = {
        "form-root": "count(/data)",
        "root-children": "count(/data/*[1])",
        "case-id": "string(/data/case/@case_id)",
        "case-name": "string(/data/case/create/case_name)",
    }[reference]
    name = "Record under a generated case effect"
    original_label = "Patient name"
    edited_label = "Patient name for the case review"

    def source(title):
        form = XFormBuilder(title)
        form.new_question("patient_name", original_label, "string")
        form.new_question("observed", None, None, calculate=formula)
        if reference.startswith("case-"):
            form.new_question("opening_observed", None, None, value=formula)
        return form.tostring(xml_declaration=True).decode()

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, registry.base(document.id).id, operation=unit.operation, driver=editor_driver)
        app = operations.held_app(unit, app_id)
        app.cloudcare_enabled = True
        app.save()
        ops.upload_form_source(author, app_id, 0, 0, source, f"Read {reference} in a calculation")
        ops.builder_save(author, app_id, 0, 0)
        updates = {"observed_value": "/data/observed"} if reference.startswith("case-") else {}
        _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/patient_name", updates=updates)
        menu = operations.held_app(unit, app_id).get_module(0)
        form = menu.get_form(0)
        stored = etree.fromstring(form.source.encode())
        assert stored.xpath("string(//*[local-name()='bind'][@nodeset='/data/observed']/@calculate)") == formula
        if reference.startswith("case-"):
            assert stored.xpath("string(//*[local-name()='setvalue'][@ref='/data/opening_observed']/@value)") == formula
            evidence(f"generated-{reference}-saved-hq-source", {
                "xform": form.source, "case_actions": form.actions.to_json(),
            })
        def worker(stage, expected_label):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                with release.run(stage):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(menu.name["en"]), *steps.choose(form.name["en"]),
                        *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", name),
                        *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    evidence(f"{stage}-screens", {"screens": run.screens, "dialogs": run.dialogs})
                    assert not run.page_errors and not run.dialogs, run
                    assert any(expected_label in question["label"] for question in run.screens[0]["form"]["questions"])
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    [case] = xml.xpath("./*[local-name()='case'][*[local-name()='create']]")
                    observed = xml.findtext("{*}observed")
                    expected = {"form-root": "1", "root-children": "1", "case-id": case.get("case_id"), "case-name": name}
                    evidence(f"{stage}-value", {"formula": formula, "actual": observed, "expected": expected[reference]})
                    assert observed == expected[reference]
                    if reference.startswith("case-"):
                        started = xml.findtext("{*}opening_observed")
                        saved_case = CommCareCase.objects.get_case(case.get("case_id"), unit.domain)
                        evidence(f"{stage}-entry-value", {
                            "opening": started, "final": observed, "case_value": saved_case.case_json["observed_value"],
                        })
                        assert started == ""
                        assert saved_case.name == name
                        assert saved_case.case_json["observed_value"] == observed


        worker(f"generated-{reference}-original", original_label)
        if reference.startswith("case-"):
            later = republish_linked_form(
                author, registry.base(document.id), app_id, 0, 0, "/data/patient_name", f"generated-{reference}",
                capture_source=lambda source: evidence(f"generated-{reference}-reader-source", source),
                first_edit=(edited_label, {"label": {"parts": [{"kind": "text", "text": edited_label}]}}),
            )
            reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form.unique_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
            worker(f"generated-{reference}-reopened", edited_label)
            later()


def test_hq_repeat_count_remains_readable_after_the_worker_enters_a_smaller_count(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase

    original_label = "Patient name"
    edited_label = "Patient name for the visit"
    patient = "Patient with a retained visit repeat"
    count_path = "/data/nova_count_visit_rows"

    def source(title):
        form = XFormBuilder(title)
        form.new_question("patient_name", original_label, "string")
        form.new_question("wanted", "Number of visits", "int")
        carrier = form.new_question("nova_count_visit_rows", None, None, calculate="/data/wanted")
        form._model[-1].set("type", "xsd:int")
        group = form.new_group("visit_rows", "Visits", data_type="repeatGroup", repeat_count=carrier)
        group.new_question("note", "Note", "string")
        form.new_question("requested_visits", None, None, calculate=f"string({count_path})")
        return form.tostring(xml_declaration=True).decode()

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, registry.base(document.id).id, operation=unit.operation, driver=editor_driver)
        _pages.turn_web_apps_on(author, app_id)
        ops.upload_form_source(author, app_id, 0, 0, source, "Read the repeat count carrier")
        ops.builder_save(author, app_id, 0, 0)
        _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/patient_name", updates={
            "requested_visits": "/data/requested_visits",
        })
        app = operations.held_app(unit, app_id)
        menu = app.get_module(0)
        register = menu.get_form(0)
        evidence("repeat-count-case-management-before-editor-save", register.actions.to_json())
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, register.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        register = operations.held_app(unit, app_id).get_form(register.unique_id)
        evidence("repeat-count-case-management-after-editor-save", register.actions.to_json())
        evidence("repeat-count-authored-xform", register.source)
        assert register.actions.open_case.name_update.question_path == "/data/patient_name", register.actions.to_json()
        assert register.actions.update_case.update["requested_visits"].question_path == "/data/requested_visits", register.actions.to_json()

        def worker(stage, label):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                with release.run(stage):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(menu.name["en"]), *steps.choose(register.name["en"]),
                        *steps.arrive(form=True), steps.SCREEN,
                        *steps.answer("0", patient), *steps.answer("1", "2"), steps.SCREEN,
                        *steps.answer("1", "-2"), *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    assert not run.page_errors and not run.dialogs, run
                    assert any(label in question["label"] for question in run.screens[0]["form"]["questions"])
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    count = xml.findtext("{*}requested_visits")
                    [case_id] = xml.xpath("//*[local-name()='case'][*[local-name()='create']]/@case_id")
                    stored = CommCareCase.objects.get_case(case_id, unit.domain)
                    evidence(stage, {
                        "count": count, "rows": len(xml.findall("{*}visits")), "saved": stored.case_json,
                        "screens": run.screens,
                    })
                    assert count == stored.case_json["requested_visits"] == "-2"
                    assert len(xml.findall("{*}visit_rows")) == 2

        worker("generated-repeat-count-source", original_label)
        later = republish_linked_form(
            author, registry.base(document.id), app_id, 0, 0, "/data/patient_name", "repeat-count-read",
            capture_source=lambda source: evidence("generated-repeat-count-source-json", source),
            first_edit=(edited_label, {"label": {"parts": [{"kind": "text", "text": edited_label}]}}),
        )
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, register.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        worker("generated-repeat-count-reopened", edited_label)
        later()


def test_hq_calculation_reads_a_generated_update_when_the_answer_changes(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.apps.app_manager.form_action_diff import make_multi
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase

    property_name = "visit_note"
    update_path = f"/data/case/update/{property_name}"
    original_label = "Note from the visit"
    edited_label = "Note to keep from the visit"
    original_value = "Previous visit"
    new_value = "New visit"

    def source(title):
        form = XFormBuilder(title)
        form.new_question(property_name, original_label, "string")
        form.new_question("update_observed", None, None, calculate=(
            f"concat(count({update_path}), ':', string({update_path}))"
        ))
        return form.tostring(xml_declaration=True).decode()

    def configure(config):
        return replace(
            config,
            flags=config.flags | {"SAVE_ONLY_EDITED_FORM_FIELDS"},
            privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE},
        )

    document = webapps_documents["hq-case-lists"]
    base = registry.base(document.id)
    initial = casedata.document_case_database(document)
    template = next(case for case in initial.cases if case.case_type == "patient")
    same, changed, missing = [
        replace(
            template, case_id=f"proof-visit-{scenario}", name=f"Patient with {scenario} note",
            properties=tuple((key, value) for key, value in template.properties if key not in (property_name, "dob"))
            + (("dob", "2001-01-02"),)
            + (((property_name, original_value),) if scenario != "missing" else ()),
        )
        for scenario in ("same", "changed", "missing")
    ]
    database = replace(initial, cases=(same, changed, missing))
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, base.id, operation=unit.operation, driver=editor_driver)
        _pages.turn_web_apps_on(author, app_id)
        ops.upload_form_source(author, app_id, 0, 1, source, "Read the generated visit-note update")
        ops.builder_save(author, app_id, 0, 1)
        app = operations.held_app(unit, app_id)
        menu, form = app.get_module(0), app.get_module(0).get_form(1)
        diff = {"update_case": {"add": {
            property_name: [{"question_path": f"/data/{property_name}", "update_mode": "edit"}],
            "update_observed": [{"question_path": "/data/update_observed", "update_mode": "always"}],
        }}}
        with author.step("build:visit-case-actions", json.dumps(diff).encode()):
            body, content_type = ops.form_body([
                ("actions", json.dumps(make_multi(form.actions.to_json()))),
                ("case_mapping_diff", json.dumps(diff)),
            ])
            ops.post(author, "edit_form_actions", [app_id, form.unique_id], body, content_type, "visit case management")

        def worker(stage, label):
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            held = operations.held_app(unit, app_id).get_form(form.unique_id)
            assert held.actions.update_case.update[property_name].update_mode == "edit"
            observed = {}
            with project.released(formplayer_runner, database=database, label=stage) as release:
                for record, answer in ((same, original_value), (changed, new_value), (missing, new_value)):
                    with release.run(record.case_id):
                        prior = len(release.hq.submissions)
                        run = Session(release, editor_driver)._run([
                            *steps.open_app(app.name), *steps.choose(menu.name["en"]),
                            *steps.arrive(any_screen=True), *steps.choose(form.name["en"]),
                            *steps.arrive(any_screen=True), steps.SCREEN, *steps.select_case(record.case_id),
                            *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", answer),
                            *steps.submit_and_land(), steps.SCREEN,
                        ], release.acting, deadline=60)
                        assert not run.page_errors and not run.dialogs, run
                        assert any(label in item["label"] for item in run.screens[1]["form"]["questions"])
                        [submission] = release.hq.submissions[prior:]
                        xml = etree.fromstring(submission.instance)
                        [case] = xml.xpath("//*[local-name()='case'][@case_id=$case]", case=record.case_id)
                        updated = case.findtext(f"{{*}}update/{{*}}{property_name}")
                        read = xml.findtext("{*}update_observed")
                        stored = CommCareCase.objects.get_case(record.case_id, unit.domain)
                        assert stored.case_json["update_observed"] == read
                        observed[record.case_id] = (updated, read, stored.case_json.get(property_name))
                        evidence(f"{stage}-{record.case_id}", {
                            "written": updated, "observed": read, "stored": stored.case_json.get(property_name),
                        })
            assert observed[same.case_id][0] is None and observed[same.case_id][2] == original_value
            assert observed[changed.case_id] == (new_value, f"1:{new_value}", new_value)
            return observed

        before = worker("update-only-if-changed-source", original_label)
        later = republish_linked_form(
            author, replace(base, configuration=configure(base.configuration)), app_id, 0, 1,
            f"/data/{property_name}", "read-update-only-if-changed",
            capture_source=lambda held: evidence("read-update-only-if-changed-reader-source", {"input": held}),
            first_edit=(edited_label, {"label": {"parts": [{"kind": "text", "text": edited_label}]}}),
        )
        assert worker("update-only-if-changed-reopened", edited_label) == before
        later()


def test_hq_wildcard_positions_follow_the_current_path_and_physical_children(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    reads = {
        "root_with_position": ("count(/*[1]/payload/*)", "2"),
        "root_with_zero_position": ("count(/data[0]/payload/*)", "2"),
        "root_with_false_predicate": ("count(/*[false()]/payload/*)", "2"),
        "context_count": ("count(/data/*)", "1"),
        "context_position": ("count(/data/*[2])", "0"),
        "relative_position": ("count(../payload/*[2])", "1"),
        "outside_count": ("count(/data/payload/*)", "2"),
        "outside_first": ("string(/data/payload/*[1])", ""),
        "outside_second": ("string(/data/payload/*[2])", "second"),
        "outside_third": ("string(/data/payload/*[3])", "third"),
        "outside_reindexed": ("string(/data/payload/*[position() > 1][2])", "third"),
        "outside_missing": ("count(/data/payload/*[4])", "0"),
    }
    original_label = "Patient name"
    edited_label = "Patient name for the wildcard visit"

    def source(title, *, self_reference=False):
        form = XFormBuilder(title)
        form.new_question("patient_name", original_label, "string")
        group = form.new_group("payload", "Payload")
        group.new_question("first", None, None, calculate="'first'")
        form._model[-1].set("relevant", "false()")
        group.new_question("second", None, None, calculate="'second'")
        group.new_question("third", None, None, calculate="'third'")
        for name, (formula, _) in reads.items():
            form.new_question(name, None, None, calculate=formula)
        if self_reference:
            form.new_question("cycle", None, None, calculate="count(../*[2])")
        return form.tostring(xml_declaration=True).decode()

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    document = webapps_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, registry.base(document.id).id, operation=unit.operation, driver=editor_driver)
        _pages.turn_web_apps_on(author, app_id)
        ops.upload_form_source(author, app_id, 0, 0, source, "Read positions of the current path and another group")
        ops.builder_save(author, app_id, 0, 0)
        _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/patient_name", updates={})
        app = operations.held_app(unit, app_id)
        menu = app.get_module(0)
        register = menu.get_form(0)
        held = etree.fromstring(register.source.encode())
        for name, (formula, _) in reads.items():
            assert held.xpath(f"string(//*[local-name()='bind'][@nodeset='/data/{name}']/@calculate)") == formula
        def worker(stage, label):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                with release.run(stage):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(menu.name["en"]), *steps.choose(register.name["en"]),
                        *steps.arrive(form=True), steps.SCREEN, *steps.answer("0", "Patient with wildcard reads"),
                        *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    evidence(f"{stage}-worker", {"screens": run.screens, "dialogs": run.dialogs})
                    assert not run.page_errors and not run.dialogs, run
                    assert any(label in question["label"] for question in run.screens[0]["form"]["questions"])
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    values = {name: xml.findtext(f"{{*}}{name}") for name in reads}
                    evidence(f"{stage}-values", values)
                    assert values == {name: expected for name, (_, expected) in reads.items()}

        worker("wildcard-positions-source", original_label)
        later = republish_linked_form(
            author, registry.base(document.id), app_id, 0, 0, "/data/patient_name", "wildcard-paths",
            capture_source=lambda source: evidence("wildcard-paths-source", source),
            first_edit=(edited_label, {"label": {"parts": [{"kind": "text", "text": edited_label}]}}),
        )
        worker("wildcard-positions-reopened", edited_label)
        later()

        ops.upload_form_source(
            author, app_id, 0, 0, lambda title: source(title, self_reference=True),
            "Add a relative wildcard that reads the question being calculated",
        )
        ops.builder_save(author, app_id, 0, 0)
        with pytest.raises(webapps_hq.ReleaseRefused, match="/data/cycle references /data/cycle") as failed:
            with project.released(formplayer_runner, database=database, label="relative-wildcard-cycle"):
                pytest.fail("HQ unexpectedly built the relative wildcard cycle")
        evidence("relative-wildcard-cycle-refusal", str(failed.value))
