"""Two Web Apps widgets retain a conditional Basic worker-record clock write."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.editors import pages, vellum
from proof.editors.test_datetime_external_id import DAY
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_hidden_datetime_day import CASE, PERSON, hidden_day_database, prepare_hidden_day
from proof.formplayer import apps, hq as worker_hq
from proof.formplayer.walk import questions, screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import BASE


def _open_person_visit(web, title):
    screen = web.navigate(["0"])
    for _ in range(3):
        if screen_kind(screen) == "form":
            return screen
        choices = list(map(str, screen["selections"]))
        if screen_kind(screen) == "entities":
            assert [row["id"] for row in screen["entities"]] == [PERSON]
            screen = web.navigate([*choices, PERSON])
        elif screen_kind(screen) == "commands":
            ordinal, = [i for i, command in enumerate(screen["commands"]) if command["displayText"] == title]
            screen = web.navigate([*choices, str(ordinal)])
        else:
            raise AssertionError(screen)
    assert screen_kind(screen) == "form", screen
    return screen


def test_web_apps_split_keeps_a_conditional_worker_calendar_day(
    hq, editor_driver, formplayer_runner, evidence,
):
    from corehq.apps.app_manager.models import ConditionalCaseUpdate
    from corehq.form_processor.models import CommCareCase

    configuration = Configuration(privileges={"CLOUDCARE", "USERCASE"})
    with hq_check(configuration) as (state, _):
        app_id, xmlns = prepare_hidden_day(state, "/data/visit_at")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app = operations.held_app(state, app_id)
        form = app.modules[0].forms[0]
        form.actions.update_case.update = {
            "note": ConditionalCaseUpdate(question_path="/data/note", update_mode="always"),
        }
        form.actions.usercase_update.condition.type = "always"
        form.actions.usercase_update.update = {
            "visits": ConditionalCaseUpdate(question_path="/data/visit_at", update_mode="always"),
        }
        app.save()
        _pages.turn_web_apps_on(author, app_id)

        def show_clock_when_recording(root, _form):
            [bind] = root.xpath("//*[local-name()='bind'][@nodeset='/data/visit_at']")
            bind.set("relevant", "/data/note = 'record'")

        ops.set_form_source(author, app_id, 0, 0, show_clock_when_recording, what="show the clock conditionally")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.question_errors(), saved
        config = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
        assert config.save and config.save.status == 200 and not config.refused, config
        later_review = republish_linked_form(
            author, replace(BASE, configuration=configuration), app_id, 0, 0, "/data/note", "conditional-worker-clock-split",
            capture_source=lambda source: evidence("conditional-worker-clock-source", source),
        )

        current = operations.held_app(state, app_id)
        assert current.cloudcare_enabled and current.modules[0].forms[0].xmlns == xmlns
        title = current.modules[0].forms[0].name["en"]
        with worker_hq.serve(
            state, None, app_id, runner=formplayer_runner, database=hidden_day_database(), label="split-worker-clock",
        ) as served:
            for note in ("record", "skip"):
                with served.run(note):
                    web = apps.web(formplayer_runner, served)
                    screen = _open_person_visit(web, title)
                    session = screen["session_id"]
                    offered = {q["binding"]: q for q in questions(screen["tree"])}
                    clock_fields = {"/data/visit_at_date", "/data/visit_at_time"}
                    assert set(offered) == {"/data/note"}, offered
                    question = offered["/data/note"]
                    assert question["caption"] == "Record the visit for the linked case"
                    answered = web.answer(session, question["ix"], note)
                    shown = {q["binding"]: q for q in questions(answered["tree"])}
                    assert set(shown) == ({"/data/note"} | (clock_fields if note == "record" else set())), shown
                    before = CommCareCase.objects.get_case(served.usercase_id, served.domain).case_json.get("visits")
                    start = len(served.hq.submissions)
                    answers = {question["ix"]: note}
                    if note == "record":
                        answers[shown["/data/visit_at_date"]["ix"]] = DAY
                        answers[shown["/data/visit_at_time"]["ix"]] = "06:24:00"
                    result = web.submit(session, answers)
                    assert result["status"] == "success", result
                    [submitted] = served.hq.submissions[start:]
                    xml = etree.fromstring(submitted.instance)
                    updated = CommCareCase.objects.get_case(PERSON, served.domain)
                    worker = CommCareCase.objects.get_case(served.usercase_id, served.domain)
                    assert updated.case_json["note"] == note
                    assert worker.case_json.get("visits") == (DAY if note == "record" else before)
                    worker_day = xml.xpath(
                        "//*[local-name()='case'][@case_id=$worker]/*[local-name()='update']/*[local-name()='visits']/text()",
                        worker=served.usercase_id,
                    )
                    assert worker_day == ([DAY] if note == "record" else [])
                    evidence(f"split-worker-clock-{note}", {
                        "app": app_id, "visit": PERSON, "note": note, "workerDay": worker_day,
                    })
        later_review()


@pytest.mark.parametrize("identity_key", ["external_id", "hq_user_id"])
def test_open_worker_update_keeps_its_case_after_profile_creates_a_replacement(
    hq, formplayer_runner, evidence, identity_key,
):
    from corehq.apps.app_manager.models import ConditionalCaseUpdate
    from corehq.apps.callcenter.sync_usercase import sync_usercases
    from corehq.apps.hqcase.utils import update_case
    from corehq.form_processor.models import CommCareCase

    configuration = Configuration(privileges={"CLOUDCARE", "USERCASE"})
    with hq_check(configuration) as (state, _):
        app_id, _ = prepare_hidden_day(state, "/data/visit_at")
        author = Authoring(state, {}, BASE.id, operation=state.operation)
        app = operations.held_app(state, app_id)
        form = app.modules[0].forms[0]
        form.actions.update_case.update = {}
        form.actions.usercase_update.condition.type = "always"
        form.actions.usercase_update.update = {
            "worker_note": ConditionalCaseUpdate(question_path="/data/note", update_mode="always"),
        }
        app.save()
        _pages.turn_web_apps_on(author, app_id)
        with worker_hq.serve(
            state, None, app_id, runner=formplayer_runner, database=hidden_day_database(),
            label="opened-worker-profile-change",
        ) as served, served.run(identity_key):
            web = apps.web(formplayer_runner, served)
            opened = _open_person_visit(web, form.name["en"])
            original = served.usercase_id
            with served.unit.committing(), served.operation("rekey-opened-worker-case", b"case-write"):
                update_case(served.domain, original, case_properties={identity_key: "retained-alternate-worker"})
                sync_usercases(served.worker, served.domain, sync_call_center=False)
            current = CommCareCase.objects.get_case_by_external_id(
                served.domain, served.worker.get_id, "commcare-user",
            )
            assert current and current.case_id != original
            answers = {q["binding"]: q for q in questions(opened["tree"])}
            note = "Saved after the worker profile changed"
            response = web.submit(opened["session_id"], {answers["/data/note"]["ix"]: note})
            [submitted] = served.hq.submissions
            payload = etree.fromstring(submitted.instance)
            before_case = CommCareCase.objects.get_case(original, served.domain)
            current_case = CommCareCase.objects.get_case(current.case_id, served.domain)
            evidence("opened-worker-profile-change", {
                "key": identity_key, "response": response, "instance": submitted.instance.decode("utf-8"),
                "original": {"id": original, "properties": dict(before_case.case_json)},
                "replacement": {"id": current.case_id, "properties": dict(current_case.case_json)},
            })
            assert response["status"] == "success", response
            assert before_case.case_json["worker_note"] == note
            assert "worker_note" not in current_case.case_json
            written_ids = payload.xpath(
                "//*[local-name()='case'][./*[local-name()='update']/*[local-name()='worker_note']]/@case_id",
            )
            assert written_ids == [original]
