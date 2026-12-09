"""Where Web Apps lands a worker who registers from a search that found nothing (``no-matches-basic``).

The journey: Patients searches first and inline, with one prompt ``patient_name``; a search that finds nothing
offers the list's one action, "Register patient", whose form names the new case; that list returns to the case
list after the form (``post_form_workflow`` ``case_list``). HQ's build of that return is a stack frame of the menu
and its search, the search's query keyed to the created case (``workflow.py::CaseListFormWorkflow``,
``WorkflowQueryMeta.to_stack_datum``), which Formplayer rebuilds by asking HQ's case fixture for it
(``MenuSessionFactory.rebuildSessionFromFrame``). HQ answers with the created case, and Formplayer still answers the
submission with the case list and no row: ``proof/formplayer/test_search.py`` holds that, and holds the same landing
for the journey made on HQ's own pages (``hq-empty-search``).

Contract: after Submit, the client stands on Patients' case list, which lists no row and still offers "Register
patient", and HQ's receiver holds the case under the name the worker gave. Plausible failures: a landing on the
form, on the home screen or on a list showing the created case, each of which would make Preview's Web Apps landing
(``lib/preview``) a claim about something the worker never sees.
"""

from __future__ import annotations

import pytest
from lxml import etree

from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session

DOCUMENT = "no-matches-basic"
SEARCHED = "Empty search patient"
GIVEN = "Name on the case"
# The form's one question, "Name", by the index the client writes for it.
NAME = "0"


