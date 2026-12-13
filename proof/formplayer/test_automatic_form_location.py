"""Web Apps submits the worker's own point, but no automatic fix or Hidden Value copied from it."""

import json
from dataclasses import replace

import pytest
from lxml import etree

from proof.checks.test_hq_side import _created, _landed
from proof.formplayer import hq as formplayer
from proof.formplayer.walk import Walk, load_answer_table
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe import casedata, hqside, publish
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session


def test_formplayer_preserves_all_four_supplied_coordinates_without_an_automatic_fix(
    hq, core_runner, formplayer_runner, formplayer_documents,
):
    document = formplayer_documents["targeted-gps-question"]
    export = document.exports["minimum"]
    with hq_check(export.configuration.hq()) as (unit, _):
        app_id = _created(unit, export)
        refusal, lookups = publish.update(unit, app_id, document.edit.exports["minimum"].update, "D-prime")
        assert _landed(refusal, lookups), (refusal, lookups)
        database = casedata.CaseDatabase(user_id=casedata.USER_ID, username=casedata.USERNAME, user_data=(), cases=())
        with formplayer.serve(unit, None, app_id, runner=formplayer_runner, database=database, label="automatic-location") as served:
            table = load_answer_table()
            table = {**table, "dataTypes": {**table["dataTypes"], "geopoint": ["1.5 2.5 0.0 4.0"]}}
            trace = replace(Walk.of(served, runner=formplayer_runner), answer_table=table).run()
            submitted = [sent for run in trace["runs"] for step in run["steps"] for sent in step.get("submissions", [])]
            assert submitted, trace
            for sent in submitted:
                root = etree.fromstring(sent["instance"].encode())
                [point] = root.xpath("./*[local-name()='place']")
                # This walk sends its answer table directly to Formplayer, including accuracy.
                assert [float(part) for part in point.text.split()] == [1.5, 2.5, 0.0, 4.0]
                [location] = root.xpath("./*[local-name()='meta']/*[local-name()='location']")
                assert location.text is None


@pytest.mark.reader("webapps")
def test_web_apps_submits_the_answer_but_no_automatic_device_fix(
    hq, core_runner, formplayer_runner, editor_driver, formplayer_documents,
):
    """The map supplies only latitude and longitude. Core fills the other two coordinates with zero."""
    from proof.observe import walks
    from proof.webapps import observe

    document = formplayer_documents["targeted-gps-question"]
    with webapps_hq.project(document) as project:
        refusal, lookups = publish.update(
            project.unit, project.app_id, document.edit.exports["minimum"].update, "D-prime",
        )
        assert _landed(refusal, lookups), (refusal, lookups)
        with project.released(formplayer_runner) as release:
            places = observe.derived_places(release, editor_driver)
            trace = Walk.of(release, places=places).run()
            [desktop] = [
                run for run in trace["runs"] if walks.window_of(run["script"]) is None
                and any("answers" in step for step in run["steps"])
            ]
            session = Session(release, editor_driver)
            script, _ = observe.replay(release.doc["name"], [desktop], session.home)
            before = len(release.hq.submissions)
            replay = session.run(script)
            assert not replay.page_errors and not replay.dialogs, replay
            latitude, longitude = json.loads(replay.answered("answer")[-1].body)["answer"]
            [sent] = release.hq.submissions[before:]
            root = etree.fromstring(sent.instance)
            [point] = root.xpath("./*[local-name()='place']")
            assert [float(part) for part in point.text.split()] == [latitude, longitude, 0.0, 0.0]
            [location] = root.xpath("./*[local-name()='meta']/*[local-name()='location']")
            assert location.text is None


def location_registration(title):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(title)
    form.new_question("patient_name", "Patient name", "string")
    form.new_question("capture_at", None, None, calculate="string(/data/meta/location)")
    return form.tostring(xml_declaration=True).decode()


def with_web_apps(config):
    return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})


