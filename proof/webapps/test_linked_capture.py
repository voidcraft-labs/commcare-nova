"""Case Management can save a form attachment through a worker's named link."""

from dataclasses import replace
from pathlib import Path

from lxml import etree

from proof.editors import pages
from proof.hq import operations
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_questions import _question
from proof.observe import casedata
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session


def test_hq_saves_a_photo_to_the_case_on_each_workers_parent_link(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase

    def source(name):
        form = XFormBuilder(name)
        _question(form, "photo", "Photo to keep", tag="upload", bind_type="binary", mediatype="image/*")
        return form.tostring(xml_declaration=True).decode()

    document = webapps_documents["hq-case-lists"]
    initial = casedata.document_case_database(document)
    sample = next(case for case in initial.cases if case.case_type == "patient")
    types = ("outreach-center", "field-office")
    parents = tuple(replace(sample, case_id=f"receiving-{kind}", case_type=kind, name=kind, indices=(), properties=())
                    for kind in types)
    patients = tuple(replace(sample, case_id=f"patient-linked-to-{kind}", name=f"Patient at {kind}",
                             properties=(("status", "active"),),
                             indices=(("parent", kind, parent.case_id, "child"),))
                     for kind, parent in zip(types, parents, strict=True))
    database = replace(initial, cases=(*parents, *patients))
    image = Path(__file__).resolve().parents[1] / "core/captures/proof-image.jpg"
    content = image.read_bytes()

    def configure(config):
        return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, document.id, operation=state.operation, driver=editor_driver)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        # Keep the original case-opening form and remove filters unrelated to its photo.
        host = app.get_module(0)
        host.case_details.short.filter = None
        app.save()
        ops.upload_form_source(author, app_id, 0, 1, source, "add a photo question")
        ops.builder_save(author, app_id, 0, 1)
        _pages.save_case_actions(author, app_id, 0, 1, updates={"parent/photo": "/data/photo"})
        kept = operations.held_app(state, app_id).get_module(0).get_form(1)
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, kept.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        kept = operations.held_app(state, app_id).get_form(kept.unique_id)
        assert kept.actions.update_case.update["parent/photo"].question_path == "/data/photo"

        with project.released(formplayer_runner, database=database, label="linked-photo") as release:
            for patient, parent in zip(patients, parents, strict=True):
                with release.run(f"upload-photo-for-{parent.case_type}"):
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(host.name["en"]), *steps.choose(kept.name["en"]),
                        *steps.select_case(patient.case_id), *steps.arrive(form=True), steps.SCREEN,
                        *steps.answer_media("0", "image", image.name, content, "image/jpeg"),
                        *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    assert not run.page_errors and not run.dialogs, run
                    [result] = run.answered("submit-all")
                    assert result.json()["status"] == "success", result.json()
                    [submission] = release.hq.submissions
                    xml = etree.fromstring(submission.instance)
                    [changed] = xml.xpath("//*[local-name()='case' and *[local-name()='attachment']]")
                    assert changed.get("case_id") == parent.case_id
                    uploaded = changed.find("{*}attachment/{*}photo")
                    assert uploaded is not None and dict(submission.files)[uploaded.get("src")] == content
                    for record in (*parents, *patients):
                        case = CommCareCase.objects.get_case(record.case_id, state.domain)
                        assert set(case.case_attachments) == ({"photo"} if record.case_id == parent.case_id else set())
                    evidence(f"photo-on-{parent.case_type}", {
                        "destination": parent.case_id, "attachment": uploaded.get("src"), "worker": run.screens,
                    })