def test_web_apps_lands_on_the_empty_list_after_registering_from_an_empty_search(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    with webapps_hq.project(webapps_documents[DOCUMENT]) as project:
        with project.released(formplayer_runner) as release:
            session = Session(release, editor_driver)
            run = session.run(
                [
                    *steps.open_app(release.doc["name"]),
                    *steps.choose("Patients"),
                    *steps.type_prompt(0, SEARCHED),
                    *steps.run_search(),
                    steps.SCREEN,
                    *steps.click(steps.LIST_ACTION, "Register patient"),
                    *steps.answer(NAME, GIVEN),
                    steps.SCREEN,
                    *steps.submit_and_land(),
                    steps.SCREEN,
                ]
            )
            received = list(session.hq.submissions)
    searched, form, landed = run.screens
    evidence("empty-search-registration", {"searched": searched, "form": form, "landed": landed})
    assert run.page_errors == []
    assert form.get("form", {}).get("title") == "Register patient", form
    case_ns = "{http://commcarehq.org/case/transaction/v2}"
    (receipt,) = received
    (created,) = etree.fromstring(receipt.instance).findall(f"{case_ns}case")
    assert created.findtext(f"{case_ns}create/{case_ns}case_name") == GIVEN
    assert landed.get("form") is None, landed
    assert landed.get("list") is not None, landed
    assert landed["list"].get("rows") == [], landed


@pytest.mark.parametrize("menu_after_register", [False, True], ids=["root", "menu-after-register"])
def test_hq_build_keeps_media_for_registration_after_an_empty_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, menu_after_register,
):
    """The action holds its ordinary files and translated address even when Web Apps shows its label."""
    from dataclasses import replace
    from io import BytesIO
    from zipfile import ZipFile

    from corehq import privileges
    from corehq.form_processor.models import CommCareCase

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.editors import pages, vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.new_app import registration_source
    from proof.observe import casedata

    icon = "jr://file/commcare/image/register-patient.png"
    audio = "jr://file/commcare/audio/register-patient.mp3"
    override = "jr://file/commcare/image/register-patient-translated.png"
    document = webapps_documents["hq-empty-search"]
    database = replace(casedata.document_case_database(document), cases=())
    with webapps_hq.authored_project(document, "A") as project:
        unit = project.unit
        app_id = project.app_id
        author = Authoring(unit, {}, document.id, editor_driver, operation=unit.operation)
        if menu_after_register:
            _pages.new_survey_module(author, app_id, name="Patient guidance")
            ops.upload_form_source(author, app_id, 2, 0, registration_source, "Add a patient guidance question")
            saved = operations.held_app(unit, app_id)
            assert saved.get_module(2).name["en"] == "Patient guidance"
            assert not saved.get_module(2).root_module_id
        for address in (icon, audio, override):
            _pages.attach_media(author, app_id, address)
        _pages.save_menu_media(author, app_id, 0, image=override)
        for attribute, value in (
            ("case_list_form_media_image", icon),
            ("case_list_form_media_audio", audio),
        ):
            with author.step(attribute, value.encode()):
                body, content_type = ops.form_body([(attribute, value)])
                ops.post(author, "edit_module_attr", [app_id, project.module_id(0), attribute],
                         body, content_type, attribute)
        key = "case_list_form.m0.icon"
        _pages.save_ui_translations(author, app_id, {"en": {key: override}})

        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules]

        def walk(stage, question_label):
            saved = operations.held_app(unit, app_id)
            action = saved.get_module(0).case_list_form
            assert action.media_image["en"] == icon and action.media_audio["en"] == audio
            assert saved.translations["en"][key] == override
            with project.released(
                formplayer_runner, database=database, driver=editor_driver,
                saves=((pages.MODULE_SETTINGS, project.module_id(0)),),
            ) as release, release.run(stage):
                with ZipFile(BytesIO(release.archive())) as archive:
                    strings = parse_app_strings(archive.read("en/app_strings.txt").decode())
                    assert strings[key] == override
                    assert strings["case_list_form.m0.audio"] == audio
                    media_suite = etree.fromstring(archive.read("media_suite.xml"))
                    downloads = set(media_suite.xpath(
                        "./media/resource/location[@authority='remote']/text()",
                    ))
                    for address in (icon, audio, override):
                        mapping = saved.multimedia_map[address]
                        filename = address.rsplit("/", 1)[1]
                        assert any(
                            url.endswith(f"/{mapping.multimedia_id}/{filename}")
                            for url in downloads
                        ), (address, downloads)
                name = f"Registration {stage}"
                session = Session(release, editor_driver)
                run = session._run([
                    *steps.open_app(release.doc["name"]), *steps.choose("Patients"),
                    *steps.type_prompt(0, "Missing patient"), *steps.run_search(), steps.SCREEN,
                    *steps.click(steps.LIST_ACTION, "Register patient"), *steps.answer("0", name),
                    steps.SCREEN, *steps.submit_and_land(), steps.SCREEN,
                ], release.acting, deadline=180)
                assert not run.page_errors, run.page_errors
                searched, opened, returned = run.screens
                assert searched["list"]["rows"] == returned["list"]["rows"] == []
                assert "Register patient" in searched["list"]["actions"]
                assert opened["form"]["title"] == "Register patient"
                assert [question["label"] for question in opened["form"]["questions"]] == [
                    f"{question_label} A response is required for this question.",
                ], opened
                submission, = session.hq.submissions
                case_id = etree.fromstring(submission.instance).xpath(
                    "string(//*[local-name()='case']/@case_id)",
                )
                case = CommCareCase.objects.get_case(case_id, unit.domain)
                assert (case.type, case.name) == ("patient", name)
                evidence(f"empty-search-registration-native-media-{stage}", {
                    "action": action.to_json(), "override": strings[key], "case": case_id,
                    "searched": searched, "opened": opened, "returned": returned,
                })

        original = identities()
        registration_id = original[1][1][0][0]
        walk("source", "Name")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("registration-media-reader"):
                credential = operations.seed_api_user(unit, "registration-media@example.invalid", mobile_access=True)

        def read_source(stage):
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                responses = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            files = {row["path"]: (row, payload) for row, payload in media}
            for address in (icon, audio, override):
                row, payload = files[address]
                assert row["status"] == 200 and payload, row
            source = retain.reading_input(responses, data, media, registry.base(document.id), claims="full")
            source["declaration"] = {"runsOnlyOn": None, "splitDatetime": False}
            evidence(f"empty-search-registration-media-{stage}-source", source)
            return source

        request = {"id": "empty-search-registration-media", "mode": "first-read",
                   "input": read_source("hq"), "holds": [{"key": "app", "pointer": "", "value": None}]}
        [brought_in] = retain.run_bundle([request])
        assert brought_in["kind"] == "read", brought_in.get("findings") or brought_in.get("offered")
        blueprint = brought_in["held"][0]["found"]
        [field] = [one for one in blueprint["fields"].values() if one["id"] == "case_name"]
        edited_label = "Name for this patient"
        [edited] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateField", "uuid": field["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": edited_label}]}},
            }],
        }}])
        assert edited["kind"] == "read", edited.get("findings") or edited.get("offered")
        application = edited["application"]
        evidence("empty-search-registration-media-nova-publish", application)
        with author.step("publish-registration-media"):
            updated = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert updated.status == 200 and updated.response["success"], updated
        assert edited_label in ops.builder_save(author, app_id, 1, 0).stored_source
        assert identities() == original
        walk("reopened", edited_label)

        [published] = retain.run_bundle([{**request, "input": read_source("reopened")}])
        assert published["kind"] == "read", published.get("findings") or published.get("offered")
        baseline = {key: val for key, val in published["held"][0]["found"].items()
                    if key not in {"fieldParent", "refIndex"}}
        later_label = "Patient name in the register"
        later = vellum.fresh_open_and_save(editor_driver, unit, app_id, registration_id, edit={
            "way": "builder-model", "path": "/data/case_name", "label": later_label,
        })
        assert later.loaded and later.saved and not later.page_errors, later
        [reviewed] = retain.run_bundle([{
            **request, "input": read_source("later"), "expected": baseline, "reviewChanges": True,
        }])
        assert reviewed["kind"] == "read" and reviewed["review"]["kind"] == "changes", reviewed
        assert reviewed["review"]["target"]["fields"][field["uuid"]]["label"] == {
            "parts": [{"kind": "text", "text": later_label}],
        }
        assert identities() == original
        evidence("empty-search-registration-media-later-review", reviewed["review"])


