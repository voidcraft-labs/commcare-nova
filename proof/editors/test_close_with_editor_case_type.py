"""A direct Save to Case close uses the selected case and keeps the editor label."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare, vellum
from proof.editors.conftest import write_evidence
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases.new_app import BASE
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

CASE = "{http://commcarehq.org/case/transaction/v2}"
VELLUM = "{http://commcarehq.org/xforms/vellum}"
JR = "{http://openrosa.org/javarosa}"


def test_saved_close_uses_the_selected_case_with_a_different_editor_label(hq, core_runner, editor_driver, tmp_path):
    configuration = replace(BASE.configuration, privileges={"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        registry.named_change("save_to_case_close_other_type")(author, app_id)
        form = operations.held_app(unit, app_id).modules[0].forms[1]
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
        source = etree.fromstring(saved.stored_source.encode())
        (block,) = [element for element in source.iter() if element.get(f"{VELLUM}role") == "SaveToCase"]
        assert block.get(f"{VELLUM}case_type") == "household"

        built = compare.build(unit, app_id, unit.record)
        assert not built.errors, built.errors
        selected_id = "selected-case"
        seeded = _case(selected_id, _create("case", "Selected record"))
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(seeded.encode()))
        with admitted(core_runner, arrange(built.files, tmp_path / "labeled-close")) as opened:
            assert opened["admitted"], opened["problems"]
            for clock, closes in (("2019-12-31T12:00:00Z", False), ("2026-01-01T12:00:00Z", True)):
                trace = core_runner.session(opened["app"], restore=etree.tostring(restore), clock=clock)
                (run,) = [
                    run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == form.xmlns
                ]
                assert run["end"] == "submitted", run
                body, _ = unmarked_submission(run)
                payload = etree.fromstring(body)
                (effect,) = payload.findall(f".//{{*}}again/{CASE}case")
                assert effect.get("case_id") == selected_id
                assert (effect.find(f"{CASE}close") is not None) is closes
                raw = operations.process_case_blocks(unit, _submission(seeded))
                assert raw.refusal is None
                received = operations.process_case_blocks(unit, body, cases=[raw.touched[selected_id].case])
                assert received.refusal is None
                record = received.touched[selected_id].case
                assert record.type == "case" and record.closed is closes


@pytest.mark.parametrize(("condition", "answers", "closes"), [
    ("/data/rounds/departed = 'yes'", (), False),
    ("/data/rounds/departed = 'yes'", ("yes",), True),
    ("/data/rounds/departed = 'yes'", ("yes", "yes"), True),
    ("/data/rounds/departed = 'yes'", ("yes", "no"), True),
    ("/data/rounds/departed = 'yes'", ("no", "yes"), False),
    ("/data/rounds/departed = 'yes'", ("", "yes"), None),
    ("count(/data/rounds/departed[. = 'yes']) > 0", ("no", "yes"), True),
], ids=["no-row", "one-row", "matching-rows", "first-matches", "second-matches", "uncached-rows", "counted-match"])
def test_close_condition_compares_one_repeat_value_or_counts_matching_rows(
    hq, core_runner, editor_driver, tmp_path, condition, answers, closes,
):
    from corehq import privileges

    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain

    count = len(answers)
    config = replace(BASE.configuration, privileges={"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        registry.named_change("save_to_case_close_other_type")(author, app_id)
        form = operations.held_app(unit, app_id).modules[0].forms[1]

        def configure(root, _form):
            data, = root.xpath("//*[local-name()='instance' and not(@src)]/*[1]")
            model, = root.xpath("//*[local-name()='model']")
            body, = root.xpath("//*[local-name()='body']")
            d = f"{{{etree.QName(data).namespace}}}"
            x = f"{{{etree.QName(model).namespace}}}"
            etree.SubElement(data, f"{d}row_count")
            etree.SubElement(model, f"{x}bind", {
                "nodeset": "/data/row_count", "type": "xsd:int", "calculate": str(count),
            })
            row = etree.SubElement(data, f"{d}rounds", {f"{JR}template": ""})
            etree.SubElement(row, f"{d}departed")
            attrs = {"nodeset": "/data/rounds/departed", "type": "xsd:string"}
            if count > 1:
                attrs["constraint"] = " or ".join(
                    f"(position(..) = {index} and . = '{answer}')"
                    for index, answer in enumerate(answers)
                )
            etree.SubElement(model, f"{x}bind", attrs)
            group = etree.SubElement(body, f"{x}group")
            etree.SubElement(group, f"{x}label").text = "Rounds"
            repeat = etree.SubElement(group, f"{x}repeat", {
                "nodeset": "/data/rounds", f"{JR}count": "/data/row_count", f"{JR}noAddRemove": "true()",
            })
            field = etree.SubElement(repeat, f"{x}input", {"ref": "/data/rounds/departed"})
            etree.SubElement(field, f"{x}label").text = "Departed"
            [close] = root.xpath("//*[local-name()='bind' and contains(@nodeset, '/again/case/close')]")
            close.set("relevant", condition)

        ops.set_form_source(author, app_id, 0, 1, configure, what="conditional close from repeat answers")
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
        kept = etree.fromstring(saved.stored_source.encode())
        assert kept.xpath("//*[local-name()='bind' and contains(@nodeset, '/again/case/close')]/@relevant") == [condition]
        selected_id = "selected-case"
        seeded = _case(selected_id, _create("case", "Selected record"))
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(seeded.encode()))
        table = load_answer_table()
        table["novaKinds"]["departed-witness"] = ["yes", "no"]
        table["repeats"]["add"] = 0

        def worker(stage):
            build = compare.build(unit, app_id, unit.record)
            assert not build.errors, build.errors
            with admitted(core_runner, arrange(build.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                trace = core_runner.session(
                    opened["app"], restore=etree.tostring(restore), answer_table=table,
                    question_kinds={"/data/rounds/departed": "departed-witness"},
                )
                [run] = [run for run in trace["runs"]
                         if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                written = ''.join(answer or 'empty' for answer in answers)
                write_evidence(f"repeat-close-worker-{stage}-{count}-{written}-{closes}", run)
                if closes is None:
                    assert run["end"] == "form-error" and "XPath nodeset has more than one node" in str(run), run
                    return
                assert run["end"] == "submitted", run
                body, _ = unmarked_submission(run)
                payload = etree.fromstring(body)
                actual = tuple(node.text or "" for node in payload.findall("{*}rounds/{*}departed"))
                assert actual == answers
                [effect] = payload.findall(f".//{{*}}again/{CASE}case")
                assert effect.get("case_id") == selected_id
                assert (effect.find(f"{CASE}close") is not None) is closes
                initial = operations.process_case_blocks(unit, _submission(seeded))
                assert initial.refusal is None
                result = operations.process_case_blocks(unit, body, cases=[initial.touched[selected_id].case])
                assert result.refusal is None
                assert result.touched[selected_id].case.closed is closes

        worker("original")
        if count > 1:
            return
        identities = [(menu.unique_id, [(entry.unique_id, entry.xmlns) for entry in menu.forms])
                      for menu in operations.held_app(unit, app_id).modules]
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, "bounded-repeat@example.invalid", edit_locations=True)
            replies = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(replies, data, media, BASE, claims="full")
        write_evidence(f"bounded-repeat-reader-source-{count}", source)
        request = {"id": f"bounded-repeat-{count}", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading.get("findings")
        [departure] = [field for field in reading["held"][0]["found"]["fields"].values()
                       if field["id"] == "departed"]
        [publication] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateField", "uuid": departure["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": "Did the member leave?"}]}},
            }],
        }}])
        application = publication["application"]
        with author.step("publish-bounded-repeat"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        reopened = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert reopened.loaded and reopened.saved and "Did the member leave?" in reopened.stored_source, reopened
        current = operations.held_app(unit, app_id)
        assert [(menu.unique_id, [(entry.unique_id, entry.xmlns) for entry in menu.forms])
                for menu in current.modules] == identities
        worker("reopened")
