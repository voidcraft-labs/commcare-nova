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
    write_evidence(f"android-stale-choice-{control}", {"source": source, "worker": observed})
