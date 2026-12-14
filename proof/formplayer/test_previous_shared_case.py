"""Previous after a form link to two shared forms that both choose a visit.

HQ's workflow.py::EndOfFormNavigationWorkflow._get_static_stack_frame drops
the form command, leaving the menu and its common case. Core asks for that
case before either form (CommCareSession.getDataNeededByAllEntries). After
the write, MenuSessionFactory.rebuildSessionFromFrame checks the case again.
Keeping a filtered-out visit until the next form is chosen would show the
wrong screen. Always asking for a new visit would lose a still-valid choice.
"""

from dataclasses import replace

from proof.formplayer import apps, test_shared_entry_carried_case as carried
from proof.formplayer.hq import serve
from proof.formplayer.test_advanced_index_unicode import _open_command
from proof.formplayer.test_form_link_unhanded_create import SESSION, _frame
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source

FIRST = "Visit note"
SECOND = "Another note"


def _author(state):
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, LoadUpdateAction

    author = Authoring(state, {}, "previous-shared-case", operation=state.operation)
    app_id = carried.BASE.build(author, guarded=False)
    parent = ops.upload_form_source(author, app_id, 0, 0, _source(("note", "Note", "string")), "visit note")
    _pages.save_form_attributes(author, app_id, 1, 0, [
        ("name", FIRST), ("post_form_workflow", "previous_screen"),
    ], "return to the previous screen")
    _pages.new_form(author, app_id, 1, form_type="shadow")
    _pages.save_form_attributes(author, app_id, 1, 1, [
        ("name", SECOND), ("shadow_parent", parent),
    ], "share the same form again")

    def configure(app):
        [load] = app.get_form(parent).actions.load_update_cases
        load.case_properties = {"note": ConditionalCaseUpdate(question_path="/data/note")}
        visits = app.get_module(1)
        visits.case_details.short.filter = "note = 'Open'"
        visits.get_form(1).extra_actions.load_update_cases = [LoadUpdateAction(
            case_tag="destination", case_type="visit", details_module=visits.unique_id,
        )]

    _pages.change_app_model(author, app_id, "choose an open visit before both forms", configure)
    assert _frame(state, app_id, "m1-f0") == [("case_id_destination", SESSION + "case_id_destination")]
    return app_id


def _select(web, screen, offered, chosen):
    assert screen_kind(screen) == "entities", screen
    # The submission identifies the list. Web Apps requests its rows using those selections.
    path = list(map(str, screen["selections"]))
    listed = web.navigate(path)
    assert {row["id"] for row in listed["entities"]} == offered, listed
    return web.navigate([*path, chosen])


def test_previous_rechecks_the_shared_case_before_offering_either_form(hq, formplayer_runner, evidence):
    from corehq.form_processor.models import CommCareCase

    database = carried._database()
    database = replace(database, cases=tuple(
        replace(case, properties=(("note", "Open"),)) if case.case_type == "visit" else case
        for case in database.cases
    ))
    with hq_check(carried.BASE.configuration) as (state, _):
        app_id = _author(state)
        app = operations.held_app(state, app_id)
        opening = app.get_module(2).get_form(0).xmlns
        note = app.get_module(1).get_form(0).xmlns
        with serve(state, None, app_id, runner=formplayer_runner, database=database) as served:
            for answer in ("Open", "Seen"):
                with served.run(f"previous-{answer}"):
                    web = apps.web(formplayer_runner, served)
                    start = carried._choose(web, web.navigate(["2"]), carried.MIXED, carried.CLINIC, carried.START)
                    link, _ = carried._submit(
                        served, web, start, "/data/note", "Ready", "Opening note",
                        namespace=opening, prop="opening_note", expected=carried.CLINIC,
                    )
                    menu = _select(web, link["nextScreen"], carried.VISITS, carried.VISIT)
                    form = _open_command(web, menu, FIRST)
                    reply, xml = carried._submit(
                        served, web, form, "/data/note", answer, "Note",
                        namespace=note, prop="note", expected=carried.VISIT,
                    )
                    saved = CommCareCase.objects.get_case(carried.VISIT, served.domain)
                    returned = reply["nextScreen"]
                    evidence(f"previous-{answer}", {
                        "linked": link["nextScreen"], "before": menu, "instance": xml,
                        "saved": saved.case_json["note"], "returned": returned,
                    })
                    assert saved.case_json["note"] == answer
                    if answer == "Seen":
                        returned = _select(web, returned, {carried.OTHER}, carried.OTHER)
                    expected = carried.OTHER if answer == "Seen" else carried.VISIT
                    assert screen_kind(returned) == "commands", returned
                    assert [row["displayText"] for row in returned["commands"]] == [FIRST, SECOND], returned
                    assert expected in returned["selections"], returned
                    carried._submit(
                        served, web, _open_command(web, returned, SECOND), "/data/note", "Reviewed", "Note",
                        namespace=note, prop="note", expected=expected,
                    )
