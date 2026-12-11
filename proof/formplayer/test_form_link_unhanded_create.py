"""Where Web Apps takes a worker after a form whose automatic link would carry a case the form creates, where HQ's build
hands that case on to nothing.

An automatic link (``post_form_workflow`` ``form``, a link with no carried values) matches each case its destination
chooses to a session value of the form's own entry (``workflow.py::_get_datums_matched_to_source``,
``_find_best_match``): the form's chosen case, or a case the entry gives a ``case_id_new_<type>_<i>``
(``entries.py::EntriesHelper.get_new_case_id_datums_meta``: an ordinary form's ``open_case`` and its Case
Management subcases outside a repeat). Five shapes on hq-case-management, each with an automatic link to the
"Members" follow-up, which chooses one ``member``:

- ``follow-up``: the first "Households" follow-up creates a ``member`` by Save to Case
  (``proof/matrix/variants/forms_and_case_writes.py::_linked_save_to_case_member_from_a_follow_up``). The entry gives
  the create no session value, so the destination's ``case_id`` matches nothing and HQ writes it as the session's own
  ``case_id``, the household (``WorkflowDatumMeta.to_stack_datum``).
- ``registration``: the household registration with its Case Management member replaced by a Save to Case create.
  Its session holds no ``case_id`` at all.
- ``several``: "Households" chooses several households, and its second follow-up keeps its Case Management
  ``member`` subcase. HQ writes no case block of a form whose list chooses several cases
  (``xform.py::XForm._create_casexml``) and still gives the subcase its session value, which the link matches by
  type, so the destination's ``case_id`` is a fresh id no case holds.
- ``several-value``: the same link carrying that session value onto the destination's ``case_id`` by name, as the
  link editor offers it (``workflow.py::_get_datums_matched_to_manual_values``), which writes the same frame.
- ``another-type``: the first "Households" follow-up as the base holds it, which creates nothing, with the same
  automatic link (``_linked_follow_up_of_another_type``). Nothing it opens or creates is a ``member``, so HQ writes
  the destination's ``case_id`` as the session's own ``case_id``, the household, as for ``follow-up``.

Contract: HQ's own build writes the frame each shape says; Formplayer runs the form's stack after the submission
(``FormSubmissionHelper.processAndSubmitForm``) and walks the frame's screens again
(``MenuSessionFactory.rebuildSessionFromFrame``), stopping at a list whose cases do not hold the frame's value
(``EntityScreen.referencesContainStep``). So the links of both follow-ups and of the several-case form land on the
"Members" list, for the worker to choose a member, and the registration's link fails on the session value it does not
hold, after HQ has received the form (``MenuSessionRunnerService.resolveFormGetNext``).

Plausible failures: a link that opens the destination on the case the form created, which would make reading the
create as one Nova's link carries right; a link that opens it on the household; and a registration that is lost.
"""

from __future__ import annotations

from dataclasses import replace

from lxml import etree

from proof.formplayer import apps, hq as formplayer
from proof.formplayer.walk import USE_SELECTED_VALUES, questions, screen_kind
from proof.hq.check import hq_check
from proof.matrix import registry  # noqa: F401  (loads the bases before the variants, as the lane does)
from proof.matrix.authoring import Authoring
from proof.matrix.variants import forms_and_case_writes as variants
from proof.observe import publish

BASE = "hq-case-management"
CASE_NS = "{http://commcarehq.org/case/transaction/v2}"
SESSION = "instance('commcaresession')/session/data/"
SHAPES = {
    "follow-up": variants._linked_save_to_case_member_from_a_follow_up,
    "registration": variants._linked_save_to_case_member_from_a_registration,
    "several": variants._linked_subcase_of_a_several_case_follow_up,
    "several-value": variants._linked_subcase_value_of_a_several_case_follow_up,
    "another-type": variants._linked_follow_up_of_another_type,
}
# The form each shape submits: its menu's command, its title, and whether it chooses a case first.
SOURCE = {
    "follow-up": ("m0-f1", 1),
    "registration": ("m0-f0", 0),
    "several": ("m0-f2", 2),
    "several-value": ("m0-f2", 2),
    "another-type": ("m0-f1", 1),
}


