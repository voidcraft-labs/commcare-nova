"""A row-local owner or name guard can run beside a write for all selected cases."""

import json
from dataclasses import replace
from pathlib import Path

import pytest
from lxml import etree

from proof.editors import vellum
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.formplayer import apps, hq as worker_hq
from proof.formplayer.test_several_case_close import CASE, DOCUMENT, INSTANCE_ID, _opened
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists
from proof.observe.casedata import document_case_database

CASE_NS = "{http://commcarehq.org/case/transaction/v2}"
MODEL = "http://www.w3.org/2002/xforms"
VELLUM = "http://commcarehq.org/xforms/vellum"
BLOCK = "/data/nova_selected_cases/item/nova_operations/nova_condition_update_selected_cases/nova_update_selected_cases"
VALUE = "/data/batch_village"


def _shared_update_source(selected_id, destination, facets, relative, label):
    captured = Path(__file__).resolve().parents[1] / "hq-reads/targeted-migration-case-writes/app-source.json"
    body = json.loads(captured.read_text())["body"]
    if isinstance(body, str):
        body = json.loads(body)
    form_id = body["modules"][2]["forms"][0]["unique_id"]
    root = etree.fromstring(body["_attachments"][f"{form_id}.xml"].encode())
    [holder] = root.xpath(
        "//*[local-name()='nova_update_selected_cases' and *[local-name()='case']]",
    )
    holder.set(f"{{{VELLUM}}}case_type", label)
    update = holder.find(f"{CASE}/{CASE_NS}update")
    [model] = root.xpath("//*[local-name()='model']")
    if not facets:
        [group] = model.xpath("./*[local-name()='bind' and @nodeset=$path]", path=BLOCK.rsplit("/", 1)[0])
        [village] = model.xpath("./*[local-name()='bind' and @nodeset=$path]", path=f"{BLOCK}/case/update/village")
        value = "current()/../../../../../../@id"
        group.set("relevant", "string(current()/../../@id) != ''")
        village.set("calculate", value)
        village.set("relevant", f"string({value}) != ''")
    for property_id, calculation in facets:
        etree.SubElement(update, f"{CASE_NS}{property_id}")
        prefix = "" if relative else "current()/"
        guard = f"{prefix}../../../../../../@id = '{selected_id}'"
        bind = etree.Element(f"{{{MODEL}}}bind", {
            "nodeset": f"{BLOCK}/case/update/{property_id}",
            "calculate": calculation.format(destination=destination),
            "relevant": f"string({calculation.format(destination=destination)}) != '' and {guard}",
        })
        [clock] = model.xpath("./*[local-name()='bind' and @nodeset=$path]", path=f"{BLOCK}/case/@date_modified")
        clock.addprevious(bind)
    return etree.tostring(root, encoding="unicode")


def _build_app(unit, driver, source):
    author = Authoring(unit, {}, "guarded-selected-case-facets", driver, unit.operation)
    app_id = _pages.new_app(author)
    _pages.rename_app(author, app_id, "Batches")
    _pages.turn_web_apps_on(author, app_id)
    _pages.new_case_module(author, app_id, name="Batches", case_type="sample")
    ops.upload_form_source(author, app_id, 0, 0, lambda _name: source, "shared update with guarded effects")
    ops.set_json(author, app_id, "/modules/0/forms/0/requires", "case")
    ops.set_json(author, app_id, "/modules/0/forms/0/name", {"en": "Batch update"})
    module = operations.held_app(unit, app_id).modules[0]
    pairs = [
        ("type", json.dumps("case")),
        ("short", json.dumps([_pages.column("name", "Name")])),
        ("sort_elements", "[]"),
        ("multi_select", "true"),
        ("auto_select", "false"),
        ("max_select_value", "5"),
    ]
    with author.step("save several selected cases"):
        body, content_type = ops.form_body(pairs)
        ops.post(author, "edit_module_detail_screens", [app_id, module.unique_id], body, content_type,
                 "several selected cases per form")
    saved = operations.held_app(unit, app_id).modules[0]
    assert saved.case_details.short.multi_select
    form = saved.forms[0]
    outcome = vellum.fresh_open_and_save(driver, unit, app_id, form.unique_id)
    assert outcome.loaded and outcome.saved, (outcome.load_error, outcome.save_refusal)
    return author, app_id, etree.fromstring(outcome.stored_source.encode())


OWNER = ("owner_id", "'{destination}'")
NAME = ("case_name", "'Updated sample'")


