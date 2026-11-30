"""A registration imported, edited and published by Nova on each released client."""

from contextlib import nullcontext

import pytest
from lxml import etree

from proof.editors.test_service_visit_journey import DOCUMENT, EDIT, _identity, database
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
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        original = _identity(unit, app_id)
        with unit.operation("service-visits:nova-edit", DOCUMENT.encode()):
            refused, _ = publish.update(unit, app_id, document.edit.exports["minimum"].update, "service-visit-edit")
            assert refused is None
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