def app_location_stages(project, driver, evidence):
    """HQ's FormBase.get_auto_gps_capture combines two switches. Keep their individual values through both uploads."""
    from corehq import privileges

    unit, app_id = project.unit, project.app_id
    base = registry.base(project.document.id)
    author = Authoring(unit, {}, base.id, driver, unit.operation)
    ops.upload_form_source(author, app_id, 0, 0, location_registration, "app-location")
    ops.builder_save(author, app_id, 0, 0)
    _pages.save_case_actions(
        author, app_id, 0, 0, name_path="/data/patient_name", updates={"captured_at": "/data/capture_at"}
    )
    # The follow-up has its own setting. Registration depends on the app alone.
    _pages.save_form_attributes(author, app_id, 0, 1, [("auto_gps_capture", "true")], "follow-up location")
    with author.step("app-location-settings"):
        hqside.app_attributes(unit, app_id, {"cloudcare_enabled": True, "auto_gps_capture": True})

    def identities():
        app = operations.held_app(unit, app_id)
        assert app.auto_gps_capture and app.cloudcare_enabled
        assert [form.auto_gps_capture for form in app.get_module(0).forms] == [False, True]
        return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]

    original = identities()
    xmlns = original[0][1][0][1]
    yield "source", xmlns, "Patient name"

    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        with author.step("app-location-reader"):
            credential = operations.seed_api_user(unit, "location@example.invalid", edit_locations=True)

    def read(label, **options):
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, data, media, base, claims="full")
        request = {"id": f"app-location-{label}", "mode": "first-read", "input": source}
        [reading] = retain.run_bundle([{
            **request, **options, "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
        return request, reading

    for stage in ("first", "later"):
        # The same calculation already works when the form requests the fix. Neither read should disclose
        # a new location change. Compare the lists at each revision, since the first publish rewrites other settings.
        with unit.fork():
            with author.step("form-location-only"):
                hqside.app_attributes(unit, app_id, {"auto_gps_capture": False})
            _pages.save_form_attributes(author, app_id, 0, 0, [("auto_gps_capture", "true")], "registration location")
            _, control = read(f"{stage}-form-only")
        request, reading = read(stage)
        assert reading["firstPublish"] == control["firstPublish"]
        assert "connect-app-captures-location" not in reading["firstPublish"]
        doc = reading["held"][0]["found"]
        assert doc["appSettings"]["captureLocation"] is True
        target = {"appId": app_id, "domain": unit.domain}
        label = "Patient name"
        if stage == "later":
            [field] = [item for item in doc["fields"].values() if item["id"] == "patient_name"]
            label = "Name at registration"
            target["mutations"] = [{
                "kind": "updateField", "uuid": field["uuid"], "targetKind": field["kind"],
                "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
            }]
        [edited] = retain.run_bundle([{**request, "emitApplication": target}])
        assert edited["kind"] == "read", edited.get("findings")
        app = edited["application"]
        with author.step(f"publish-app-location-{stage}"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"] and uploaded.response["app_id"] == app_id, uploaded
        assert identities() == original
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and not saved.page_errors and not saved.question_errors(), saved
        assert label in saved.stored_source
        assert identities() == original
        evidence(f"{stage}-review", {"identities": original, "changes": reading["firstPublish"], "label": label})
        yield stage, xmlns, label

    # A later HQ save moves the request to the two forms. The registration
    # calculation still reads the same node. Both individual switches and
    # the cleared app setting must survive the change review and its export.
    _, published = read("republished")
    baseline = {key: value for key, value in published["held"][0]["found"].items()
                if key not in {"fieldParent", "refIndex"}}
    _pages.save_form_attributes(author, app_id, 0, 0, [("auto_gps_capture", "true")], "registration request")
    with author.step("app-location-clear"):
        hqside.app_attributes(unit, app_id, {"auto_gps_capture": False})
    _, incoming = read("later-hq-edit", expected=baseline, reviewChanges=True)
    review = incoming["review"]
    assert review["kind"] == "changes", review
    target = review["target"]
    assert not target["appSettings"].get("captureLocation")
    forms = target["formOrder"][target["moduleOrder"][0]]
    assert [target["forms"][key]["captureLocation"] for key in forms] == [True, True]
    [capture] = [key for key, field in baseline["fields"].items() if field["id"] == "capture_at"]
    assert target["fields"][capture]["calculate"] == baseline["fields"][capture]["calculate"]
    wire = review["application"]
    assert wire["auto_gps_capture"] is False
    assert [form["auto_gps_capture"] for form in wire["modules"][0]["forms"]] == [True, True]
    evidence("later-hq-edit", {"review": review["kind"], "app": False, "forms": forms})


def check_location_submission(instance, xmlns, expected):
    root = etree.fromstring(instance)
    assert etree.QName(root).namespace == xmlns
    assert root.findtext("{*}patient_name") == "Cedar"
    # An absent node gives None. Web Apps must submit both nodes, empty.
    assert root.findtext("{*}meta/{*}location") == expected
    assert root.findtext("{*}capture_at") == expected


@pytest.mark.reader("webapps")
def test_web_apps_submits_empty_app_location_and_hidden_value(
    hq, editor_driver, formplayer_runner, formplayer_documents, evidence,
):
    with webapps_hq.authored_project(formplayer_documents["hq-case-lists"], "A", configure=with_web_apps) as project:
        for stage, xmlns, label in app_location_stages(project, editor_driver, evidence):
            with project.released(formplayer_runner, label=f"app-location-{stage}") as release:
                menu = release.doc["modules"][0]
                run = Session(release, editor_driver).run([
                    *steps.open_app(release.doc["name"]), *steps.choose(menu["name"]["en"]),
                    *steps.choose(menu["forms"][0]["name"]["en"]), *steps.arrive(form=True),
                    steps.SCREEN, *steps.answer("0", "Cedar"), *steps.submit_form(),
                ])
                assert not run.page_errors and not run.dialogs, run
                [response] = run.answered("submit-all")
                assert response.json()["status"] == "success", response.json()
                [received] = release.hq.submissions
                [screen] = run.screens
                evidence(stage, {"screen": screen, "received": received.instance.decode()})
                [question] = screen["form"]["questions"]
                assert question["label"] in (label, f"{label} A response is required for this question.")
                check_location_submission(received.instance, xmlns, "")