def _landing(screen):
    if screen is None:
        return None
    return {
        "kind": screen_kind(screen),
        "title": screen.get("title"),
        "entities": [row["id"] for row in screen.get("entities") or []],
        "commands": [row["displayText"] for row in screen.get("commands") or []],
    }


def _frame(unit, app_id, command):
    """The datums of the one frame HQ's build writes after the form ``command``, as ``(id, value)``."""
    from proof.hq import operations

    suite = etree.fromstring(operations.held_app(unit, app_id).create_suite())
    (entry,) = [one for one in suite.iter("entry") if one.find("form") is not None and one.find("command").get("id") == command]
    (create,) = entry.findall("stack/create")
    return [(datum.get("id"), datum.get("value")) for datum in create.findall("datum")]


def _answers(form, shape):
    fields = {node.get("binding"): node for node in questions(form["tree"])}
    given = {
        "follow-up": {"/data/visit_note": "Asha", "/data/members": "3"},
        "another-type": {"/data/visit_note": "Asha", "/data/members": "3"},
        "registration": {"/data/head_name": "Asha", "/data/first_member": "Ben"},
        "several": {"/data/visit_note": "Seen", "/data/new_member": "Ben", "/data/member_left": "2"},
        "several-value": {"/data/visit_note": "Seen", "/data/new_member": "Ben", "/data/member_left": "2"},
    }[shape]
    answers = {fields[path]["ix"]: value for path, value in given.items() if path in fields}
    assert len(answers) == len(given), sorted(fields)
    if shape.startswith("several"):
        answers[fields["/data/visited"]["ix"]] = "1"
    return answers


def _open(web, shape):
    """The form ``shape`` submits, opened as a worker opens it, and the household chosen on the way."""
    _, ordinal = SOURCE[shape]
    screen = web.navigate(["0"])
    chosen = None
    if screen_kind(screen) == "entities":
        chosen = screen["entities"][0]["id"]
        screen = web.navigate([*map(str, screen["selections"]), chosen])
    assert screen_kind(screen) == "commands", screen
    path = [*map(str, screen["selections"]), str(ordinal)]
    screen = web.navigate(path)
    if screen_kind(screen) == "entities":
        chosen = screen["entities"][0]["id"]
        if shape.startswith("several"):
            assert screen.get("multiSelect"), screen
            screen = web.navigate([*map(str, screen["selections"]), USE_SELECTED_VALUES], selected_values=[chosen])
        else:
            screen = web.navigate([*map(str, screen["selections"]), chosen])
    assert screen_kind(screen) == "form", screen
    return screen, chosen


