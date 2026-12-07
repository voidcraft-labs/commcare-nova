"""Case Management can save a submitted-file URL through a worker’s named link."""

from dataclasses import replace
from pathlib import Path

from lxml import etree

from proof.editors import pages
from proof.hq import operations
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe import casedata
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session


def test_hq_saves_a_photo_link_to_the_case_on_each_workers_parent_link(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase

    from proof.matrix.bases.hq_questions import _question

    def source(name):
        form = XFormBuilder(name)
        _question(form, "photo", "Photo to keep", tag="upload", bind_type="binary", mediatype="image/*")
        form.new_question("nova_url_photo", None, None, calculate=(
            f"if(/data/photo = '', '', concat('{prefix}', /data/meta/instanceID, '/', /data/photo))"
        ))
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
        prefix = f"https://www.commcarehq.org/a/{state.domain}/api/form_attachment/v1/"
        author = Authoring(state, {}, registry.base(document.id).id, operation=state.operation, driver=editor_driver)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        # Give the linked-photo form its own list and an unambiguous command.
        host = app.get_module(1)
        host.get_form(0).name["en"] = "Keep a photo on the linked case"
        host.case_details.short.filter = None
        host.case_list_form.form_id = ""
        app.save()
        ops.upload_form_source(author, app_id, 1, 0, source, "add a photo question")
        ops.builder_save(author, app_id, 1, 0)
        _pages.save_case_actions(author, app_id, 1, 0, updates={"parent/photo_link": "/data/nova_url_photo"})
        kept = operations.held_app(state, app_id).get_module(1).get_form(0)
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, kept.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        kept = operations.held_app(state, app_id).get_form(kept.unique_id)
        assert kept.actions.update_case.update["parent/photo_link"].question_path == "/data/nova_url_photo"

        with project.released(formplayer_runner, database=database, label="linked-photo") as release:
            for patient, parent in zip(patients, parents, strict=True):
                with release.run(f"upload-photo-for-{parent.case_type}"):
                    before = {
                        record.case_id: CommCareCase.objects.get_case(record.case_id, state.domain).case_json.get("photo_link")
                        for record in (*parents, *patients)
                    }
                    prior = len(release.hq.submissions)
                    run = Session(release, editor_driver)._run([
                        *steps.open_app(app.name), *steps.choose(host.name["en"]),
                        *steps.arrive(any_screen=True), steps.SCREEN,
                        *steps.select_case(patient.case_id), *steps.arrive(any_screen=True),
                        *steps.choose(kept.name["en"]), *steps.arrive(form=True), steps.SCREEN,
                        *steps.answer_media("0", "image", image.name, content, "image/jpeg"),
                        *steps.submit_and_land(), steps.SCREEN,
                    ], release.acting, deadline=60)
                    assert not run.page_errors and not run.dialogs, run
                    assert patient.case_id in [row["id"].removeprefix("row-") for row in run.screens[0]["list"]["rows"]]
                    assert run.screens[1]["form"]["title"] == kept.name["en"], run.screens
                    [result] = run.answered("submit-all")
                    assert result.json()["status"] == "success", result.json()
                    [submission] = release.hq.submissions[prior:]
                    xml = etree.fromstring(submission.instance)
                    [changed] = xml.xpath("//*[local-name()='case'][*[local-name()='update']/*[local-name()='photo_link']]")
                    assert changed.get("case_id") == parent.case_id
                    uploaded = xml.findtext("{*}photo")
                    instance_id = xml.findtext("{*}meta/{*}instanceID")
                    expected_url = f"{prefix}{instance_id}/{uploaded}"
                    assert dict(submission.files)[uploaded] == content
                    assert changed.findtext("{*}update/{*}photo_link") == expected_url
                    for record in (*parents, *patients):
                        case = CommCareCase.objects.get_case(record.case_id, state.domain)
                        assert not case.case_attachments
                        assert case.case_json.get("photo_link") == (
                            expected_url if record.case_id == parent.case_id else before[record.case_id]
                        )
                    evidence(f"photo-link-on-{parent.case_type}", {
                        "destination": parent.case_id, "address": expected_url, "worker": run.screens,
                    })
