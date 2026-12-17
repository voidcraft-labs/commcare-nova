"""Formplayer submits a case opening date and reads the case on a later route."""

import json
from datetime import datetime, timezone
from typing import NamedTuple

import pytest
from lxml import etree

from proof.editors import vellum
from proof.editors.test_case_date_writers import HOUSEHOLD, SEED, _households
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_save_to_case_type_expression import CASE, _publish_one_form_app, opened_date_source
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_local_archive import _first_form
from proof.formplayer.walk import questions, screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.case_lists import _column
from proof.matrix.bases.hq_case_management import BASE, _source
from proof.observe.casedata import CaseDatabase
from proof.observe.hqside import _patched


@pytest.mark.parametrize(("value", "opened"), [
    pytest.param("2024-02-29", datetime(2024, 2, 29, tzinfo=timezone.utc), id="day"),
    pytest.param("2024-02-29T00:10:15+05:30", datetime(2024, 2, 28, 18, 40, 15, tzinfo=timezone.utc),
                 id="server-accepts-instant"),
    pytest.param("invalid", None, id="invalid"),
])
def test_formplayer_and_hq_handle_an_opened_date_write(
    hq, formplayer_runner, editor_driver, evidence, value, opened,
):
    from corehq.form_processor.models import CommCareCase

    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, _):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, opened_date_source(form.xmlns), "write the opening date")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal)
        database = CaseDatabase("opened-date-worker", "opened-date-worker", (), ())
        with formplayer.serve(
            state, None, app_id, runner=formplayer_runner, database=database, label="opened-date-write",
        ) as served:
            with served.run("opened-date-write"):
                web = apps.web(formplayer_runner, served)
                screen = _first_form(web)
                [question] = [node for node in screen["tree"] if node["type"] == "question"]
                answer = web.answer(screen["session_id"], question["ix"], value)
                assert answer["status"] == "accepted", answer
                result = web.submit(screen["session_id"], {question["ix"]: value})
                submissions = [item.instance for item in served.hq.submissions]
                observed = {"given": value, "result": result,
                            "submissions": [body.decode() for body in submissions],
                            "receiver": [entry.status for entry in served.hq.exchanges
                                         if entry.url_name == "receiver_post_with_app_id"]}
                evidence("opened-date-result", observed)
                if opened is None:
                    assert result["status"] == "error", observed
                    assert observed["receiver"] == [422], observed
                    assert "Field: opened_on" in result["notification"]["message"], observed
                    return
                [instance] = submissions
                [block] = etree.fromstring(instance).findall(f".//{{{CASE}}}case")
                assert block.findtext(f"{{{CASE}}}update/{{{CASE}}}date_opened") == value
                case = CommCareCase.objects.get_case(block.get("case_id"), served.domain)
                assert case.opened_on.replace(tzinfo=timezone.utc) == opened, observed
                assert case.closed and case.case_json["note"] == "Recorded date"
                assert result["status"] == "success" and observed["receiver"] == [201], observed


@pytest.mark.parametrize(("value", "escapes_calendar"), [
    pytest.param("2024-02-29", False, id="calendar-day"),
    pytest.param("2024-02-29T00:10:15+05:30", True, id="offset-instant"),
])
def test_submitted_opened_date_is_read_only_when_a_later_form_needs_the_case(
    hq, formplayer_runner, editor_driver, evidence, value, escapes_calendar,
):
    from corehq.form_processor.models import CommCareCase

    from proof.editors.test_hq_own_registration_alert import _hq

    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, _):
        app_id = _publish_one_form_app(state)
        first = operations.held_app(state, app_id).modules[0].forms[0]
        source = opened_date_source(first.xmlns).replace("<close/>", "", 1)
        _patched(state, app_id, first.unique_id, source, "update the opening date on an open case")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, first.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal)
        _hq(state, "new_module", app_id, data=[
            ("name", "Visit records"), ("module_type", "case"), ("case_type", "visit"),
        ])
        menu = operations.held_app(state, app_id).modules[1]
        registration, followup = menu.forms
        assert followup.requires == "case"
        _hq(state, "delete_form", app_id, menu.unique_id, registration.unique_id, data=[])
        _hq(
            state, "edit_module_detail_screens", app_id, menu.unique_id,
            data=[("type", json.dumps("case")), ("short", json.dumps([
                {"header": {"en": "Name"}, "model": "case", "field": "name", "format": "plain"},
            ]))],
        )
        saved_followup = vellum.fresh_open_and_save(editor_driver, state, app_id, followup.unique_id)
        assert saved_followup.loaded and saved_followup.saved, (
            saved_followup.load_error, saved_followup.save_refusal,
        )
        database = CaseDatabase("opened-date-worker", "opened-date-worker", (), ())
        with formplayer.serve(
            state, None, app_id, runner=formplayer_runner, database=database, label="open-date-next-form",
        ) as served:
            with served.run("open-date-next-form"):
                web = apps.web(formplayer_runner, served)
                first_screen = _first_form(web)
                [question] = [node for node in first_screen["tree"] if node["type"] == "question"]
                result = web.submit(first_screen["session_id"], {question["ix"]: value})
                assert result["status"] == "success", result
                [submission] = [item.instance for item in served.hq.submissions]
                [block] = etree.fromstring(submission).findall(f".//{{{CASE}}}case")
                case_id = block.get("case_id")
                case = CommCareCase.objects.get_case(case_id, served.domain)
                assert case.case_json["note"] == "Recorded date" and not case.closed

                selections = ["1"]
                reads = []
                observed = {"given": value, "submit": result, "laterReads": reads}
                for _ in range(3):
                    response = web.navigate(selections)
                    reads.append({"selections": list(selections), "response": response})
                    evidence("opened-case-later-read", observed)
                    kind = screen_kind(response)
                    if kind == "entities":
                        assert any(row["id"] == case_id for row in response["entities"]), observed
                        selections.append(case_id)
                    elif kind == "commands":
                        selections.append("0")
                    else:
                        break
                if escapes_calendar:
                    assert screen_kind(response) == "notification", observed
                    assert "IAnswerData" in response["exception"], observed
                else:
                    assert screen_kind(response) == "form", observed


