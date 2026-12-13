"""One ordinary case-first menu, served to Web Apps and Android.

workflow.py::EndOfFormNavigationWorkflow._get_static_stack_frame removes
the form command for Previous. Both forms require the same ticket, so HQ
leaves its ID in the frame even when that form closes it. The list has no
author filter. entries.py::EntriesHelper._get_nodeset_xpath still requires
an open case. A second workflow links to a survey, then to another
survey whose named ticket choice uses the same list.
"""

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


def _link_reports(author, app_id):
    """Close links to Report then Review. Inspect links straight to Review on an open ticket."""
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, LoadUpdateAction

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
        reports.get_form(1).actions.load_update_cases = [LoadUpdateAction(
            case_tag="subject", case_type="ticket", details_module=tasks.unique_id,
            case_properties={"review": ConditionalCaseUpdate(question_path="/data/review")},
        )]

    _pages.change_app_model(author, app_id, "choose a ticket for the review", configure)
    reports = operations.held_app(author.state, app_id).get_module(1)
    # HQ pushes in link order, so the last link opens first.
    for source, targets in enumerate(((1, 0), (1,))):
        pairs = [("post_form_workflow", "form"), ("post_form_workflow_fallback", "default")]
        for index in targets:
            pairs.extend([
                ("form_links_xpath_expressions", ""),
                ("form_links_form_ids", f"{reports.unique_id}.{reports.get_form(index).unique_id}"),
                ("datums_json", "[]"),
            ])
        _pages.save_form_attributes(author, app_id, 0, source, pairs, "link to reports")

    suite = etree.fromstring(operations.held_app(author.state, app_id).create_suite())
    review, report = suite.xpath("./entry[command/@id='m0-f0']/stack/create")
    [direct] = suite.xpath("./entry[command/@id='m0-f1']/stack/create")
    assert not any(frame.get("if") for frame in (review, report, direct))
    for frame in (review, direct):
        assert [(item.tag, item.get("id"), item.get("value")) for item in frame] == [
            ("command", None, "'m1'"), ("command", None, "'m1-f1'"), ("datum", "case_id_subject", SESSION + "case_id"),
        ], etree.tostring(frame)
    assert [item.get("value") for item in report] == ["'m1'", "'m1-f0'"]
    assert not suite.xpath("./entry[command/@id='m1-f0']/stack/*")


@contextmanager
def tickets(runner=None, *, link_reports=False):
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
        _pages.delete_form(author, app_id, 0, 0)  # Remove Registration so both forms choose a ticket.
        _pages.new_form(author, app_id, 0, case_action="update")
        for index, (name, workflow) in enumerate(((CLOSE, "previous_screen"), (INSPECT, "module"))):
            _pages.save_form_attributes(author, app_id, 0, index, [
                ("name", name), ("post_form_workflow", workflow),
            ], name)
            ops.upload_form_source(author, app_id, 0, index, _source(("note", "Ticket note", "string")), name)
            _pages.save_case_actions(author, app_id, 0, index, updates={"note": "/data/note"})

        def close(actions):
            actions["close_case"]["condition"] = {"type": "always"}

        _pages.save_case_management(author, app_id, 0, 0, change=close, what="always close the ticket")
        if link_reports:
            _link_reports(author, app_id)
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
