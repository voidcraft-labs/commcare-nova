"""Previous on a shared form whose command comes before both visit choices.

The sibling's first tag differs, so HQ keeps the command and the first
visit when it pops the second choice. Formplayer must recheck that first
visit even after the command. The external ID guard changes it to an open
household. A property update alone should let the worker keep it.
"""

import pytest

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

CHECK = "Check visit"


def _author(state, editor_driver, guarded):
    from corehq.apps.app_manager.models import LoadUpdateAction

    author = Authoring(state, {}, "previous-retyped-case", editor_driver, state.operation)
    app_id = carried.BASE.build(author, guarded=guarded)
    _pages.save_form_attributes(author, app_id, 1, 0, [
        ("post_form_workflow", "previous_screen"),
    ], "return to the previous screen")
    _pages.new_form(author, app_id, 1)
    _pages.save_form_attributes(author, app_id, 1, 1, [("name", CHECK)], "name the visit check")
    ops.upload_form_source(author, app_id, 1, 1, _source(("note", "Check note", "string")), "visit check")

    def configure(app):
        visits = app.get_module(1)

        def choice(tag):
            return LoadUpdateAction(case_tag=tag, case_type="visit", details_module=visits.unique_id)

        visits.get_form(0).extra_actions.load_update_cases.append(choice("second"))
        visits.get_form(1).actions.load_update_cases = [choice("check")]

    _pages.change_app_model(author, app_id, "choose visits after the form command", configure)
    assert _frame(state, app_id, "m1-f0") == [("case_id_destination", SESSION + "case_id_destination")]
    return app_id


def _pick(web, screen, offered, chosen):
    assert screen_kind(screen) == "entities", screen
    assert {row["id"] for row in screen["entities"]} == offered, screen
    return web.navigate([*screen["selections"], chosen])


@pytest.mark.parametrize("variant", ["properties", "text-guard"])
def test_previous_rechecks_the_first_visit_after_the_form_command(
    hq, editor_driver, formplayer_runner, evidence, variant,
):
    guarded = variant == "text-guard"
    with hq_check(carried.BASE.configuration) as (state, _):
        app_id = _author(state, editor_driver, guarded)
        namespace = operations.held_app(state, app_id).get_module(0).get_form(0).xmlns
        with (
            serve(state, None, app_id, runner=formplayer_runner, database=carried._database(variant)) as served,
            served.run("previous-two-visits"),
        ):
            web = apps.web(formplayer_runner, served)
            menu = web.navigate(["1"])
            assert [row["displayText"] for row in menu["commands"]] == [carried.FINISH, CHECK], menu
            first = _open_command(web, menu, carried.FINISH)
            second = _pick(web, first, carried.VISITS, carried.VISIT)
            form = _pick(web, second, carried.VISITS, carried.OTHER)
            assert form["selections"] == [*first["selections"], carried.VISIT, carried.OTHER], form
            reply, xml = carried._submit(
                served, web, form, "/data/age", 42, carried.LABEL,
                namespace=namespace, prop="age_at_visit", expected=carried.VISIT, variant=variant,
            )
            cases = carried._hq_cases(served.domain, None, carried.VISIT, variant)
            returned = reply["nextScreen"]
            evidence("previous-two-visits", {
                "first": first, "second": second, "instance": xml, "cases": cases, "returned": returned,
            })
            assert screen_kind(returned) == "entities", returned
            primary = carried.OTHER if guarded else carried.VISIT
            offered = {carried.OTHER} if guarded else carried.VISITS
            if guarded:
                # The rejected ID leaves a partially initialized first list.
                # A blank Search asks Formplayer for the same list with rows.
                assert returned["selections"] == first["selections"] and returned["entities"] == [], returned
                refreshed = web.navigate(returned["selections"], search_text="")
                evidence("refreshed-first-list", refreshed)
                returned = _pick(web, refreshed, offered, primary)
            assert returned["selections"] == [*first["selections"], primary], returned
            resumed = _pick(web, returned, offered, carried.OTHER)
            assert screen_kind(resumed) == "form", resumed
            assert resumed["selections"] == [*first["selections"], primary, carried.OTHER], resumed
