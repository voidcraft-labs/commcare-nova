"""Shared updates and guarded effects for cases a worker selects together."""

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
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists
from proof.observe.casedata import document_case_database

CASE_NS = "{http://commcarehq.org/case/transaction/v2}"
MODEL = "http://www.w3.org/2002/xforms"
VELLUM = "http://commcarehq.org/xforms/vellum"
BLOCK = "/data/nova_selected_cases/item/nova_operations/nova_condition_update_selected_cases/nova_update_selected_cases"
VALUE = "/data/batch_village"


def _shared_update_form(label):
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
    return root, holder


def _shared_update_binds(root):
    [group] = root.xpath("//*[local-name()='bind' and @nodeset=$path]", path=BLOCK.rsplit("/", 1)[0])
    [village] = root.xpath("//*[local-name()='bind' and @nodeset=$path]", path=f"{BLOCK}/case/update/village")
    return group, village


def _shared_update_source(selected_id, destination, facets, relative, label):
    root, holder = _shared_update_form(label)
    update = holder.find(f"{CASE}/{CASE_NS}update")
    [model] = root.xpath("//*[local-name()='model']")
    if not facets:
        group, village = _shared_update_binds(root)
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


def _number_expressions(group_answer, leaf_answer):
    calculation = f"number({leaf_answer})"
    return (
        f"string(number({group_answer})) != ''",
        calculation,
        f"string({calculation}) != '' and {leaf_answer} != ''",
    )


def _relative_number_expressions(field_id):
    return _number_expressions("../" * 4 + field_id, "../" * 8 + field_id)


def _check_shared_binds(root, expected):
    group, village = _shared_update_binds(root)
    assert (group.get("relevant"), village.get("calculate"), village.get("relevant")) == expected
    assert village.get("type") is None


def _round_trip_relative_number(author, app_id, config, run_worker):
    """Both presence tests read one answer. Renaming the question must move all three leaf reads and the group."""
    from corehq import privileges

    unit = author.state

    def identities():
        [menu] = operations.held_app(unit, app_id).modules
        return menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]

    # HQ's new_module adds a follow-up beside the form we replaced. Keep that form's identity too.
    menu_id, forms = identities()
    base = replace(case_lists.BASE, configuration=config)
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        with author.step("shared-number-reader"):
            credential = operations.seed_api_user(unit, "shared-number@example.invalid", edit_locations=True)

    def capture():
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        return retain.reading_input(answers, project, media, base, claims="full")

    target = {"appId": app_id, "domain": unit.domain}
    request = {"mode": "first-read", "holds": [{"key": "app", "pointer": "", "value": None}]}
    [first] = retain.run_bundle([{
        **request, "id": "shared-number-first", "input": capture(), "emitApplication": target,
    }])
    assert first["kind"] == "read", first.get("findings")
    assert first["firstPublishPlaces"][0] == {"id": "forms-and-settings-rewritten", "places": [""]}
    assert [entry["id"] for entry in first["firstPublishPlaces"]] == first["firstPublish"]
    doc = {k: v for k, v in first["held"][0]["found"].items() if k not in {"fieldParent", "refIndex"}}
    [module_uuid] = doc["moduleOrder"]
    form_uuids = doc["formOrder"][module_uuid]
    form_uuid = form_uuids[0]
    [field] = [item for item in doc["fields"].values() if item["id"] == "batch_village"]
    [operation] = doc["forms"][form_uuid]["caseOperations"]
    assert operation["action"] == "own" and "condition" not in operation
    [write] = operation["writes"]
    answer = {"kind": "term", "term": {"kind": "field", "uuid": field["uuid"], "spelling": "relative"}}
    assert write["property"] == "village"
    assert write["value"] == {"kind": "call", "fn": "number", "args": [answer]}
    assert write["condition"] == {
        "kind": "neq", "left": answer, "right": {"kind": "term", "term": {"kind": "literal", "value": ""}},
    }
    identity = [{"entityKind": "module", "novaEntityUuid": module_uuid, "uniqueId": menu_id, "xmlns": None}]
    identity.extend(
        {"entityKind": "form", "novaEntityUuid": uuid, "uniqueId": unique_id, "xmlns": xmlns}
        for uuid, (unique_id, xmlns) in zip(form_uuids, forms, strict=True)
    )

    def publish_and_read(publication, stage):
        app = publication["application"]
        with author.step(stage):
            reply = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert reply.status == 200 and reply.response["success"], reply
        assert identities() == (menu_id, forms)
        expected = _relative_number_expressions(field["id"])
        current = operations.held_app(unit, app_id).get_module(0).get_form(0)
        _check_shared_binds(etree.fromstring(current.source.encode()), expected)
        if stage == "shared-number-unchanged":
            run_worker("first-publish", field["id"])
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        _check_shared_binds(etree.fromstring(saved.stored_source.encode()), expected)
        assert identities() == (menu_id, forms)
        run_worker(stage, field["id"])
        fresh = capture()
        [matched] = retain.run_bundle([{
            "id": f"{stage}-read-back", "mode": "read-back", "expected": doc, "canon": True,
            "holds": [{"key": "app", "pointer": f"/forms/{form_uuid}/caseOperations/0", "value": None}],
            "input": {**fresh, "appId": doc["appId"], "identity": "match",
                      "document": {"doc": doc, "identity": identity}},
        }])
        assert matched["kind"] == "read" and matched["differences"] == [], matched
        assert matched["held"][0]["found"] == operation
        return fresh

    published = publish_and_read(first, "shared-number-unchanged")
    [edited] = retain.run_bundle([{
        **request, "id": "shared-number-rename", "input": published,
        "emitApplication": {**target, "mutations": [{
            "kind": "updateField", "targetKind": "text", "uuid": field["uuid"], "patch": {"id": "village_code"},
        }]},
    }])
    assert edited["kind"] == "read", edited.get("findings")
    field["id"] = "village_code"
    publish_and_read(edited, "shared-number-edited")


