"""A Save to Case update of the chosen case after a create whose key may name that case as another type.

hq-case-management's "Members" follow-up form, with
``save_to_case_update_after_a_keyed_create_of_another_type``: a Save to Case create of a ``visit`` whose case id the
``status_note`` answer keys (``nova-case-v1:``), then a Save to Case update of the member the menu chose writing
``outcome``. Where the key names the chosen member, Formplayer's device and HQ's server both give the member the
create's type and name (``CaseXmlParser.createCase`` under ``acceptCreateOverwrites``,
``update_strategy.py::_apply_create_action``) and then write ``outcome`` to that case, now a ``visit``
(``CaseXmlParser.updateCase``, ``_apply_update_action``); under another key the create makes a separate visit and
the update writes the member. Case Management's own update of the chosen case (``status_note``), which HQ's build
appends after both blocks (``app_manager/xform.py::XForm._create_casexml``), writes the same case after them,
whatever type the create left it. Nova reads the form, publishes it, HQ's editors save it, and the walk runs again.
"""

from dataclasses import replace

from lxml import etree

from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_own_case_overlap import _republish_overlap
from proof.formplayer.walk import questions, screen_kind
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish

BASE = "hq-case-management"
KEY = "nova-case-v1:4f1856cb-4f1d-5a46-b511-decacb3cc17a:"
MEMBER = KEY + "m1"
CASE_NS = "{http://commcarehq.org/case/transaction/v2}"


def _database(document):
    base = casedata.document_case_database(document)
    household = next(case for case in base.cases if case.case_type == "household")
    return replace(base, cases=(
        replace(household, case_id=MEMBER, case_type="member", name="Ada", properties=(), indices=()),
    ))


def _open_member_form(web):
    screen = web.navigate(["1"])
    for _ in range(4):
        kind = screen_kind(screen)
        if kind == "form":
            break
        if kind == "entities":
            assert MEMBER in [row["id"] for row in screen["entities"]], screen
            screen = web.navigate([*map(str, screen["selections"]), MEMBER])
        elif kind == "commands":
            screen = web.navigate([*map(str, screen["selections"]), "0"])
        else:
            raise AssertionError(screen)
    assert screen_kind(screen) == "form" and MEMBER in screen["selections"], screen
    return screen


def _walk(unit, app_id, document, runner, stage):
    from corehq.form_processor.models import CommCareCase

    observed = {}
    with formplayer.serve(unit, document, app_id, runner=runner, database=_database(document), label=stage) as served:
        # The key that names no case runs first, while the member still stands in the member case list.
        for answer in ("other", "m1"):
            with served.run(f"{stage}-{answer}"):
                web = apps.web(runner, served)
                form = _open_member_form(web)
                fields = {node.get("binding"): node for node in questions(form["tree"])}
                sent = len(served.hq.submissions)
                reply = web.submit(form["session_id"], {fields["/data/status_note"]["ix"]: answer})
                assert reply["status"] == "success", str({
                    "stage": stage, "answer": answer, "errors": reply.get("errors"),
                    "instances": [item.instance.decode() for item in served.hq.submissions[sent:]],
                })
                submission, = served.hq.submissions[sent:]
                root = etree.fromstring(submission.instance)
                created = KEY + answer
                blocks = [
                    (block.get("case_id"), [child.tag.removeprefix(CASE_NS) for child in block])
                    for block in root.iter(f"{CASE_NS}case")
                    if block.get("case_id") in {created, MEMBER}
                ]
                member = CommCareCase.objects.get_case(MEMBER, served.domain)
                visit = CommCareCase.objects.get_case(created, served.domain)
                kept = {
                    case: [one.type, one.name, one.get_case_property("outcome"), one.get_case_property("status_note")]
                    for case, one in (("member", member), ("visit", visit))
                }
                # The keyed create's blocks come first, then the Save to Case update of the chosen member and Case
                # Management's own update of it, appended after every authored block.
                assert blocks[0][0] == created and "create" in blocks[0][1], blocks
                assert [one for one, _ in blocks[-2:]] == [MEMBER, MEMBER], blocks
                assert all("update" in kinds for _, kinds in blocks[-2:]), blocks
                if answer != "m1":
                    assert {one for one, _ in blocks[:-2]} == {created}, blocks
                if answer == "m1":
                    assert kept["member"] == ["visit", "m1", "m1", "m1"], (kept, etree.tostring(root))
                else:
                    assert kept["member"] == ["member", "Ada", "other", "other"], (kept, etree.tostring(root))
                    assert kept["visit"] == ["visit", "other", None, None], (kept, etree.tostring(root))
                observed[answer] = {"blocks": blocks, "cases": kept}
    return observed


def test_an_update_of_the_chosen_case_writes_it_as_the_type_a_keyed_create_gives_it(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from proof.matrix.registry import named_change

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("type-met:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        named_change("save_to_case_update_after_a_keyed_create_of_another_type")(authoring, app_id)
        observed = {"source": _walk(unit, app_id, document, formplayer_runner, "type-met")}
        _republish_overlap(unit, app_id, "type-met", editor_driver, evidence, menu=1, form_index=0)
        observed["reopened"] = _walk(unit, app_id, document, formplayer_runner, "type-met-reopened")
        assert observed["reopened"] == observed["source"]
    evidence("type-met", observed)