@pytest.mark.parametrize("read", ["records", "answer"])
def test_web_apps_reopens_search_when_the_worker_visits_the_new_patient(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, read,
):
    from proof.formplayer.test_search import _author_visit_after_registration

    document = webapps_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, read)
        with project.released(formplayer_runner) as release:
            session = Session(release, editor_driver)
            run = session.run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Patients"),
                *steps.type_prompt(0, SEARCHED),
                *steps.run_search(),
                *steps.list_action("Register patient"),
                *steps.answer(NAME, GIVEN),
                *steps.submit_and_land(),
                steps.SCREEN,
                *steps.choose("Visit"),
                steps.SCREEN,
            ])
            received = list(session.hq.submissions)
            queries = [r.url_name for r in session.hq.exchanges
                       if r.url_name in ("remote_search", "app_aware_remote_search", "case_fixture")]
    returned, opened = run.screens
    evidence("registered-patient-followup", {"return": returned, "opened": opened, "queries": queries})
    assert not run.page_errors
    (receipt,) = received
    assert etree.fromstring(receipt.instance).findtext(".//{*}create/{*}case_name") == GIVEN
    assert queries == ["app_aware_remote_search", "case_fixture", "app_aware_remote_search"], queries
    if read == "answer":
        assert opened.get("form") is None, opened
    else:
        form = opened["form"]
        assert form["title"] == "Visit", opened
        (note,) = [question for question in form["questions"] if question["label"] == "Note"]
        assert note["answer"] == "4", note


def test_web_apps_opens_no_visit_where_the_starting_search_lacks_the_new_patient(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """The Web Apps client over the same journey as ``proof/formplayer/test_search.py::
    test_the_visit_after_registration_fails_where_the_starting_search_lacks_the_new_case``: the Search screen starts
    with a name the registered patient does not hold. Contract: choosing Visit runs that search, opens no form and
    shows Formplayer's "Could not select case" to the worker."""
    from proof.formplayer.test_search import STARTING_NAME, _author_visit_after_registration

    document = webapps_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, "records", starting_name=STARTING_NAME)
        with project.released(formplayer_runner) as release:
            session = Session(release, editor_driver)
            run = session.run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Patients"),
                *steps.type_prompt(0, SEARCHED),
                *steps.run_search(),
                *steps.list_action("Register patient"),
                *steps.answer(NAME, GIVEN),
                *steps.submit_and_land(),
                steps.SCREEN,
                *steps.choose("Visit"),
                steps.SCREEN,
            ])
            received = list(session.hq.submissions)
            queries = [r.url_name for r in session.hq.exchanges
                       if r.url_name in ("remote_search", "app_aware_remote_search", "case_fixture")]
    returned, opened = run.screens
    evidence("registered-patient-missing", {"return": returned, "opened": opened, "queries": queries})
    assert not run.page_errors
    (receipt,) = received
    case_id = etree.fromstring(receipt.instance).find(".//{*}case").attrib["case_id"]
    assert queries == ["app_aware_remote_search", "case_fixture", "app_aware_remote_search"], queries
    assert opened.get("form") is None, opened
    assert any(f"Could not select case {case_id}" in alert for alert in opened["alerts"]), opened


def test_web_apps_opens_the_registration_reading_the_search_only_from_the_empty_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """The Web Apps client over ``proof/formplayer/test_search.py::
    test_a_registration_reading_the_search_opens_only_from_the_empty_search``: Register patient starts its Name from
    Patients' Search answer and is listed on its own menu too. Contract: offered from the empty results, the form
    opens with Name holding the answer; chosen from its own menu, it opens no form and the worker sees Formplayer's
    refusal of the read."""
    from proof.formplayer.test_search import _author_registration_reading_the_search

    document = webapps_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_registration_reading_the_search(project, editor_driver, document)
        with project.released(formplayer_runner) as release:
            offered_run = Session(release, editor_driver).run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Patients"),
                *steps.type_prompt(0, SEARCHED),
                *steps.run_search(),
                *steps.list_action("Register patient"),
                steps.SCREEN,
            ])
            direct_run = Session(release, editor_driver).run([
                *steps.open_app(release.doc["name"]),
                *steps.choose("Register patient"),
                *steps.choose("Register patient"),
                steps.SCREEN,
            ])
    (offered,) = offered_run.screens
    (direct,) = direct_run.screens
    evidence("registration-reading-search", {"offered": offered, "direct": direct})
    assert not offered_run.page_errors and not direct_run.page_errors
    form = offered.get("form") or {}
    assert form.get("title") == "Register patient", offered
    assert [question.get("answer") for question in form.get("questions", [])] == [SEARCHED], offered
    assert direct.get("form") is None, direct
    assert any("search-input:results:inline" in alert and "has not been loaded" in alert
               for alert in direct.get("alerts", [])), direct
