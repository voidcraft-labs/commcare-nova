"""A wildcard child comparison cannot select the one matching household by name.

Core's XPathEqExpr unpacks each operand. The case has several children even
when it has no custom properties, so the comparison needs a named child.
"""

import base64
import json

import pytest
from lxml import etree

from proof.checks import parity
from proof.checks.xpath_tree import same
from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.test_session import form_step
from proof.editors import test_retained_case_links as links, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_advanced_index_identifier import LOOKUP_FORM, _worker_case, _worker_database
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_type_expression import (
    CASE, CONFIGURATION, VELLUM, _built_archive, _publish_one_form_app,
)
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.search_worker_pattern import matched_search_read
from proof.matrix.variants.questions import _block
from proof.observe import casedata
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission


def _source(xmlns, target, *, label="Household name"):
    data, binds = _block(
        "later", "household", "<update><seen/></update>", target,
        [("update/seen", 'calculate="\'yes\'"')],
    )
    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="{VELLUM}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Visit</h:title><model>
        <instance><data xmlns="{xmlns}" name="Visit" uiVersion="1" version="1">
          <nova_operations>{data}</nova_operations><full_name/>
        </data></instance>
        <instance src="jr://instance/casedb" id="casedb"/>
        <bind nodeset="/data/full_name" type="xsd:string"/>
        {binds}
        <itext><translation lang="en" default="">
          <text id="full_name-label"><value>{label}</value></text>
        </translation></itext>
      </model></h:head>
      <h:body>
        <group ref="/data/nova_operations"/>
        <input ref="/data/full_name"><label ref="jr:itext('full_name-label')"/></input>
      </h:body>
    </h:html>"""


def _restore(block):
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    restore.remove(restore.find(f"{{{CASE}}}case"))
    restore.append(etree.fromstring(block.encode()))
    return etree.tostring(restore)


def test_reading_a_missing_child_can_change_a_later_count(core_runner):
    # XPathLazyNodeset.unpack resolves a direct scalar read without expanding
    # the path. StorageBackedChildElement.getChild caches the missing child.
    # Counting a named path instead asks its multiplicity and adds nothing.
    block = _case("selected", _create("household", "Ada") + "<update><stored_blank/></update>")
    row = "instance('casedb')/casedb/case"
    expressions = [
        f"string({row}[@case_id = 'selected']/missing)",
        f"count({row}/stored_blank)", f"count({row}/missing)", f"count({row}/*)",
        f"string({row}/missing)", f"count({row}/*)", f"count({row}/missing)",
        f"string({row}/missing)", f"count({row}/*)",
    ]
    found = core_runner.evaluate(
        formBase64=base64.b64encode(LOOKUP_FORM).decode(), restoreBase64=base64.b64encode(_restore(block)).decode(),
        expressions=expressions,
    )
    assert [item.get("value") for item in found["values"]] == ["", "1", "0", "7", "", "8", "1", "", "8"], found

    # XpathCoalesceFunc requests eager argument evaluation even when its
    # first value is known. A path alone is lazy, string(path) unpacks it.
    # Neither if nor cond evaluates the unused arm. Confirm membership as
    # well as the displayed count after each change.
    block = _case("selected", _create("household", "Ada"))
    found = core_runner.evaluate(
        formBase64=base64.b64encode(LOOKUP_FORM).decode(), restoreBase64=base64.b64encode(_restore(block)).decode(),
        expressions=[
            f"count({row}/*)",
            f"concat(coalesce('known', {row}/phone), '/', count({row}/*))",
            f"concat(if(false(), string({row}/phone), 'known'), '/', count({row}/*))",
            f"concat(cond(false(), string({row}/phone), 'known'), '/', count({row}/*))",
            f"count({row}/phone)",
            f"concat(coalesce('known', string({row}/phone)), '/', count({row}/*))",
            f"count({row}/phone)",
            f"concat(coalesce('known', coalesce({row}/other, 'fallback')), '/', count({row}/*))",
            f"count({row}/other)",
            # A bare path waits for concat to consume it, after count.
            # Wrapping the choice in string forces either answer first.
            f"concat(if({row}/case_name = 'Bea', string({row}/desk), {row}/desk), '/', count({row}/*))",
            f"count({row}/desk)",
            f"concat(string(if({row}/case_name = 'Bea', string({row}/home), {row}/home)), '/', count({row}/*))",
            f"count({row}/home)",
            f"concat(string(if({row}/case_name = 'Ada', string({row}/work), {row}/work)), '/', count({row}/*))",
            f"count({row}/work)",
        ],
    )
    assert [item.get("value") for item in found["values"]] == [
        "6", "known/6", "known/6", "known/6", "0", "known/7", "1", "known/8", "1",
        "/8", "1", "/10", "1", "/11", "1",
    ], found


def test_case_position_requires_a_reference_and_sleep_runs_before_display(core_runner):
    """A filter's row ordinal and an optional child's own position are
    different inputs. A delay in a cell is observable even if printing the
    cell would produce the same name without it.
    """
    row = "instance('casedb')/casedb/case"
    for update in ("", "<update><phone/></update>"):
        block = _case("selected", _create("patient", "Ada") + update)
        result = core_runner.evaluate(
            formBase64=base64.b64encode(LOOKUP_FORM).decode(),
            restoreBase64=base64.b64encode(_restore(block)).decode(),
            expressions=[
                f"count({row}[position() = 1])",
                f"count({row}[position(phone) >= 0])",
                f"string(sleep(1, {row}/case_name))",
                # A negative wait reaches Thread.sleep. A pass-through
                # implementation would instead return Ada again.
                f"string(sleep(-1, {row}/case_name))",
            ],
        )
        ordinal, child, waited, invalid = result["values"]
        assert ordinal.get("value") == "1", result
        if update:
            assert child.get("value") == "1", result
        else:
            assert child["error"]["class"] == "org.javarosa.xpath.XPathTypeMismatchException", result
            assert "position" in child["error"]["message"] and "empty" in child["error"]["message"], result
        assert waited.get("value") == "Ada", result
        assert invalid["error"]["class"] == "java.lang.IllegalArgumentException", result


def test_one_case_has_different_child_counts_in_a_search_and_a_restore(hq, core_runner):
    """Use the CaseDBFixture that HQ's case_search.utils returns and the
    OTA restore of the very same case. Core evaluates each row in place.
    """
    from casexml.apps.case.fixtures import CaseDBFixture

    database = _worker_database(_worker_case("selected", "household", "Ada"))
    with hq_check(CONFIGURATION) as (state, _):
        fixture = CaseDBFixture(casedata.hq_cases(database, state.domain)).fixture
        [case] = etree.fromstring(fixture)
        assert case.get("case_id") == "selected"
        assert {child.tag for child in case} == {"case_name", "last_modified", "date_opened"}
        model = LOOKUP_FORM.replace(b"</model>", b'<instance id="results">' + fixture + b"</instance></model>")
        expressions = [
            expression
            for row in ("instance('casedb')/casedb/case", "instance('results')/results/case")
            for expression in (f"string({row}/@case_id)", f"count({row}/*)", f"count({row}[count(*) > 5])")
        ]
        found = core_runner.evaluate(
            formBase64=base64.b64encode(model).decode(),
            restoreBase64=base64.b64encode(casedata.restore(database, state.domain)).decode(),
            expressions=expressions,
        )
        assert [result.get("value") for result in found["values"]] == ["selected", "6", "1", "selected", "3", "0"], found


def _check_update(state, run, block, *, missing_answer=None):
    step = form_step(run)
    [case] = etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case")
    assert case.get("case_id") == ("selected" if missing_answer is None else "")
    assert case.findtext("{*}update/{*}seen") == "yes"
    seed = operations.process_case_blocks(state, _submission(block))
    assert seed.refusal is None
    submission, _ = unmarked_submission(run)
    result = operations.process_case_blocks(state, submission, cases=[seed.touched["selected"].case])
    if missing_answer is not None:
        return links._blank_id_refusal(run, result, missing_answer)
    assert run["end"] == "submitted", run
    assert etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id='selected']/seen/text()") == ["yes"]
    assert result.refusal is None
    assert result.touched["selected"].case.case_json["seen"] == "yes"
    return {"worker": step, "hq": result.touched["selected"].case.case_json}


@pytest.mark.parametrize("child", ["*", "case_name"], ids=["all-children", "name"])
def test_single_household_target(hq, core_runner, editor_driver, tmp_path, child):
    target = f"instance('casedb')/casedb/case[@case_type = 'household' and {child} = /data/full_name]/@case_id"
    with hq_check(CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, _source(form.xmlns, target), "find a household")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source and not saved.page_errors, saved
        source = etree.fromstring(saved.stored_source.encode())
        assert source.xpath(
            "//*[local-name()='bind' and @nodeset='/data/nova_operations/later/case/@case_id']/@calculate"
        ) == [target]
        block = _case("selected", _create("household", "Ada"))
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as opened:
            assert opened["admitted"], opened["problems"]
            # With no candidate of this type the comparison never runs.
            # The unconditional update still submits an empty ID.
            other = _case("selected", _create("clinic", "Ada"))
            miss = _survey_run(
                core_runner, opened["app"], form, {"/data/full_name": "Ada"}, restore=_restore(other),
            )
            _check_update(state, miss, other, missing_answer="Ada")
            run = _survey_run(
                core_runner, opened["app"], form, {"/data/full_name": "Ada"}, restore=_restore(block),
            )
        step = form_step(run)
        if child == "*":
            # FormDef.initialize calculates the ID before the first answer.
            assert run["end"] == "form-did-not-open" and "submission" not in step, run
            error = step["error"]
            assert error["class"] == "org.javarosa.xpath.XPathTypeMismatchException", error
            assert "XPath nodeset has more than one node" in error["message"], error
            return
        _check_update(state, run, block)


def _check_target(source, read):
    # The claim belongs to the case ID bind itself, even when a writer moves
    # the question relative to the operations group.
    key = "xform:model/bind"
    uses = parity.source_uses(json.loads(source["source"]["body"]))
    [bind] = [use for use in uses.uses if use.key == key and use.artifact == "form:0.0"
              and use.at.element.get("nodeset", "").endswith("/case/@case_id")]
    assert same(bind.at.element.get("calculate"), links.PARENT)
    records = parity.records_of(read["claims"])
    assert [(r.entry, r.standing) for r in records
            if (r.artifact, r.where, r.key) == (bind.artifact, bind.where, key)] == [(parity.SAVE_TO_CASE_UPDATE, "held")]
    doc = read["held"][0]["found"]
    [form] = doc["forms"].values()
    [operation] = form["caseOperations"]
    assert (operation["action"], operation["caseType"], operation["target"]["kind"]) == (
        "update", "household", "expression",
    )
    return doc


def test_typed_household_id_target_survives_both_publishes(hq, core_runner, editor_driver, tmp_path):
    with hq_check(links.CONFIGURATION) as (state, record):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Visits")
        form_id = ops.upload_form_source(
            author, app_id, 0, 0, lambda _: _source("http://example.org/visit", links.PARENT, label="Household ID"),
            "household-visit",
        )
        capture = links._source_reader(author, app_id)
        target = {"appId": app_id, "domain": state.domain, "keepDocument": True}
        block = _case("selected", _create("household", "Ada"))
        label = "ID of the household visited"
        adopted = None
        for stage in ("source", "first", "edited"):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            labels = etree.fromstring(saved.stored_source.encode()).xpath("//*[local-name()='value']/text()")
            assert (label if stage == "edited" else "Household ID") in labels
            form = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (form.unique_id, form.xmlns) == (form_id, "http://example.org/visit")
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                for answer in ("selected", "missing"):
                    run = _survey_run(
                        core_runner, opened["app"], form, {"/data/full_name": answer}, restore=_restore(block),
                    )
                    observed = _check_update(state, run, block, missing_answer=answer if answer == "missing" else None)
                    write_evidence(f"household-id-{stage}-{answer}", observed)

            source = capture()
            if adopted:
                source["appId"] = f"household-target-{stage}"
            [read] = retain.run_bundle([{
                "id": f"household-target-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
                "emitApplication": target,
            }])
            assert read["kind"] == "read", read.get("findings", read)
            fresh = _check_target(source, read)
            changes = read["firstPublish"]
            assert "forms-and-settings-rewritten" in changes
            assert set(changes) == {change["id"] for change in read["firstPublishPlaces"]}
            assert set(changes) <= {"forms-and-settings-rewritten", "incomplete-forms-tile-hidden",
                                    "list-settings-respelled", "form-titles-written"}, changes
            write_evidence(f"household-id-{stage}-review", {"changes": read["firstPublishPlaces"], "doc": fresh})
            if not adopted:
                adopted = read["document"]
                assert adopted["doc"] == {key: value for key, value in fresh.items() if key != "fieldParent"}
            else:
                assert fresh["moduleOrder"] != adopted["doc"]["moduleOrder"]
                if stage == "edited":
                    matched_search_read("household-target-edited-matched", source, adopted)
                    return
                [question] = [field for field in adopted["doc"]["fields"].values() if field["id"] == "full_name"]
                edit = {"kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                        "patch": {"label": {"parts": [{"kind": "text", "text": label}]}}}
                read = matched_search_read("household-target-first-matched", source, adopted,
                                           publish={**target, "mutations": [edit]})
                adopted = read["document"]
            app = read["application"]
            with author.step(f"publish-household-target-{stage}"):
                reply = operations.apply_upload(state, nova_shaped_upload(app, app["name"], app_id=app_id))
            assert reply.status == 200 and reply.response["success"] and reply.response["app_id"] == app_id, reply