@pytest.mark.parametrize(("facets", "relative", "label"), [
    ((OWNER,), False, "sample"),
    ((NAME,), False, "sample"),
    ((OWNER, NAME), False, "sample"),
    ((OWNER, NAME), True, "sample"),
    ((), False, "sample"),
    ((OWNER, NAME), False, "archived-sample"),
], ids=["owner", "name", "owner-and-name", "relative-owner-and-name", "own-selected-id", "saved-type-label"])
def test_hq_editor_and_formplayer_keep_guarded_selected_case_effects(
    hq, editor_driver, formplayer_runner, formplayer_documents, evidence, facets, relative, label,
):
    from corehq.apps.users.models import CommCareUser
    from corehq.apps.users.util import format_username
    from corehq.form_processor.models import CaseTransaction, CommCareCase

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    config = Configuration(flags={"CASE_SEARCH_ADVANCED"}, privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    chosen = [case.case_id for case in database.cases if case.case_type == "sample"][:2]
    assert len(chosen) == 2
    with hq_check(config) as (unit, _):
        with hq_redis.shared(None), unit.committing(), unit.operation("another-owner", b"another-owner"):
            owner = CommCareUser.create(
                unit.domain, format_username("another-owner", unit.domain), "proof-only-owner",
                created_by=None, created_via=None,
            )
        source = _shared_update_source(chosen[0], owner._id, facets, relative, label)
        author, app_id, saved = _build_app(unit, editor_driver, source)
        def assert_editor_label(root):
            [holder] = root.xpath("//*[local-name()='nova_update_selected_cases' and *[local-name()='case']]")
            assert holder.get(f"{{{VELLUM}}}case_type") == label

        assert_editor_label(saved)
        for property_id, _ in facets:
            [guard] = saved.xpath(
                "//*[local-name()='bind' and @nodeset=$path]/@relevant",
                path=f"{BLOCK}/case/update/{property_id}",
            )
            assert chosen[0] in guard, guard
        def run_worker(stage):
            with worker_hq.serve(unit, document, app_id, runner=formplayer_runner, database=database, label=stage) as served:
                with served.run("row-local-guard"):
                    web = apps.web(formplayer_runner, served)
                    form, selected, offered = _opened(web, "Batch update", choose=chosen)
                    [question] = [item for item in form["tree"] if item["type"] == "question"]
                    if stage == "published":
                        assert question["caption"] == "Record the visit for the linked case"
                    before = {
                        case_id: CommCareCase.objects.get_case(case_id, served.domain)
                        for case_id in offered
                    }
                    seen = len(served.hq.submissions)
                    answer = web.submit(form["session_id"], {question["ix"]: "Recalled"})
                    assert answer.get("status") == "success", answer
                    [submission] = served.hq.submissions[seen:]
                    submitted = etree.fromstring(submission.instance)
                    instance_id = submitted.findtext(f".//{INSTANCE_ID}")
                    updates = {block.get("case_id"): block.find(f"{CASE_NS}update")
                               for block in submitted.iter(CASE)}
                    assert set(updates) == set(selected), updates
                    for case_id, update in updates.items():
                        assert update.findtext(f"{CASE_NS}village") == ("Recalled" if facets else case_id)
                    for property_id, _ in facets:
                        assert updates[chosen[0]].findtext(f"{CASE_NS}{property_id}") is not None
                        assert updates[chosen[1]].find(f"{CASE_NS}{property_id}") is None
                    results = {}
                    for case_id in offered:
                        after = CommCareCase.objects.get_case(case_id, served.domain)
                        assert after.type == before[case_id].type
                        assert after.owner_id == (owner._id if case_id == chosen[0] and OWNER in facets
                                                  else before[case_id].owner_id)
                        assert after.name == ("Updated sample" if case_id == chosen[0] and NAME in facets
                                             else before[case_id].name)
                        if case_id in chosen:
                            assert after.case_json["village"] == ("Recalled" if facets else case_id)
                        records = CaseTransaction.objects.get_transactions(case_id)
                        assert any(item.form_id == instance_id for item in records) == (case_id in chosen)
                        results[case_id] = {"owner": after.owner_id, "name": after.name, "case": after.case_json}
                    evidence(f"case-effects-{stage}", {"selected": selected, "submission": submission.instance.decode(), "results": results})

        run_worker("hq-source")
        later_review = republish_linked_form(
            author, replace(case_lists.BASE, configuration=config), app_id, 0, 0, VALUE,
            "guarded-batch-update",
            capture_source=lambda held: evidence("reader-source", {"input": held, "owner": owner._id}),
        )
        published = ops.builder_save(author, app_id, 0, 0)
        assert_editor_label(etree.fromstring(published.stored_source.encode()))
        run_worker("published")
        later_review()