@pytest.mark.parametrize("mode", ["text", "number", "relative-number"])
def test_shared_update_group_and_village_have_separate_relevance(
    hq, editor_driver, formplayer_runner, formplayer_documents, evidence, mode,
):
    """Core's string(number(blank)) is 'NaN'. The group survives even when the village guard fails."""
    from corehq.form_processor.models import CaseTransaction, CommCareCase, XFormInstance

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    database = replace(database, cases=tuple(
        replace(case, properties=tuple(dict(case.properties, village=f"Previous {case.case_id}").items()))
        if case.case_type == "sample" else case for case in database.cases
    ))
    root, _ = _shared_update_form("sample")
    group, village = _shared_update_binds(root)
    numeric = mode != "text"
    if numeric:
        group_guard, calculation, leaf_guard = (
            _relative_number_expressions("batch_village") if mode == "relative-number"
            else _number_expressions(VALUE, VALUE)
        )
        group.set("relevant", group_guard)
        village.set("calculate", calculation)
        village.set("relevant", leaf_guard)

    config = Configuration(flags={"CASE_SEARCH_ADVANCED"}, privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (unit, _):
        author, app_id, saved = _build_app(unit, editor_driver, etree.tostring(root, encoding="unicode"))
        _check_shared_binds(saved, (group.attrib["relevant"], village.attrib["calculate"], village.attrib["relevant"]))

        def check_answers(served, label, field_id):
            answers = ("", "007") if numeric else ("",)
            for answer in answers:
                stage = f"{label}-answered" if answer else f"{label}-blank"
                with served.run(stage):
                    web = apps.web(formplayer_runner, served)
                    form, selected, offered = _opened(web, "Batch update")
                    assert len(set(selected)) == 2 and set(offered) - set(selected)
                    [question] = [item for item in form["tree"] if item["type"] == "question"]
                    before = {
                        case_id: CommCareCase.objects.get_case(case_id, served.domain).case_json
                        for case_id in offered
                    }
                    assert all(properties["village"] for properties in before.values())
                    sent = len(served.hq.submissions)
                    reply = web.submit(form["session_id"], {question["ix"]: answer} if answer else {})
                    assert reply.get("status") == "success", reply
                    [submission] = served.hq.submissions[sent:]
                    submitted = etree.fromstring(submission.instance)
                    evidence(stage, {
                        "selected": selected, "before": before, "submission": submission.instance.decode(),
                    })
                    assert submitted.findtext(f"{{*}}{field_id}") == answer
                    instance_id = submitted.findtext(f".//{INSTANCE_ID}")
                    received = XFormInstance.objects.get_form(instance_id, served.domain)
                    assert received.is_normal and received.xmlns == etree.QName(submitted).namespace
                    rows = submitted.findall("{*}nova_selected_cases/{*}item")
                    assert [row.get("id") for row in rows] == selected
                    targets = selected if numeric else []
                    assert len(list(submitted.iter("{*}nova_condition_update_selected_cases"))) == len(targets)
                    blocks = list(submitted.iter(CASE))
                    assert [block.get("case_id") for block in blocks] == targets
                    for block in blocks:
                        [update] = block
                        assert update.tag == f"{CASE_NS}update"
                        assert not (update.text or "").strip()
                        leaves = [(leaf.tag, leaf.text) for leaf in update]
                        assert leaves == ([(f"{CASE_NS}village", "7")] if answer else [])
                    for case_id in offered:
                        after = CommCareCase.objects.get_case(case_id, served.domain)
                        expected = before[case_id]
                        if answer and case_id in targets:
                            expected = dict(expected, village="7")
                        assert after.case_json == expected
                        records = CaseTransaction.objects.get_transactions(case_id)
                        assert sum(tx.form_id == instance_id for tx in records) == int(case_id in targets)

        def run_worker(label, field_id):
            with worker_hq.serve(
                unit, document, app_id, runner=formplayer_runner, database=database, label=label,
            ) as served:
                check_answers(served, label, field_id)

        run_worker("hq-source", "batch_village")
        if mode == "relative-number":
            _round_trip_relative_number(author, app_id, config, run_worker)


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


@pytest.mark.parametrize("mode", [
    "one-summary", "summary-after-the-selection", "one-note-per-selected-case",
    "one-unlinked-note-per-selected-case", "one-note-before-each-shared-update",
    "per-case-calculation-keyed-by-an-answer", "unlinked-note-named-by-trimmed-answer",
    "selection-inside-a-question-group", "custom-calculated-key-with-length-check",
    "different-type-per-selected-case", "different-type-reopens-a-selected-case",
    "fresh-hidden-case-ids", "fresh-hidden-case-ids-in-group",
    "fresh-hidden-case-ids-before-authored-repeat", "fresh-hidden-case-ids-after-authored-repeat",
])
def test_hq_preserves_calculated_case_ids_when_several_cases_are_selected(
    hq, editor_driver, formplayer_runner, formplayer_documents, evidence, mode,
):
    from corehq.form_processor.models import CommCareCase
    from proof.matrix.variants.questions import _block

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    summary_last = mode == "summary-after-the-selection"
    per_selected = mode not in {"one-summary", "summary-after-the-selection"}
    note_first = mode == "one-note-before-each-shared-update"
    fresh = mode.startswith("fresh-hidden-case-ids")
    repeat_observer = mode.endswith("-authored-repeat")
    selected_first = mode == "fresh-hidden-case-ids-before-authored-repeat"
    link_case = fresh or mode in {"one-note-per-selected-case", "one-note-before-each-shared-update"}
    changes_type = mode in {"different-type-per-selected-case", "different-type-reopens-a-selected-case"}
    shares_id = mode == "different-type-reopens-a-selected-case"
    create_type = "sample_note" if changes_type else "sample"
    keyed = mode == "per-case-calculation-keyed-by-an-answer" or changes_type
    calculates_key = keyed or mode == "custom-calculated-key-with-length-check"
    named_by_answer = mode == "unlinked-note-named-by-trimmed-answer"
    inside_group = mode in {"selection-inside-a-question-group", "fresh-hidden-case-ids-in-group"}
    key_prefix = (
        "nova-case-v1:5f94d90d-9e8c-55b5-888e-8370cbbec356:"
        if keyed else "nova-case-v1:5f94d90d-9e8c-45b5-888e-8370cbbec356:"
    )
    chosen = [case.case_id for case in database.cases if case.case_type == "sample"][:2]
    assert len(chosen) == 2
    if shares_id:
        restored_id = f"{key_prefix}Recalled"
        database = replace(database, cases=tuple(
            replace(case, case_id=restored_id) if case.case_id == chosen[0] else case
            for case in database.cases
        ))
        chosen[0] = restored_id
    config = Configuration(flags={"CASE_SEARCH_ADVANCED"}, privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    root = etree.fromstring(_shared_update_source(chosen[0], "", (), False, "sample").encode())
    [model] = root.xpath("//*[local-name()='model']")
    [data] = model.xpath("./*[local-name()='instance']/*")
    space = etree.QName(data).namespace
    name_value = "&apos;Batch witness&apos;"
    if named_by_answer:
        [answer] = data.xpath("./*[local-name()='batch_village']")
        trimmed = etree.Element(f"{{{space}}}nova_trimmed_batch_village")
        answer.addnext(trimmed)
        name_value = "/data/nova_trimmed_batch_village"
        model.append(etree.Element(f"{{{MODEL}}}bind", {
            "nodeset": name_value,
            "calculate": rf"replace({VALUE}, '^[\x00-\x20]+|[\x00-\x20]+$', '')",
            "relevant": f"count({VALUE}) > 0",
        }))
        [answer_bind] = model.xpath("./*[local-name()='bind' and @nodeset=$path]", path=VALUE)
        answer_bind.set("required", "true()")
    if per_selected:
        [group] = data.xpath("./*[local-name()='nova_selected_cases']/*[local-name()='item']/*[local-name()='nova_operations']")
        scope = "/data/nova_selected_cases/item/nova_operations"
        case_id = "uuid()" if fresh else "concat('sample-note-', current()/../../../../@id)"
        if calculates_key:
            length = f"string-length({VALUE})"
            case_id = f"if({length} > 0 and {length} &lt;= 205, concat('{key_prefix}', {VALUE}), '')"
        rows = [("index/source", 'calculate="current()/../../../../../@id"')] if link_case else []
        index = '<index><source case_type="sample" relationship="child"/></index>' if link_case else ""
    else:
        group = etree.Element(f"{{{space}}}nova_operations")
        if summary_last:
            data.append(group)
        else:
            data.insert(0, group)
        scope = "/data/nova_operations"
        case_id = "'batch-summary'"
        rows = []
        index = ""
    content, bindings = _block(
        "record_batch", create_type,
        "<create><case_type/><case_name/><owner_id/></create>" + index,
        case_id,
        [
            ("create/case_type", f'calculate="&apos;{create_type}&apos;"'),
            ("create/case_name", f'calculate="{name_value}"'),
            ("create/owner_id", 'calculate="/data/meta/userID"'),
            *rows,
        ], group=scope,
    )
    group.extend(etree.fromstring(
        f'<nodes xmlns="{space}" xmlns:vellum="{VELLUM}">{content}</nodes>',
    )[:])
    if note_first:
        group.insert(0, group[-1])
    added = etree.fromstring(f'<nodes xmlns="{MODEL}">{bindings}</nodes>')[:]
    if not per_selected:
        identity = added.pop()
        target = f"{scope}/record_batch/case/@case_id"
        assert identity.get("nodeset") == target
        model.append(etree.Element(f"{{{MODEL}}}setvalue", ref=target, value=case_id, event="xforms-ready"))
        [body] = root.xpath("//*[local-name()='body']")
        control = etree.Element(f"{{{MODEL}}}group", ref=scope)
        if summary_last:
            body.append(control)
        else:
            body.insert(0, control)
    model.extend(added)
    if fresh:
        selection_ids = f"{scope}/record_batch/case/@case_id"
        for name in ("opening_ids", "calculated_ids"):
            etree.SubElement(data, f"{{{space}}}{name}")
        first = model.xpath("./*[local-name()='setvalue']")[0]
        first.addprevious(etree.Element(f"{{{MODEL}}}setvalue", {
            "ref": "/data/opening_ids",
            "event": "xforms-ready",
            "value": f"join(' ', {selection_ids})",
        }))
        model.append(etree.Element(f"{{{MODEL}}}bind", {
            "nodeset": "/data/calculated_ids",
            "calculate": f"join(' ', {selection_ids})",
        }))
    if repeat_observer:
        [wrapper] = data.xpath("./*[local-name()='nova_selected_cases']")
        count = etree.Element(f"{{{space}}}observe_count")
        observer = etree.Element(f"{{{space}}}observer", {
            "{http://openrosa.org/javarosa}template": "",
        })
        etree.SubElement(observer, f"{{{space}}}open_records")
        etree.SubElement(observer, f"{{{space}}}note")
        wrapper.addprevious(count)
        # The authored data position stays the same in both insertions.
        # The control position alone determines which repeat builds first.
        wrapper.addprevious(observer)
        etree.SubElement(model, f"{{{MODEL}}}bind", {
            "nodeset": "/data/observe_count", "type": "xsd:int", "calculate": "1",
        })
        etree.SubElement(model, f"{{{MODEL}}}setvalue", {
            "ref": "/data/observer/open_records", "event": "jr-insert",
            "value": f"count({scope}/record_batch/case/@case_id)",
        })
        [body] = root.xpath("//*[local-name()='body']")
        [selection_control] = body.xpath(
            "./*[local-name()='group' and ./*[local-name()='repeat' and @nodeset='/data/nova_selected_cases/item']]",
        )
        observer_control = etree.Element(f"{{{MODEL}}}group")
        etree.SubElement(observer_control, f"{{{MODEL}}}label").text = "Observe the form"
        repeat_control = etree.SubElement(observer_control, f"{{{MODEL}}}repeat", {
            "nodeset": "/data/observer",
            "{http://openrosa.org/javarosa}count": "/data/observe_count",
            "{http://openrosa.org/javarosa}noAddRemove": "true()",
        })
        note = etree.SubElement(repeat_control, f"{{{MODEL}}}input", {"ref": "/data/observer/note"})
        etree.SubElement(note, f"{{{MODEL}}}label").text = "Optional note"
        if selected_first:
            selection_control.addnext(observer_control)
        else:
            selection_control.addprevious(observer_control)
    if inside_group:
        [selection] = data.xpath("./*[local-name()='nova_selected_cases']")
        section = etree.Element(f"{{{space}}}household_visit")
        selection.addprevious(section)
        section.append(selection)
        [body] = root.xpath("//*[local-name()='body']")
        [control] = body.xpath(
            "./*[local-name()='group' and ./*[local-name()='repeat' and @nodeset='/data/nova_selected_cases/item']]",
        )
        container = etree.Element(f"{{{MODEL}}}group", ref="/data/household_visit")
        etree.SubElement(container, f"{{{MODEL}}}label").text = "Household visit"
        control.addprevious(container)
        container.append(control)
        before = "/data/nova_selected_cases"
        after = "/data/household_visit/nova_selected_cases"
        for element in root.iter():
            for key, value in element.attrib.items():
                if before in value:
                    element.set(key, value.replace(before, after))

    with hq_check(config) as (unit, _):
        author, app_id, _ = _build_app(unit, editor_driver, etree.tostring(root, encoding="unicode"))

        def run_worker(stage):
            with worker_hq.serve(unit, document, app_id, runner=formplayer_runner, database=database, label=stage) as served:
                with served.run(stage):
                    web = apps.web(formplayer_runner, served)
                    form, selected, offered = _opened(web, "Batch update", choose=chosen[::-1])
                    [question] = [item for item in form["tree"] if item["type"] == "question"]
                    if stage == "published":
                        assert question["caption"] == "Record the visit for the linked case"
                    sent = len(served.hq.submissions)
                    if named_by_answer:
                        assert question["required"] == 1
                    answer = " Recalled " if named_by_answer else "Recalled"
                    reply = web.submit(form["session_id"], {question["ix"]: answer})
                    assert reply.get("status") == "success", reply
                    [submission] = served.hq.submissions[sent:]
                    submitted = etree.fromstring(submission.instance)
                    creates = [block for block in submitted.iter(CASE) if block.find(f"{CASE_NS}create") is not None]
                    expected_ids = [f"sample-note-{case_id}" for case_id in selected] if per_selected else ["batch-summary"]
                    if calculates_key:
                        expected_ids = [f"{key_prefix}Recalled"] * len(selected)
                    if fresh:
                        expected_ids = [block.get("case_id") for block in creates]
                        assert len(expected_ids) == len(set(expected_ids)) == len(selected)
                        assert all(case_id and len(case_id) == 36 for case_id in expected_ids)
                        initial_ids = submitted.findtext("{*}opening_ids")
                        calculated_ids = submitted.findtext("{*}calculated_ids")
                        evidence(f"fresh-case-ids-{stage}", {
                            "selected": selected, "generated": expected_ids,
                            "opening": initial_ids, "calculated": calculated_ids,
                        })
                        assert initial_ids == ""
                        assert calculated_ids.split() == expected_ids
                    if repeat_observer:
                        at_insert = submitted.findtext("{*}observer/{*}open_records")
                        evidence(f"case-count-in-jr-insert-{stage}", {
                            "selected_first": selected_first, "count": at_insert,
                        })
                        assert at_insert == (str(len(selected)) if selected_first else "0")
                    assert [block.get("case_id") for block in creates] == expected_ids, submission.instance
                    submitted_ids = [block.get("case_id") for block in submitted.iter(CASE)]
                    if per_selected:
                        expected_order = [case for picked, created in zip(selected, expected_ids)
                                          for case in ((created, picked) if note_first else (picked, created))]
                    else:
                        expected_order = selected + expected_ids if summary_last else expected_ids + selected
                    assert submitted_ids == expected_order, submission.instance
                    for index, case_id in enumerate(expected_ids):
                        stored = CommCareCase.objects.get_case(case_id, served.domain)
                        assert (stored.type, stored.name) == (
                            create_type, "Recalled" if named_by_answer else "Batch witness",
                        )
                        if link_case:
                            [connection] = stored.indices
                            expected_target = selected[index] if fresh else case_id.removeprefix("sample-note-")
                            assert connection.referenced_id == expected_target
                        else:
                            assert not stored.indices
                    for case_id in offered:
                        stored = CommCareCase.objects.get_case(case_id, served.domain)
                        if case_id in selected:
                            assert stored.case_json.get("village") == case_id
                    evidence(f"calculated-ids-{stage}", {
                        "selected": selected, "ids": expected_ids, "submission": submission.instance.decode(),
                    })

        run_worker("hq-source")
        later_review = republish_linked_form(
            author, replace(case_lists.BASE, configuration=config), app_id, 0, 0, VALUE,
            f"batch-{mode}" if fresh else "batch-calculated-id",
            capture_source=lambda held: evidence("reader-source", {"input": held}),
        )
        ops.builder_save(author, app_id, 0, 0)
        run_worker("published")
        later_review()


def test_hq_case_selection_preserves_punctuation_and_handles_delimited_case_keys(
    hq, editor_driver, formplayer_runner, formplayer_documents, evidence,
):
    from corehq.form_processor.models import CommCareCase

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    samples = [case for case in database.cases if case.case_type == "sample"]
    assert len(samples) >= 3
    full_id = "proof left"
    token_ids = ["proof", "left"]
    adjacent = "proof–neighbor"
    replacements = dict(zip(
        [case.case_id for case in samples[:3]], [full_id, *token_ids], strict=True,
    ))
    database = replace(database, cases=(
        *(replace(case, case_id=replacements[case.case_id])
          if case.case_id in replacements else case for case in database.cases),
        replace(samples[0], case_id=adjacent),
    ))
    config = Configuration(flags={"CASE_SEARCH_ADVANCED"}, privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    source = _shared_update_source(full_id, "", (), False, "sample")

    with hq_check(config) as (unit, _):
        author, app_id, _ = _build_app(unit, editor_driver, source)

        def observe(stage):
            with worker_hq.serve(unit, document, app_id, runner=formplayer_runner, database=database, label=stage) as served:
                with served.run(stage):
                    web = apps.web(formplayer_runner, served)
                    form, selected, _ = _opened(web, "Batch update", choose=[adjacent, full_id])
                    assert selected == [adjacent, full_id]
                    [question] = [item for item in form["tree"] if item["type"] == "question"]
                    if stage == "reopened":
                        assert question["caption"] == "Record the visit for the linked case"
                    reply = web.submit(form["session_id"], {question["ix"]: "Test"})
                    evidence(f"selected-case-space-reply-{stage}", reply)
                    assert reply.get("status") == "success", reply
                    [submission] = served.hq.submissions
                    submitted = etree.fromstring(submission.instance)
                    ids = [block.get("case_id") for block in submitted.iter(CASE)]
                    saved = {
                        case_id: CommCareCase.objects.get_case(case_id, served.domain).case_json.get("village")
                        for case_id in (adjacent, full_id, *token_ids)
                    }
                    evidence(f"selected-case-space-effects-{stage}", {"selection": selected, "targets": ids, "stored": saved})
                    assert ids == [adjacent, *token_ids]
                    assert saved == {adjacent: adjacent, full_id: None, **{key: key for key in token_ids}}

        observe("hq-source")
        later_review = republish_linked_form(
            author, replace(case_lists.BASE, configuration=config), app_id, 0, 0, VALUE,
            "batch-delimited-case-keys", capture_source=lambda held: evidence("reader-source", {"input": held}),
        )
        ops.builder_save(author, app_id, 0, 0)
        observe("reopened")
        later_review()