def _walk(shape, document, runner):
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(
        configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE", "FORM_LINK_WORKFLOW"}
    )
    with hq_check(configuration) as (unit, _):
        with unit.operation(f"unhanded-create:{shape}", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None, refusal
        SHAPES[shape](Authoring(unit, {}, base=BASE, operation=unit.operation), app_id)
        command, _ = SOURCE[shape]
        frame = _frame(unit, app_id, command)
        with formplayer.serve(unit, document, app_id, runner=runner, label=f"unhanded-{shape}") as served:
            with served.run(shape):
                web = apps.web(runner, served)
                form, household = _open(web, shape)
                sent = len(served.hq.submissions)
                reply = web.submit(form["session_id"], _answers(form, shape))
                received = [etree.fromstring(one.instance) for one in served.hq.submissions[sent:]]
                landed = reply.get("nextScreen")
                # The list the worker lands on, as the client asks for it again by its selections: the answer to
                # the submission names the screen and leaves its cases to that request.
                listed = (
                    _landing(web.navigate([str(one) for one in landed.get("selections") or []]))
                    if screen_kind(landed) == "entities"
                    else None
                )
    created = [
        block.get("case_id")
        for one in received
        for block in one.iter(f"{CASE_NS}case")
        if block.findtext(f"{CASE_NS}create/{CASE_NS}case_type") == "member"
    ]
    return {
        "frame": frame,
        "household": household,
        "created": created,
        "status": reply.get("status"),
        "notification": reply.get("notification"),
        "landed": _landing(reply.get("nextScreen")),
        "listed": listed,
        "received": len(received),
    }


def test_an_automatic_link_from_a_follow_up_with_a_save_to_case_create_lands_on_the_destination_list(
    hq, formplayer_runner, formplayer_documents, evidence
):
    observed = _walk("follow-up", formplayer_documents[BASE], formplayer_runner)
    evidence("follow-up", observed)
    # HQ's build hands the destination the household the form chose, under the destination's own id.
    assert ("case_id", SESSION + "case_id") in observed["frame"], observed
    assert observed["status"] == "success" and observed["received"] == 1, observed
    assert len(observed["created"]) == 1, observed
    # Web Apps stops at the members list: the frame's household is no member, and the new member is not chosen
    # but listed among the others for the worker to choose.
    landed, listed = observed["landed"], observed["listed"]
    assert landed is not None and landed["kind"] == "entities" and landed["title"] == "Members", observed
    assert listed is not None and listed["kind"] == "entities", observed
    assert observed["created"][0] in listed["entities"], observed
    assert observed["household"] not in listed["entities"], observed


def test_an_automatic_link_from_a_registration_with_a_save_to_case_create_fails_after_the_form_is_sent(
    hq, formplayer_runner, formplayer_documents, evidence
):
    observed = _walk("registration", formplayer_documents[BASE], formplayer_runner)
    evidence("registration", observed)
    assert ("case_id", SESSION + "case_id") in observed["frame"], observed
    # HQ received the registration and its member, and the link fails on the case id its session does not hold.
    assert observed["received"] == 1 and len(observed["created"]) == 1, observed
    assert observed["status"] == "error" and observed["landed"] is None, observed
    assert observed["notification"]["message"] == (
        "Logic references instance(commcaresession)/session/data/case_id which is not a valid question or value."
    ), observed


def test_an_automatic_link_carrying_a_several_case_form_s_subcase_lands_on_the_destination_list(
    hq, formplayer_runner, formplayer_documents, evidence
):
    observed = _walk("several", formplayer_documents[BASE], formplayer_runner)
    evidence("several", observed)
    # HQ matches the destination's case to the subcase's session value, and writes no case block for it.
    assert ("case_id", SESSION + "case_id_new_member_0") in observed["frame"], observed
    assert observed["status"] == "success" and observed["received"] == 1, observed
    assert observed["created"] == [], observed
    landed, listed = observed["landed"], observed["listed"]
    assert landed is not None and landed["kind"] == "entities" and landed["title"] == "Members", observed
    assert listed is not None and listed["kind"] == "entities" and listed["entities"], observed


def test_a_link_carrying_a_several_case_form_s_subcase_value_by_name_lands_on_the_destination_list(
    hq, formplayer_runner, formplayer_documents, evidence
):
    observed = _walk("several-value", formplayer_documents[BASE], formplayer_runner)
    evidence("several-value", observed)
    assert observed["frame"] == [("case_id", SESSION + "case_id_new_member_0")], observed
    assert observed["status"] == "success" and observed["received"] == 1, observed
    assert observed["created"] == [], observed
    landed, listed = observed["landed"], observed["listed"]
    assert landed is not None and landed["kind"] == "entities" and landed["title"] == "Members", observed
    assert listed is not None and listed["kind"] == "entities" and listed["entities"], observed


def test_an_automatic_link_from_a_follow_up_to_a_follow_up_of_another_type_lands_on_the_destination_list(
    hq, formplayer_runner, formplayer_documents, evidence
):
    observed = _walk("another-type", formplayer_documents[BASE], formplayer_runner)
    evidence("another-type", observed)
    # HQ's build hands the destination the household the form chose, under the destination's own id.
    assert observed["frame"] == [("case_id", SESSION + "case_id")], observed
    assert observed["status"] == "success" and observed["received"] == 1, observed
    assert observed["created"] == [], observed
    # Web Apps stops at the members list, for the worker to choose: the frame's household is no member.
    landed, listed = observed["landed"], observed["listed"]
    assert landed is not None and landed["kind"] == "entities" and landed["title"] == "Members", observed
    assert listed is not None and listed["kind"] == "entities" and listed["entities"], observed
    assert observed["household"] not in listed["entities"], observed
