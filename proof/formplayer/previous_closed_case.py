"""Ticket workflows served to Web Apps and Android.

workflow.py::EndOfFormNavigationWorkflow._get_static_stack_frame removes
the form command for Previous. Both forms require the same ticket, so HQ
leaves its ID in the frame even when that form closes it. The list has no
author filter. entries.py::EntriesHelper._get_nodeset_xpath still requires
an open case. When two menus list their forms on Home, the same ID
remains without a menu command. Another workflow links to a survey, then to another
survey whose named ticket choice uses the same list.
"""

import json
from contextlib import contextmanager

from lxml import etree

from proof.editors.test_advanced_index_identifier import _worker_case, _worker_database
from proof.formplayer.hq import serve
from proof.formplayer.test_form_link_unhanded_create import CASE_NS, SESSION, _frame
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source, new_advanced_module

APP = "Ticket review"
MENU = "Ticket tasks"
CLOSE = "Close ticket"
INSPECT = "Inspect ticket"
REPORTS = "Reports"
REPORT = "Shift report"
REVIEW = "Ticket review note"
FIRST = "ticket-a"
OTHER = "ticket-b"


def _link_reports(author, app_id, *, register_report=False):
    """Both closes link to Report then Review. Inspect links straight to Review on an open ticket."""
    from corehq.apps.app_manager.models import (
        AdvancedOpenCaseAction, ConditionalCaseUpdate, FormActionCondition, LoadUpdateAction,
    )

    new_advanced_module(author, app_id, REPORTS)
    _pages.new_form(author, app_id, 1)
    for index, (name, field) in enumerate(((REPORT, "report"), (REVIEW, "review"))):
        _pages.save_form_attributes(author, app_id, 1, index, [
            ("name", name), ("post_form_workflow", "default"),
        ], name)
        ops.upload_form_source(author, app_id, 1, index, _source((field, name, "string")), field)

    def configure(app):
        tasks, reports = app.get_modules()
        reports.case_type = "report"
        if register_report:
            actions = reports.get_form(0).actions
            actions.load_update_cases = [LoadUpdateAction(
                case_tag="visit", case_type="ticket", details_module=tasks.unique_id,
            )]
            actions.open_cases = [AdvancedOpenCaseAction(
                case_tag="new_report", case_type="report", open_condition=FormActionCondition(type="always"),
                name_update=ConditionalCaseUpdate(question_path="/data/report", update_mode="always"),
            )]
        reports.get_form(1).actions.load_update_cases = [LoadUpdateAction(
            case_tag="subject", case_type="ticket", details_module=tasks.unique_id,
            case_properties={"review": ConditionalCaseUpdate(question_path="/data/review")},
        )]

    _pages.change_app_model(author, app_id, "choose a ticket for the review", configure)
    reports = operations.held_app(author.state, app_id).get_module(1)
    # workflow.py::_get_datums_matched_to_manual_values keeps this expression in the frame.
    # As in formLinkCarriedCaseGuards, the ticket must be on the device, but may be closed.
    copied = f"string({SESSION}case_id)"
    held = f"count(instance('casedb')/casedb/case[@case_id = {copied} and @case_type = 'ticket']) > 0"
    # HQ pushes in link order, so the last link opens first.
    for source, targets in enumerate(((1, 0), (1,), (1, 0))):
        pairs = [("post_form_workflow", "form"), ("post_form_workflow_fallback", "default")]
        for index in targets:
            manual = source == 2 and index == 1
            datums = [{"name": "case_id_subject", "xpath": copied}] if manual else []
            pairs.extend([
                ("form_links_xpath_expressions", held if manual else ""),
                ("form_links_form_ids", f"{reports.unique_id}.{reports.get_form(index).unique_id}"),
                ("datums_json", json.dumps(datums)),
            ])
        _pages.save_form_attributes(author, app_id, 0, source, pairs, "link to reports")

    suite = etree.fromstring(operations.held_app(author.state, app_id).create_suite())
    review, report = suite.xpath("./entry[command/@id='m0-f0']/stack/create")
    [direct] = suite.xpath("./entry[command/@id='m0-f1']/stack/create")
    assigned, intervening = suite.xpath("./entry[command/@id='m0-f2']/stack/create")
    assert not any(frame.get("if") for frame in (review, report, direct, intervening))
    assert assigned.get("if") == held, etree.tostring(assigned)
    for frame, value in ((review, SESSION + "case_id"), (direct, SESSION + "case_id"), (assigned, copied)):
        assert [(item.tag, item.get("id"), item.get("value")) for item in frame] == [
            ("command", None, "'m1'"), ("command", None, "'m1-f1'"), ("datum", "case_id_subject", value),
        ], etree.tostring(frame)
    for frame in (report, intervening):
        expected = ["'m1'", "'m1-f0'"]
        if register_report:
            expected.extend([SESSION + "case_id", "uuid()"])
        assert [item.get("value") for item in frame] == expected, etree.tostring(frame)
    assert not suite.xpath("./entry[command/@id='m1-f0']/stack/*")