class Visit(NamedTuple):
    position: int
    field: str
    answers: dict[str, int | str]
    day: str


VISITS = (
    Visit(1, "members", {"members": 2024}, "2024-01-01"),
    Visit(2, "visit_note", {"visited": 37, "visit_note": "2024-02-29"}, "2024-02-29"),
)


def _compare_visits(editor_driver, walk):
    """The changed prompt distinguishes the published release from the original on both workers."""
    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, "household-opening-dates", editor_driver, state.operation)
        app_id = _households(
            author, _source(("members", "Members", "int")),
            _source(("visited", "Visit number", "int"), ("visit_note", "Visit note", "string")),
        )
        _pages.turn_web_apps_on(author, app_id)
        _pages.save_case_list(author, app_id, 0, columns=[
            _pages.column("name", "Name"), _column("date_opened", "Opened", format="date", date_format="%Y-%m-%d"),
        ])
        registry.named_change("save_to_case_date_opened_from_a_number_and_text")(author, app_id)
        for position in (1, 2):
            saved = ops.builder_save(author, app_id, 0, position)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
        source = walk(state, app_id, "source", "Visit note")
        label = "Opening day as reported"
        republish_linked_form(
            author, BASE, app_id, 0, 2, "/data/visit_note", "household-opening-dates",
            first_edit=(label, {"label": {"parts": [{"kind": "text", "text": label}]}}),
        )
        published = walk(state, app_id, "published", label)
        assert published == source


def _check_opening_date(instance, visit, opened):
    root = etree.fromstring(instance)
    for name, value in visit.answers.items():
        assert root.findtext(f"{{*}}{name}") == str(value), instance
    updates = [
        (case.get("case_id"), leaf.text) for case in root.iter(f"{{{CASE}}}case")
        for leaf in case.findall(f"{{{CASE}}}update/{{{CASE}}}date_opened")
    ]
    assert updates == [(HOUSEHOLD, str(visit.answers[visit.field]))], instance
    assert opened == f"{visit.day}T00:00:00+00:00", (instance, opened)


def _submit_visit(served, visit, label, name, evidence):
    from corehq.form_processor.models import CommCareCase

    position, field, answers, day = visit
    web = apps.web(served.runner, served)
    menu = web.navigate(["0"])
    assert screen_kind(menu) == "commands", menu
    route = [*menu["selections"], str(position)]
    listing = web.navigate(route)
    assert screen_kind(listing) == "entities" and [row["id"] for row in listing["entities"]] == [HOUSEHOLD], listing
    form = web.navigate([*listing["selections"], HOUSEHOLD])
    assert screen_kind(form) == "form", form
    fields = {node.get("binding"): node for node in questions(form["tree"])}
    writer = fields[f"/data/{field}"]
    assert writer["datatype"] == ("int" if field == "members" else "str"), writer
    if field == "visit_note":
        assert writer["caption"] == label, writer
    before = len(served.hq.submissions)
    reply = web.submit(form["session_id"], {fields[f"/data/{key}"]["ix"]: value for key, value in answers.items()})
    assert reply["status"] == "success", reply
    [submission] = served.hq.submissions[before:]
    household = CommCareCase.objects.get_case(HOUSEHOLD, served.domain)
    opened = household.opened_on.replace(tzinfo=timezone.utc).isoformat()
    assert not household.closed
    _check_opening_date(submission.instance, visit, opened)

    later = web.navigate(route)
    observed = {"submit": reply, "sent": submission.instance.decode(), "opened": opened, "later": later}
    visible = later
    if field == "members":
        # Core's local date parser needs a full day. A fresh restore carries the day HQ parsed from the year.
        assert screen_kind(later) == "notification" and "IAnswerData" in later["exception"], observed
        visible = apps.web(served.runner, served).navigate(route)
        observed["restored"] = visible
    evidence(name, observed)
    assert screen_kind(visible) == "entities", observed
    [row] = visible["entities"]
    assert row["id"] == HOUSEHOLD and row["data"][visible["headers"].index("Opened")] == day, observed
    return reply["status"], opened, screen_kind(later)


def test_formplayer_preserves_number_and_text_opening_dates(hq, editor_driver, formplayer_runner, evidence):
    """HQ accepts a year. Formplayer needs a full day when the worker next opens the case list."""
    def walk(state, app_id, stage, label):
        outcomes = {}
        with formplayer.serve(state, None, app_id, database=SEED, runner=formplayer_runner, label=stage) as served:
            for visit in VISITS:
                name = f"{stage}-{visit.field}"
                with served.run(name):
                    outcomes[visit.field] = _submit_visit(served, visit, label, name, evidence)
        return outcomes

    _compare_visits(editor_driver, walk)
