"""One ordinary case-first menu, served to Web Apps and Android.

workflow.py::EndOfFormNavigationWorkflow._get_static_stack_frame removes
the form command for Previous. Both forms require the same ticket, so HQ
leaves its ID in the frame even when that form closes it. The list has no
author filter. entries.py::EntriesHelper._get_nodeset_xpath still requires
an open case.
"""

from contextlib import contextmanager

from lxml import etree

from proof.editors.test_advanced_index_identifier import _worker_case, _worker_database
from proof.formplayer.hq import serve
from proof.formplayer.test_form_link_unhanded_create import CASE_NS, SESSION, _frame
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source

APP = "Ticket review"
MENU = "Ticket tasks"
CLOSE = "Close ticket"
INSPECT = "Inspect ticket"
FIRST = "ticket-a"
OTHER = "ticket-b"


@contextmanager
def tickets(runner=None):
    database = _worker_database(
        _worker_case(FIRST, "ticket", "Ticket A"), _worker_case(OTHER, "ticket", "Ticket B"),
    )
    with hq_check(Configuration(privileges={"CLOUDCARE"})) as (state, _):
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
        assert _frame(state, app_id, "m0-f0") == [("case_id", SESSION + "case_id")]
        with serve(state, None, app_id, runner=runner, database=database) as release:
            yield release


def written_note(xml, ticket, *, closed):
    root = etree.fromstring(xml)
    [case] = root.iter(f"{CASE_NS}case")
    assert case.get("case_id") == ticket, xml
    assert (case.find(f"{CASE_NS}close") is not None) == closed, xml
    note = case.findtext(f"{CASE_NS}update/{CASE_NS}note")
    assert note and note == root.findtext("{*}note"), xml
    return note
