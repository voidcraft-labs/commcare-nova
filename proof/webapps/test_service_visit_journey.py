"""A registration imported, edited and published by Nova on each released client."""

from contextlib import nullcontext

import pytest
from lxml import etree

from proof.editors.test_service_visit_journey import DOCUMENT, EDIT, _identity, database, publish_service_visit_receipt
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.observe import publish
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session


@pytest.mark.parametrize("reader", ["webapps", pytest.param("android", marks=pytest.mark.reader("android"))])
def test_published_service_visit_saves_the_clinic_and_service_on_each_client(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, reader,
):
    from corehq.form_processor.models import CommCareCase
    from proof.android import observe
    from proof.android.test_form_reads import FORM, _app, _completed_walk

    document = webapps_documents[DOCUMENT]
    export = document.exports["minimum"]
    with hq_check(export.configuration.hq()) as (unit, _):
        with unit.operation("service-visits:source", DOCUMENT.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        project = webapps_hq.Project(document, export, unit, app_id)
        original = _identity(unit, app_id)
        with unit.operation("service-visits:nova-edit", DOCUMENT.encode()):
            publish_service_visit_receipt(unit, app_id)
        author = Authoring(unit, {}, base=DOCUMENT, operation=unit.operation, driver=editor_driver)
        reopened = ops.builder_save(author, app_id, 0, 0)
        assert not reopened.question_errors() and EDIT in reopened.stored_source
        assert _identity(unit, app_id) == original
        with project.released(formplayer_runner, database=database()) as release, (
            release.run("service-visit-browser") if reader == "webapps" else nullcontext()
        ):
            if reader == "android":
                stored = []
                run, sent = _app(
                    release, observe.release_archive(release), "service-visit", commands=[FORM], controls=True, delivered=True, stored=stored,
                    questions={"/data/visit_name": ["Visit from Nova"], "/data/site": ["2"], "/data/service": ["1"]},
                )
                assert run["install"] == "Installed" and run["signIn"].startswith("Success(")
                form = _completed_walk(run, FORM)
                service, = [q for screen in form["screens"] for q in screen["questions"]
                            if q["reference"] == "/data/service[1]"]
                assert [(c["label"], c["value"]) for c in service["control"]["choices"]] == [("Outreach", "reach")]
                instance, = sent
            else:
                shown = {"eval": """() => [...document.querySelectorAll('#webforms .q')].map(q =>
                    q.innerText.trim()).filter(Boolean)"""}
                browser = Session(release, editor_driver)._run([
                    *steps.open_app("Service visits"), *steps.choose("Visits"),
                    *steps.click(steps.MENU_ROW, "Registration Form", visible=True, within=steps.WITHIN_MS),
                    *steps.arrive(form=True), *steps.answer("0", "Visit from Nova"), *steps.answer("1", "1"),
                    shown, *steps.answer("2", "2"), *steps.answer("1", "2"), shown, *steps.answer("2", "1"),
                    *steps.submit_form(),
                ], release.acting, deadline=180)
                assert not browser.page_errors and not browser.dialogs, (browser.page_errors, browser.dialogs)
                displays = [v for v in (outcome.get("value") for outcome in browser.outcomes) if isinstance(v, list) and any(isinstance(s, str) and EDIT in s for s in v)]
                assert len(displays) == 2, displays
                assert "Testing" in " ".join(displays[0]) and "Checkup" in " ".join(displays[0])
                assert "Outreach" in " ".join(displays[1]) and "Testing" not in " ".join(displays[1])
                submission, = release.hq.submissions
                instance = submission.instance
            root = etree.fromstring(instance)
            assert [root.findtext("{*}" + key) for key in ("visit_name", "site", "service")] == [
                "Visit from Nova", "south", "reach",
            ]
            case, = root.xpath("//*[local-name()='case' and *[local-name()='create']]")
            case_id = case.get("case_id")
            if reader == "android":
                receipt, = stored
                assert receipt["form"]["normal"]
                case = receipt["cases"][case_id]
                assert receipt["instanceID"] in case["forms"]
                saved = case["type"], case["name"], case["properties"]["work_site"], case["properties"]["service_code"]
            else:
                row = CommCareCase.objects.get_case(case_id, release.domain)
                saved = row.type, row.name, row.case_json["work_site"], row.case_json["service_code"]
            assert saved == (
                "visit", "Visit from Nova", "south", "reach",
            )
            evidence("service-visit-" + reader, {"identity": original, "case": case_id, "site": "south", "service": "reach"})


def test_hq_serves_the_edited_district_survey_and_receives_its_local_village_code(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    import json
    from pathlib import Path

    from proof.editors.test_lookup_itemset_position import _district_source
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.hq.conftest import nova_shaped_upload
    from proof.matrix.bases import _pages
    from proof.webapps.test_assigned_lookup import VILLAGE_CHOICES
    from proof.hq.seams import also_granted
    from corehq import privileges

    document = webapps_documents["hq-lookups"]
    export = document.exports["minimum"]
    directory = Path(__file__).resolve().parents[1] / "hq-reads"
    with hq_check(export.configuration.hq()) as (unit, _):
        app_id, author = _district_source(unit, document, editor_driver)
        with also_granted(privileges.CLOUDCARE):
            _pages.turn_web_apps_on(author, app_id)
            original = _identity(unit, app_id)
            reading = json.loads((directory / "filtered-villages-web.json").read_text())
            assert json.loads(reading["application"]["body"])["id"] == app_id
            update = json.loads((directory / "filtered-villages-web-update.json").read_text())
            with unit.operation("web-villages:update", app_id.encode()):
                response = operations.apply_upload(unit, nova_shaped_upload(update, update["name"], app_id))
                assert response.status == 200 and response.response["app_id"] == app_id, response
            for _ in range(2):
                saved = ops.builder_save(author, app_id, 0, 0)
                assert not saved.question_errors() and "Which village did you visit?" in saved.stored_source
            assert _identity(unit, app_id) == original
            project = webapps_hq.Project(document, export, unit, app_id)
            with project.released(formplayer_runner) as release:
                for district, village in (("d1", "Mbeya"), ("d2", "Rusumo")):
                    start = len(release.hq.submissions)
                    with release.run("village-" + district):
                        browser = Session(release, editor_driver)._run([
                            *steps.open_app("Farm visits"), *steps.choose("Farm survey"),
                            *steps.click(steps.MENU_ROW, "Survey", visible=True, within=steps.WITHIN_MS),
                            *steps.arrive(form=True), *steps.answer("0", district),
                            {"eval": VILLAGE_CHOICES["eval"].replace('"Village"', '"Which village did you visit?"')},
                            *steps.answer("2", "1"), *steps.submit_form(),
                        ], release.acting, deadline=180)
                        assert not browser.page_errors and not browser.dialogs, (browser.page_errors, browser.dialogs)
                        assert [village] in [o.get("value") for o in browser.outcomes], browser.outcomes
                        sent, = release.hq.submissions[start:]
                        root = etree.fromstring(sent.instance)
                        assert (root.findtext("{*}farmer_name"), root.findtext("{*}village")) == (district, "shared")
                        evidence("filtered-village-" + district, {"identity": original, "label": village, "code": "shared"})


def _edit_submission_notice_workbook(unit, app_id, values):
    """Save form submission wording through the HQ Bulk App Translations page."""
    import io

    from corehq.apps.translations.app_translations.utils import get_form_sheet_name
    from django.core.files.uploadedfile import SimpleUploadedFile
    from django.test.client import BOUNDARY, MULTIPART_CONTENT, encode_multipart
    from django.urls import resolve, reverse
    from openpyxl import load_workbook

    from proof.hq import operations, requests

    def download():
        path = reverse("download_bulk_app_translations", args=[unit.domain, app_id])
        view = resolve(path)
        with requests.held_get(unit, path) as request:
            response = view.func(request, *view.args, **view.kwargs)
            assert response.status_code == 200, response.status_code
            content = b"".join(response.streaming_content) if response.streaming else response.content
        return load_workbook(io.BytesIO(content))

    def notice_cells(workbook):
        form = operations.held_app(unit, app_id).get_module(0).get_form(0)
        sheet = workbook[get_form_sheet_name(form)]
        [row] = [row for row in sheet.iter_rows(min_row=2) if row[0].value == "submit_notification_label"]
        return {cell.value.removeprefix("default_"): row[i]
                for i, cell in enumerate(sheet[1]) if cell.value and cell.value.startswith("default_")}

    workbook = download()
    for language, cell in notice_cells(workbook).items():
        cell.value = values.get(language)
    output = io.BytesIO()
    workbook.save(output)
    path = reverse("upload_bulk_app_translations", args=[unit.domain, app_id])
    body = encode_multipart(
        BOUNDARY, {"bulk_upload_file": SimpleUploadedFile("app-translations.xlsx", output.getvalue())},
    )
    view = resolve(path)
    request = requests.raw_post(unit, path, body, MULTIPART_CONTENT)
    response = view.func(request, *view.args, **view.kwargs)
    assert response.status_code == 302, response.status_code
    form = operations.held_app(unit, app_id).get_module(0).get_form(0)
    assert dict(form.submit_notification_label) == values, requests.messages(request)
    reopened = notice_cells(download())
    assert {lang: cell.value for lang, cell in reopened.items() if cell.value} == values


def test_hq_form_submission_notice_uses_account_language_then_build_default(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq import privileges
    from corehq.apps.users.models import CommCareUser
    from corehq.form_processor.models import CommCareCase

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.bases import _pages

    document = webapps_documents[DOCUMENT]
    notices = {"en": "**Visit recorded.** Thanks for sending it.", "fr": "Visite enregistrée."}
    observed = []
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, base=DOCUMENT, operation=unit.operation, driver=editor_driver)
        _pages.set_languages(author, app_id, ["en", "fr", "es"])
        with unit.operation("service-visits:write-submission-notice", app_id.encode()):
            _edit_submission_notice_workbook(unit, app_id, notices)
        with unit.operation("service-visits:write-generated-override", app_id.encode()):
            ops.upload_commcare_translation(unit, app_id, "forms.m0f0.submit_notification_label",
                                            "Catalog-only text.", language="en")
        original = _identity(unit, app_id)
        def observe_receipts(release, *expected_receipts):
            for language, expected in expected_receipts:
                with release.run(f"visit-notice-{language}"):
                    before = len(release.hq.submissions)
                    with unit.committing(), release.operation("worker-language", language.encode()):
                        worker = CommCareUser.get(release.worker.get_id)
                        worker.language = language
                        worker.save()
                    session = Session(release, editor_driver)
                    run = session._run([
                        *steps.open_app("Service visits"), *steps.choose("Visits"),
                        *steps.click(steps.MENU_ROW, "Registration Form", visible=True, within=steps.WITHIN_MS),
                        *steps.arrive(form=True), *steps.answer("0", "Confirmed visit"), *steps.answer("1", "2"),
                        *steps.answer("2", "1"), *steps.submit_form(), steps.SCREEN,
                    ], webapps_hq.Worker(release.domain, worker), deadline=180)
                    assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
                    assert run.screens[-1]["alerts"] == [expected], run.screens[-1]
                    [answer] = run.answered("submit-all")
                    assert answer.json()["status"] == "success", answer.json()
                    [submission] = release.hq.submissions[before:]
                    root = etree.fromstring(submission.instance)
                    [case_node] = root.xpath("//*[local-name()='case' and *[local-name()='create']]")
                    row = CommCareCase.objects.get_case(case_node.get("case_id"), release.domain)
                    assert (row.type, row.name, row.case_json["work_site"], row.case_json["service_code"]) == (
                        "visit", "Confirmed visit", "south", "reach",
                    )
                    observed.append((language, run.screens[-1]["alerts"]))
        with project.released(formplayer_runner, database=database(), label="notice-hq-authored") as release:
            assert release.doc["modules"][0]["forms"][0]["submit_notification_label"] == notices
            observe_receipts(release, ("fr", "Visite enregistrée."),
                             ("es", "Visit recorded. Thanks for sending it."))

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("submit-notice-reader"):
                credential = operations.seed_api_user(unit, "submit-receipt-reader@example.org", mobile_access=True)

            def read(tag, **options):
                answers = retain.app_reads(author, app_id, credential)
                tables, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, tables, media, registry.base(DOCUMENT), claims="full")
                [result] = retain.run_bundle([{
                    "id": tag, "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}],
                    **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                doc = result["held"][0]["found"]
                return {key: value for key, value in doc.items() if key not in {"fieldParent", "refIndex"}}, result

            original_doc, imported = read("submit-notice-authored")
            assert "unused-translation-keys-removed" in imported["firstPublish"], imported["firstPublish"]
            [uuid] = list(original_doc["forms"])
            assert original_doc["forms"][uuid]["submissionConfirmation"] == {"text": notices["en"]}
            edited = {**notices, "en": "**Visit and service recorded.**"}
            _, changed = read("submit-notice-nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{"kind": "updateForm", "uuid": uuid, "patch": {
                    "submissionConfirmation": {"text": edited["en"]},
                }}],
            })
            application = changed["application"]
            assert application["modules"][0]["forms"][0]["submit_notification_label"] == edited
            with author.step("submit-notice-publish"):
                uploaded = operations.apply_upload(
                    unit, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            assert dict(operations.held_app(unit, app_id).get_module(0).get_form(0).submit_notification_label) == edited
            reopened = ops.builder_save(author, app_id, 0, 0)
            assert not reopened.question_errors(), reopened.question_errors()
            assert _identity(unit, app_id) == original
            assert dict(operations.held_app(unit, app_id).get_module(0).get_form(0).submit_notification_label) == edited
            with project.released(formplayer_runner, database=database(), label="notice-nova-republished") as release:
                observe_receipts(release, ("es", "Visit and service recorded."))

            baseline, _ = read("submit-notice-published")
            later = {**edited, "fr": "Visite enregistrée dans HQ."}
            with unit.operation("service-visits:adjust-submission-notice", app_id.encode()):
                _edit_submission_notice_workbook(unit, app_id, later)
            _, reviewed = read("submit-notice-later-edit", expected=baseline, reviewChanges=True)
            assert reviewed["review"]["kind"] == "changes", reviewed["review"]
            target = reviewed["review"]["target"]
            translations = target["localization"]["translations"]["fra"]
            values = [entry["value"] for key, entry in translations.items() if key.endswith(":submission-confirmation")]
            assert values == [later["fr"]], translations

        _pages.set_languages(author, app_id, ["en", "es"])
        assert dict(operations.held_app(unit, app_id).get_module(0).get_form(0).submit_notification_label) == later
        with project.released(formplayer_runner, database=database(), label="notice-outside-app-languages") as release:
            observe_receipts(release, ("fr", later["fr"]))
        assert _identity(unit, app_id) == original
    evidence("service-visit-form-notices", observed)
