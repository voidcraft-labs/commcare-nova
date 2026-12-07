"""A saved choice code is cast at the worker's question and visibility boundary."""

from contextlib import contextmanager

import pytest
from lxml import etree

from proof.editors import vellum
from proof.editors.conftest import write_evidence
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.walk import questions, screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe import casedata


DATABASE = casedata.CaseDatabase(
    user_id=casedata.USER_ID, username=casedata.USERNAME, user_data=(), cases=(),
)


@contextmanager
def _choice_app(editor_driver, control, starting, visible):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    def source(title):
        xform = XFormBuilder(title)
        xform.new_question("status", "Status", control, choices={"current": "Current", "other": "Other"})
        xform.new_question("note", "Review note", "string")
        return xform.tostring(xml_declaration=True).decode()

    with hq_check(Configuration(privileges={"CLOUDCARE"})) as (state, _):
        author = Authoring(state, {}, "hq-new-app", driver=editor_driver, operation=state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Case status review")
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Review")
        ops.upload_form_source(author, app_id, 0, 0, source, "status-start")
        def configure(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            namespace = etree.QName(model).namespace
            if not visible:
                etree.SubElement(model, f"{{{namespace}}}bind", nodeset="/data/status", relevant="false()")
            etree.SubElement(model, f"{{{namespace}}}setvalue", {
                "event": "xforms-ready", "ref": "/data/status", "value": f"'{starting}'",
            })
        ops.set_form_source(author, app_id, 0, 0, configure, what="choice starting value")
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        write_evidence("choice-start-saved-form", saved.stored_source)
        [default] = etree.fromstring(saved.stored_source.encode()).xpath(
            "//*[local-name()='setvalue' and @ref='/data/status']",
        )
        assert default.get("value") == f"'{starting}'"
        yield state, app_id, saved.stored_source


def _worker_form(web):
    screen = web.navigate(["0"])
    if screen_kind(screen) == "commands":
        assert len(screen["commands"]) == 1, screen
        screen = web.navigate([*map(str, screen["selections"]), "0"])
    return screen


@pytest.mark.parametrize(
    "control,starting,answer", [("select1", "retired", 1), ("select", "current retired", [1])],
)
@pytest.mark.parametrize("mode", ["visible-stale", "hidden-stale", "current"])
def test_web_apps_casts_only_the_visible_choice_answer(
    hq, editor_driver, formplayer_runner, mode, control, starting, answer,
):
    current = "current" if mode == "current" else starting
    with _choice_app(editor_driver, control, current, mode != "hidden-stale") as (state, app_id, source):
        with formplayer.serve(state, None, app_id, runner=formplayer_runner, database=DATABASE) as served:
            with served.run("choice-start"):
                web = apps.web(formplayer_runner, served)
                screen = _worker_form(web)
                if mode == "visible-stale":
                    assert screen_kind(screen) == "notification" and screen.get("status") == "error", screen
                    assert "value retired could not be loaded into question" in screen["exception"], screen
                else:
                    assert screen_kind(screen) == "form", screen
                    fields = {field["binding"]: field for field in questions(screen["tree"])}
                    if mode == "current":
                        assert fields["/data/status"]["answer"] == answer
                    else:
                        assert "/data/status" not in fields
                    before = len(served.hq.submissions)
                    reply = web.submit(screen["session_id"], {fields["/data/note"]["ix"]: "Reviewed"})
                    assert reply["status"] == "success", reply
                    submission, = served.hq.submissions[before:]
                    payload = etree.fromstring(submission.instance)
                    assert payload.xpath("string(./*[local-name()='note'])") == "Reviewed"
                    assert payload.xpath("string(./*[local-name()='status'])") == (
                        "current" if mode == "current" else ""
                    )
                write_evidence(f"choice-start-{control}-{mode}", {"source": source, "screen": screen})


@pytest.mark.reader("android")
@pytest.mark.parametrize("control,starting,unattended", [
    ("select1", "retired", ""), ("select", "current retired", "current"),
])
@pytest.mark.parametrize("replace", [False, True], ids=["untouched", "replacement"])
def test_android_can_replace_a_stale_starting_choice(hq, editor_driver, control, starting, unattended, replace):
    from proof.android import observe
    from proof.android.test_form_reads import _app, _completed_walk

    with _choice_app(editor_driver, control, starting, True) as (state, app_id, source):
        with formplayer.serve(state, None, app_id, database=DATABASE, platforms={"android"}) as served:
            archive = observe.release_archive(served)
            observed, sent = _app(served, archive, f"stale-choice-{control}", commands=["m0-f0"], views=True,
                                  questions={"/data/status": ["2"] if replace else [],
                                             "/data/note": ["Reviewed"]})
    _completed_walk(observed, "m0-f0")
    [submission] = sent
    payload = etree.fromstring(submission)
    expected = "other" if replace else unattended
    assert payload.xpath("string(./*[local-name()='status'])") == expected
    assert payload.xpath("string(./*[local-name()='note'])") == "Reviewed"
    write_evidence(f"android-stale-choice-{control}-{replace}", {"source": source, "worker": observed, "sent": submission.decode()})


@pytest.mark.parametrize(("platform", "control"), [
    ("web-apps", "select1"), ("web-apps", "select"),
    pytest.param("android", "select1", marks=pytest.mark.reader("android")),
    pytest.param("android", "select", marks=pytest.mark.reader("android")),
])
def test_case_loaded_choice_keeps_the_case_and_survives_republishing(
    hq, editor_driver, formplayer_runner, platform, control,
):
    from dataclasses import replace

    from corehq.apps.app_manager.models import PreloadAction
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase

    from proof.android import observe
    from proof.android.test_form_reads import _app, _completed_walk
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.bases.new_app import BASE

    key = "choice-starting-patient"
    starting = "retired" if control == "select1" else "current retired"
    stamp = "2025-12-01T08:00:00.000Z"
    database = replace(DATABASE, cases=(casedata.CaseRecord(
        key, "patient", "Retained patient", DATABASE.user_id, stamp, stamp, None,
        (("stage", starting), ("untouched", "original")),
    ),))

    def source(title):
        xform = XFormBuilder(title)
        xform.new_question("status", "Status", control, choices={"current": "Current", "other": "Other"})
        xform.new_question("note", "Review note", "string")
        return xform.tostring(xml_declaration=True).decode()

    def hide(root, _form):
        [model] = root.xpath("//*[local-name()='model']")
        ns = etree.QName(model).namespace
        etree.SubElement(model, f"{{{ns}}}bind", nodeset="/data/status", relevant="false()")

    def add_preload(app):
        app.get_module(0).get_form(0).actions.case_preload = PreloadAction(preload={"/data/status": "stage"})

    configuration = Configuration(privileges={"CLOUDCARE"})
    base = replace(BASE, configuration=configuration)
    with hq_check(configuration) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Patient status review")
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_case_module(author, app_id, name="Patients", case_type="patient")
        _pages.delete_form(author, app_id, 0, 0)
        ops.upload_form_source(author, app_id, 0, 0, source, "patient-status")
        if platform == "web-apps":
            ops.set_form_source(author, app_id, 0, 0, hide, what="hide the stored status")
        _pages.save_case_actions(author, app_id, 0, 0, updates={"review_note": "/data/note"})
        _pages.change_app_model(author, app_id, "load the patient status", add_preload)
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        later_review = None
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    author, base, app_id, 0, 0, "/data/note", f"case-loaded-choice-{platform}-{control}",
                    capture_source=lambda held: write_evidence(f"case-loaded-choice-{platform}-{control}-source", held),
                )
            note = f"Reviewed on {phase}"
            kept = {"stage": starting, "untouched": "original", "review_note": note}
            if platform == "web-apps":
                with formplayer.serve(state, None, app_id, runner=formplayer_runner, database=database,
                                      label=phase) as served, served.run(phase):
                    web = apps.web(formplayer_runner, served)
                    screen = web.navigate(["0"])
                    if screen_kind(screen) == "commands":
                        screen = web.navigate([*map(str, screen["selections"]), "0"])
                    assert screen_kind(screen) == "entities", screen
                    screen = web.navigate([*map(str, screen["selections"]), key])
                    if screen_kind(screen) == "commands":
                        assert len(screen["commands"]) == 1, screen
                        screen = web.navigate([*map(str, screen["selections"]), "0"])
                    assert screen_kind(screen) == "form", screen
                    [question] = list(questions(screen["tree"]))
                    assert question["binding"] == "/data/note"
                    expected_label = "Review note" if phase == "source" else "Record the visit for the linked case"
                    assert question["caption"] == expected_label, screen
                    result = web.submit(screen["session_id"], {question["ix"]: note})
                    assert result["status"] == "success", result
                    [submitted] = served.hq.submissions
                    instance = etree.fromstring(submitted.instance)
                    assert instance.findtext("{*}status") in ("", None)
                    received = CommCareCase.objects.get_case(key, state.domain)
                    assert received.case_json == kept
                    write_evidence(f"case-loaded-choice-{platform}-{control}-{phase}-worker", {
                        "screen": screen, "sent": submitted.instance.decode(), "case": received.case_json,
                    })
            else:
                with formplayer.serve(state, None, app_id, database=database,
                                      platforms={"android"}, label=phase) as served:
                    stored = []
                    worker, sent = _app(
                        served, observe.release_archive(served), phase, commands=["m0-f0"], views=True,
                        questions={"/data/status": ["2"], "/data/note": [note]}, stored=stored,
                    )
                _completed_walk(worker, "m0-f0")
                [submission] = sent
                assert etree.fromstring(submission).findtext("{*}status") == "other"
                [received] = stored
                assert "raised" not in received and received["form"]["normal"], received
                assert received["cases"][key]["properties"] == kept, received
                write_evidence(f"case-loaded-choice-{platform}-{control}-{phase}-worker", {
                    "worker": worker, "sent": submission.decode(), "server": received,
                })
        assert later_review is not None
        later_review()
