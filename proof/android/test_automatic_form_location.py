"""Android captures a fix when the form or its app requests one, independently of a point question."""

import pytest

from proof.android import observe
from proof.android.test_form_reads import FORM, _app, _completed_walk, _shown
from proof.checks.test_hq_side import _created, _landed
from proof.formplayer import hq as formplayer
from proof.formplayer.test_automatic_form_location import (
    app_location_stages,
    check_location_submission,
    location_registration,
    with_web_apps,
)
from proof.hq.check import hq_check
from proof.observe import casedata, publish
from proof.observe.record import Blobs
from proof.observe.served import local_archive
from proof.webapps.hq import authored_project

pytestmark = pytest.mark.reader("android")


def test_form_location_captures_a_fix_distinct_from_the_point_question(hq, core_runner, lane_services, android_documents):
    document = android_documents["targeted-gps-question"]
    export = document.exports["minimum"]
    assert document.edit is not None and document.local_ccz and document.edit.local_ccz
    with hq_check(export.configuration.hq()) as (unit, _):
        app_id = _created(unit, export)
        refusal, lookups = publish.update(unit, app_id, document.edit.exports["minimum"].update, "D-prime")
        assert _landed(refusal, lookups), (refusal, lookups)
        database = casedata.CaseDatabase(user_id=casedata.USER_ID, username=casedata.USERNAME, user_data=(), cases=())
        with formplayer.serve(unit, None, app_id, database=database, label="automatic-location") as served:
            blobs = Blobs()
            # The question’s independently authored answer is 1.5 2.5 0.0 4.0.
            fix = [12.5, -73.25, 940.0, 3.0]
            for label, archive, expected in (
                ("question-only", local_archive(document.local_ccz, app_id), None),
                ("form-location", local_archive(document.edit.local_ccz, app_id), "12.5 -73.25 940.0 3.0"),
                ("published-form-location", observe.release_archive(served), "12.5 -73.25 940.0 3.0"),
            ):
                record = observe.automatic_location(served, blobs, archive, fix, label)
                answer = blobs.get_json(record["answer"])
                assert (answer["install"], answer["loaded"]) == ("Installed", True), answer
                assert answer["beforeFix"] is None, answer
                assert [sample["node"] for sample in answer["fixes"]] == [expected], answer


def test_published_hq_hidden_value_reads_the_android_sensor_fix(
    hq, core_runner, editor_driver, lane_services, android_documents,
):
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    document = android_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    question_path = "/data/patient_name"
    revised = "Patient name at this location"

    with authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        base = registry.base(document.id)
        author = Authoring(unit, {}, base.id, operation=unit.operation, driver=editor_driver)
        ops.upload_form_source(
            author, app_id, 0, 0, location_registration, "Read the form's Android location in a Hidden Value"
        )
        ops.builder_save(author, app_id, 0, 0)
        _pages.save_form_attributes(author, app_id, 0, 0, [("auto_gps_capture", "true")], "Enable location capture")
        _pages.save_case_actions(author, app_id, 0, 0, name_path=question_path, updates={"captured_at": "/data/capture_at"})
        held = operations.held_app(unit, app_id).get_module(0).get_form(0)
        assert held.auto_gps_capture is True
        form_id, xmlns = held.unique_id, held.xmlns

        def worker(stage):
            with formplayer.serve(unit, document, app_id, database=database, label=f"android-metadata-{stage}") as served:
                blobs = Blobs()
                record = observe.automatic_location(
                    served, blobs, observe.release_archive(served), [12.5, -73.25, 940.0, 3.0],
                    f"android-metadata-{stage}", node="/data/capture_at",
                )
                answer = blobs.get_json(record["answer"])
                write_evidence(f"android-metadata-{stage}", answer)
                assert (answer["install"], answer["loaded"]) == ("Installed", True), answer
                assert answer["beforeFix"] in (None, ""), answer
                assert [sample["node"] for sample in answer["fixes"]] == ["12.5 -73.25 940.0 3.0"], answer

        worker("hq-source")
        later = republish_linked_form(
            author, base, app_id, 0, 0, question_path, "android-generated-location",
            capture_source=lambda source: write_evidence("android-metadata-source", source),
            first_edit=(revised, {"label": {"parts": [{"kind": "text", "text": revised}]}}),
        )
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        reopened = operations.held_app(unit, app_id).get_form(form_id)
        assert reopened.xmlns == xmlns and reopened.auto_gps_capture
        worker("nova-reopened")
        later()


def test_android_submits_app_location_through_the_hidden_value_to_the_case(
    hq, editor_driver, android_documents, android_evidence,
):
    """PollSensorAction.updateReference must recalculate the Hidden Value before the registration saves it."""
    fix = [12.5, -73.25, 940.0, 3.0]
    expected = "12.5 -73.25 940.0 3.0"
    with authored_project(android_documents["hq-case-lists"], "A", configure=with_web_apps) as project:
        for stage, xmlns, label in app_location_stages(project, editor_driver, android_evidence):
            with project.released(None, label=f"app-location-{stage}") as release:
                stored = []
                answer, sent = _app(
                    release, observe.release_archive(release), f"app-location-{stage}",
                    commands=[FORM], questions={"/data/patient_name": ["Cedar"]}, fix=fix, views=True, stored=stored,
                )
                android_evidence(stage, {"walk": answer["walks"][FORM], "stored": stored})
                form = _completed_walk(answer, FORM)
                assert label in " ".join(_shown(form, "/data/patient_name[1]"))
                assert form["deviceGave"]["location"] == expected
                [received] = sent
                check_location_submission(received, xmlns, expected)
                [receipt] = stored
                assert receipt["form"]["normal"], receipt
                check_location_submission(receipt["form"]["xml"].encode(), xmlns, expected)
                [patient] = receipt["cases"].values()
                assert patient["name"] == "Cedar" and patient["properties"]["captured_at"] == expected, patient