@contextmanager
def tickets(runner=None, *, link_reports=False, on_home=False, register_report=False):
    database = _worker_database(
        _worker_case(FIRST, "ticket", "Ticket A"), _worker_case(OTHER, "ticket", "Ticket B"),
    )
    privileges = {"CLOUDCARE", "FORM_LINK_WORKFLOW"} if link_reports else {"CLOUDCARE"}
    with hq_check(Configuration(privileges=privileges)) as (state, _):
        author = Authoring(state, {}, "previous-closed-case", operation=state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, APP)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_case_module(author, app_id, name=MENU, case_type="ticket")
        _pages.delete_form(author, app_id, 0, 0)  # Remove Registration so every form chooses a ticket.
        forms = [(0, 0, CLOSE, "previous_screen")]
        if on_home:
            _pages.new_case_module(author, app_id, name="Inspections", case_type="ticket")
            _pages.delete_form(author, app_id, 1, 0)
            for menu in (0, 1):
                _pages.save_module_attributes(author, app_id, menu, [("put_in_root", "true")], "show forms on Home")
            forms.append((1, 0, INSPECT, "default"))
        else:
            _pages.new_form(author, app_id, 0, case_action="update")
            forms.append((0, 1, INSPECT, "module"))
        if link_reports:
            _pages.new_form(author, app_id, 0, case_action="update")
            forms.append((0, 2, "Close and assign review", "default"))
        for menu, index, name, workflow in forms:
            _pages.save_form_attributes(author, app_id, menu, index, [
                ("name", name), ("post_form_workflow", workflow),
            ], name)
            ops.upload_form_source(author, app_id, menu, index, _source(("note", "Ticket note", "string")), name)
            _pages.save_case_actions(author, app_id, menu, index, updates={"note": "/data/note"})

        def close(actions):
            actions["close_case"]["condition"] = {"type": "always"}

        _pages.save_case_management(author, app_id, 0, 0, change=close, what="always close the ticket")
        if link_reports:
            _pages.save_case_management(author, app_id, 0, 2, change=close, what="close before assigning review")
            _link_reports(author, app_id, register_report=register_report)
        elif on_home:
            # WorkflowHelper.get_frame_children puts the shared choice before the form command.
            suite = etree.fromstring(operations.held_app(state, app_id).create_suite())
            [previous] = suite.xpath("./entry[command/@id='m0-f0']/stack/create")
            assert [(item.tag, item.get("id"), item.get("value")) for item in previous] == [
                ("datum", "case_id", SESSION + "case_id"),
            ], etree.tostring(previous)
            [choice] = suite.xpath("./entry[command/@id='m1-f0']/session/datum[@nodeset]")
            assert choice.get("id") == "case_id" and choice.get("autoselect") != "true", etree.tostring(choice)
        else:
            assert _frame(state, app_id, "m0-f0") == [("case_id", SESSION + "case_id")]
        with serve(state, None, app_id, runner=runner, database=database) as release:
            yield release


def written_note(xml, ticket, *, closed, field="note"):
    root = etree.fromstring(xml)
    [case] = root.iter(f"{CASE_NS}case")
    assert case.get("case_id") == ticket, xml
    assert (case.find(f"{CASE_NS}close") is not None) == closed, xml
    note = case.findtext(f"{CASE_NS}update/{CASE_NS}{field}")
    assert note and note == root.findtext("{*}" + field), xml
    return note


def written_report(xml):
    root = etree.fromstring(xml)
    assert not list(root.iter(f"{CASE_NS}case")), xml
    return root.findtext("{*}report")


def registered_report(xml):
    root = etree.fromstring(xml)
    [case] = [row for row in root.iter(f"{CASE_NS}case") if row.find(f"{CASE_NS}create") is not None]
    create = case.find(f"{CASE_NS}create")
    assert create.findtext(f"{CASE_NS}case_type") == "report", xml
    name = root.findtext("{*}report")
    assert name and create.findtext(f"{CASE_NS}case_name") == name, xml
    return case.get("case_id"), name
