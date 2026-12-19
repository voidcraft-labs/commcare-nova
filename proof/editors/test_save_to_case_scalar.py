"""A repeated answer cannot supply a single case name. A blank owner update is meaningful."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.test_session import form_step
from proof.editors import test_retained_case_links as links, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import CASE, _survey_run, _survey_with_case_change
from proof.editors.test_save_to_case_owner_condition import _form_source, _observe
from proof.editors.test_save_to_case_type_expression import _built_archive, _publish_one_form_app, _source
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_questions import BASE
from proof.matrix.search_worker_pattern import matched_search_read
from proof.matrix.variants.questions import _block
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission


def test_a_single_case_name_cannot_take_several_repeat_rows(hq, core_runner, editor_driver, tmp_path):
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        variant = "save_to_case_name_from_several_repeat_rows"
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as opened:
            assert opened["admitted"], opened["problems"]
            for size in ("1", "2"):
                run = _survey_run(core_runner, opened["app"], form, {
                    "/data/full_name": "Household", "/data/age": "30",
                    "/data/household_size": size, "/data/members/member_name": "Member",
                })
                step = form_step(run)
                write_evidence(f"case-name-{size}-members", step)
                if size == "2":
                    assert run["end"] == "form-error", run
                    error = step["error"]
                    assert error["class"] == "org.javarosa.xpath.XPathTypeMismatchException", error
                    assert "XPath nodeset has more than one node" in error["message"], error
                    continue
                assert run["end"] == "submitted", run
                submitted, _ = unmarked_submission(run)
                [created] = [case for case in etree.fromstring(submitted).iter(f"{CASE}case")
                             if case.find(f"{CASE}create") is not None]
                receipt = operations.process_case_blocks(state, submitted)
                assert receipt.refusal is None, receipt
                server = receipt.touched[created.attrib["case_id"]].case
                assert server.name == created.findtext(f"{CASE}create/{CASE}case_name") == "Member"
                assert server.case_json["head"] == "Household"


def test_a_blank_owner_still_has_an_effect_after_both_publishes(hq, core_runner, editor_driver, tmp_path):
    with hq_check(links.CONFIGURATION) as (state, record):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Transfers")
        xmlns = "http://example.org/ownership"
        form_id = ops.upload_form_source(
            author, app_id, 0, 0, lambda _: _form_source(xmlns, "update", owner_value="", owner_last=True),
            "owner-transfer",
        )
        capture = links._source_reader(author, app_id)
        target = {"appId": app_id, "domain": state.domain, "keepDocument": True}
        document = None
        for stage in ("source", "first", "edited"):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            form = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (form.unique_id, form.xmlns) == (form_id, xmlns)
            label = "Transfer decision" if stage == "edited" else "Decision"
            assert label in etree.fromstring(saved.stored_source.encode()).xpath("//*[local-name()='value']/text()")
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                kept = _observe(state, core_runner, opened["app"], form, "keep", "update")
                sent = _observe(state, core_runner, opened["app"], form, "transfer", "update")
                assert kept == (None, "old-owner", "old-owner")
                assert sent[:2] == ("", "") and sent[2] and sent[2] != "old-owner", sent

            source = capture()
            if document:
                source["appId"] = f"blank-owner-{stage}"
            [read] = retain.run_bundle([{
                "id": f"blank-owner-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
                **({"emitApplication": target} if not document else {}),
            }])
            assert read["kind"] == "read", read.get("findings", read)
            fresh = read["held"][0]["found"]
            [held] = fresh["forms"].values()
            [operation] = held["caseOperations"]
            assert operation["placement"]["nativeOwnerUpdate"] == {"position": 1, "raw": True}
            assert operation["owner"]["term"]["value"] == ""
            assert operation["ownerCondition"]["right"]["term"]["value"] == "transfer"
            assert set(read["firstPublish"]) <= {
                "forms-and-settings-rewritten", "incomplete-forms-tile-hidden",
                "list-settings-respelled", "form-titles-written",
            }, read["firstPublish"]
            write_evidence(f"blank-owner-{stage}", {
                "operation": operation, "kept": kept, "sent": sent, "review": read["firstPublishPlaces"],
            })
            if document:
                assert fresh["moduleOrder"] != document["doc"]["moduleOrder"]
                if stage == "edited":
                    matched_search_read("blank-owner-edited-matched", source, document)
                    return
                [question] = [field for field in document["doc"]["fields"].values() if field["id"] == "decision"]
                edit = {"kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                        "patch": {"label": {"parts": [{"kind": "text", "text": "Transfer decision"}]}}}
                read = matched_search_read("blank-owner-first-matched", source, document,
                                           publish={**target, "mutations": [edit]})
            document = read["document"]
            app = read["application"]
            with author.step(f"publish-blank-owner-{stage}"):
                reply = operations.apply_upload(state, nova_shaped_upload(app, app["name"], app_id=app_id))
            assert reply.status == 200 and reply.response["success"] and reply.response["app_id"] == app_id, reply


@pytest.mark.parametrize("action", ["update", "close"])
def test_a_fresh_id_does_not_put_its_case_on_the_device(hq, core_runner, editor_driver, tmp_path, action):
    with hq_check(links.CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        inner = "<close/>" if action == "close" else "<update><visited/></update>"
        rows = [] if action == "close" else [("update/visited", 'calculate="&apos;yes&apos;"')]
        block, binds = _block("visit", "visit", inner, "current()/../../../make_case/case/@case_id", rows, "/data")
        for when in ("after", "before"):
            xml = _source(form.xmlns, "'visit'").replace("<itext>", f"{binds}<itext>")
            if when == "before":
                xml = xml.replace("<make_case ", f"{block}<make_case ")
            else:
                xml = xml.replace("</make_case>", f"</make_case>{block}")
            _patched(state, app_id, form.unique_id, xml, f"{action} {when} create")
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / when)) as opened:
                assert opened["admitted"], opened["problems"]
                run = _survey_run(core_runner, opened["app"], form, {"/data/selection": "visit"})
            step = form_step(run)
            if when == "after":
                assert run["end"] == "submitted", run
            else:
                assert run["end"] == "submission-refused", run
                assert "Unable to update or close case" in step["processing"]["message"], step
            raw, _ = unmarked_submission(run)
            first, second = etree.fromstring(raw).iter(f"{CASE}case")
            case_id = first.get("case_id")
            assert case_id and case_id == second.get("case_id")
            assert (first.find(f"{CASE}create") is not None) == (when == "after")
            received = operations.process_case_blocks(state, raw)
            assert received.refusal is None, received
            result = received.touched[case_id].case
            assert result.type == "visit" and result.closed == (action == "close")
            if action == "update":
                assert result.case_json["visited"] == "yes"
            write_evidence(f"fresh-{action}-{when}", {"step": step, "server": result.case_json})
