"""Relative Text answers have different contexts at form opening and at a case update."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.test_session import form_step
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_left_empty import EMPTY_ID, STRUCTURE
from proof.editors.test_save_to_case_type_expression import CASE, CONFIGURATION, _built_archive, _source
from proof.editors.test_save_to_case_worker_condition import PATH, WORKER_CASE, WRAPPER, _form_source, _initial
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.hq.test_case_processing import _submission
from proof.matrix import ops, registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.variants.questions import _block
from proof.observe.hqside import _patched
from proof.observe.manifest import expression_tree
from proof.observe.sessions import admitted, unmarked_submission

CASE_ID = "/data/make_case/case/@case_id"
BLANK_ID = "questions/savetocase-create-at-the-form-root-whose-authored-case-id-xpath"


def _round_trip(state, record, editor_driver, core_runner, tmp_path, base, source, observe, *, refusal=None):
    """Save in Vellum, publish unchanged, then rename the answer in Nova and publish again."""
    from corehq import privileges

    author = Authoring(state, {}, base.id, editor_driver, state.operation)
    app_id = _pages.new_app(author)
    _pages.new_survey_module(author, app_id, name="Visits")
    menu = operations.held_app(state, app_id).get_module(0)
    form = menu.get_form(0)
    original = menu.unique_id, form.unique_id, form.xmlns
    _patched(state, app_id, form.unique_id, source(form.xmlns), "relative answer in Save to Case")
    with state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        with author.step("relative-answer-reader"):
            credential = operations.seed_api_user(state, "visit-reader@example.invalid", edit_locations=True)

    target = {"appId": app_id, "domain": state.domain}
    readings = []
    for stage, name in (("hq-source", "selection"), ("unchanged", "selection"), ("renamed", "visit_code")):
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        current = operations.held_app(state, app_id).get_module(0)
        held = current.get_form(0)
        assert (current.unique_id, held.unique_id, held.xmlns) == original
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
            assert admission["admitted"], admission["problems"]
            observe(etree.fromstring(saved.stored_source.encode()), admission["app"], held, name)

        with state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        inputs = retain.reading_input(answers, project, media, base, claims="full")
        request = {
            "id": f"relative-answer-{stage}", "mode": "first-read", "input": inputs,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        if stage == "hq-source" and refusal is None:
            request["emitApplication"] = target
        [reading] = retain.run_bundle([request])
        if refusal is not None:
            assert reading["kind"] == "account" and [f["code"] for f in reading["findings"]] == [refusal], reading
            return []
        assert reading["kind"] == "read", reading.get("findings")
        doc = reading["held"][0]["found"]
        [field] = [item for item in doc["fields"].values() if item["id"] == name]
        assert field["kind"] == "text"
        [held_form] = doc["forms"].values()
        [operation] = held_form["caseOperations"]
        answer = {"kind": "term", "term": {"kind": "field", "uuid": field["uuid"], "spelling": "relative"}}
        readings.append((operation, answer))
        if stage == "renamed":
            break
        if stage == "unchanged":
            [reading] = retain.run_bundle([{
                **request, "id": "relative-answer-edit", "emitApplication": {**target, "mutations": [{
                    "kind": "updateField", "targetKind": "text", "uuid": field["uuid"], "patch": {"id": "visit_code"},
                }]},
            }])
            assert reading["kind"] == "read", reading.get("findings")
        application = reading["application"]
        with author.step(f"publish-relative-answer-{stage}"):
            sent = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"], sent
    return readings


@pytest.mark.parametrize("key", [
    "current()/../../../make_case/case/@case_id",
    "concat(/data/make_case/case/@case_id, 'x')",
], ids=["allocated", "derived"])
def test_case_lookup_cannot_see_a_fresh_id(hq, core_runner, editor_driver, tmp_path, key):
    """A direct read of this case ID works. The same ID in a selector gives no restored case."""
    from casexml.apps.case.exceptions import IllegalCaseId

    selector = f"instance('casedb')/casedb/case[@case_id = {key} and @case_type = 'visit']/@case_id"

    def source(xmlns):
        block, binds = _block("again", "visit", "<update><outcome/></update>", selector,
                              [("update/outcome", 'calculate="/data/selection"')], "/data")
        xml = _source(xmlns, "'visit'").replace("</make_case>", f"</make_case>{block}")
        xml = xml.replace("</instance>", '</instance><instance id="casedb" src="jr://instance/casedb"/>')
        return xml.replace("<itext>", f"{binds}<itext>")

    def observe(stored, app, form, name):
        [bind] = stored.findall(f".//{{{XFORMS}}}bind[@nodeset='/data/again/case/@case_id']")
        assert expression_tree(bind.attrib["calculate"]) == expression_tree(selector)
        run = _survey_run(core_runner, app, form, {f"/data/{name}": "Recorded"})
        assert run["end"] == "submission-refused", run
        step = form_step(run)
        write_evidence("fresh-lookup", step)
        assert step["processing"]["class"] == STRUCTURE and EMPTY_ID in step["processing"]["message"]
        submission, _ = unmarked_submission(run)
        created, updated = etree.fromstring(submission).iter(f"{{{CASE}}}case")
        assert created.get("case_id") and not updated.get("case_id")
        assert updated.findtext(f"{{{CASE}}}update/{{{CASE}}}outcome") == "Recorded"
        applied = operations.process_case_blocks(state, submission)
        assert isinstance(applied.refusal, IllegalCaseId) and not applied.touched

    with hq_check(CONFIGURATION) as (state, record), hq_redis.shared(None):
        _round_trip(
            state, record, editor_driver, core_runner, tmp_path, registry.base("hq-case-management"), source, observe,
            refusal="questions/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself",
        )


@pytest.mark.parametrize("initialized", [True, False], ids=["initialized", "blank"])
def test_relative_ready_case_id_uses_the_opening_answer(hq, core_runner, editor_driver, tmp_path, initialized):
    from casexml.apps.case.exceptions import IllegalCaseId

    def source(xmlns):
        root = etree.fromstring(_source(xmlns, "'visit'").encode())
        [action] = root.findall(f".//{{{XFORMS}}}setvalue")
        action.set("value", "../../../selection")
        if initialized:
            action.addprevious(etree.Element(f"{{{XFORMS}}}setvalue", ref="/data/selection",
                                             event="xforms-ready", value="'opening-id'"))
        return etree.tostring(root, encoding="unicode")

    def observe(stored, app, form, name):
        question = f"/data/{name}"
        ready = [(action.get("ref"), action.get("value")) for action in stored.iter(f"{{{XFORMS}}}setvalue")
                 if action.get("event") == "xforms-ready" and action.get("ref") in (question, CASE_ID)]
        expected = [(question, "'opening-id'")] if initialized else []
        assert ready == [*expected, (CASE_ID, f"../../../{name}")]
        run = _survey_run(core_runner, app, form, {question: "later-id"})
        assert run["end"] == ("submitted" if initialized else "submission-refused"), run
        submission, _ = unmarked_submission(run)
        sent = etree.fromstring(submission)
        assert sent.findtext(f"{{*}}{name}") == "later-id"
        [case] = sent.findall(f"{{*}}make_case/{{{CASE}}}case")
        assert case.attrib["case_id"] == ("opening-id" if initialized else "")
        applied = operations.process_case_blocks(state, submission)
        step = form_step(run)
        if not initialized:
            assert step["processing"]["class"] == STRUCTURE and EMPTY_ID in step["processing"]["message"]
            assert isinstance(applied.refusal, IllegalCaseId) and not applied.touched
            return
        [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_type='visit']")
        assert device.get("case_id") == "opening-id"
        assert applied.refusal is None and list(applied.touched) == ["opening-id"]
        assert applied.touched["opening-id"].case.type == "visit"

    with hq_check(CONFIGURATION) as (state, record), hq_redis.shared(None):
        readings = _round_trip(state, record, editor_driver, core_runner, tmp_path,
                               registry.base("hq-case-management"), source, observe,
                               refusal=None if initialized else BLANK_ID)
        for operation, answer in readings:
            assert operation["target"] == {"kind": "new", "expr": answer}


def test_relative_worker_update_keeps_answer_presence(hq, core_runner, editor_driver, tmp_path):
    """A visible blank clears the property. A hidden answer or a declined update leaves it alone."""
    path = f"{PATH}/update/visits"

    def source(xmlns):
        root = etree.fromstring(_form_source(xmlns).encode())
        model = root.find(f".//{{{XFORMS}}}model")
        model.find(f"{{{XFORMS}}}instance")[0].insert(1, etree.Element(f"{{{xmlns}}}selection"))
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/selection", type="xsd:string",
                         relevant="/data/decision != 'hidden'")
        control = etree.Element(f"{{{XFORMS}}}input", ref="/data/selection")
        etree.SubElement(control, f"{{{XFORMS}}}label").text = "Visit code"
        root.find("{*}body").insert(1, control)
        model.find(f"{{{XFORMS}}}bind[@nodeset='{WRAPPER}']").set("relevant", "/data/decision != 'skip'")
        bind = model.find(f"{{{XFORMS}}}bind[@nodeset='{path}']")
        bind.set("calculate", "../../../../../../selection")
        bind.set("relevant", "count(../../../../../../selection) > 0 and /data/decision != 'keep'")
        return etree.tostring(root, encoding="unicode")

    def observe(stored, app, form, name):
        [bind] = stored.findall(f".//{{{XFORMS}}}bind[@nodeset='{path}']")
        value = f"../../../../../../{name}"
        assert bind.get("calculate") == value
        assert bind.get("relevant") == f"count({value}) > 0 and /data/decision != 'keep'"
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(_initial().encode()))
        for decision, answer, written in (
            ("save", "clinic", "clinic"),
            ("save", "", ""),
            ("keep", "clinic", None),
            ("hidden", "clinic", None),
        ):
            answers = {"/data/decision": decision, f"/data/{name}": answer}
            run = _survey_run(core_runner, app, form, answers, restore=etree.tostring(restore))
            assert run["end"] == "submitted", run
            submission, _ = unmarked_submission(run)
            sent = etree.fromstring(submission)
            assert sent.findtext(f"{{*}}{name}") == (None if decision == "hidden" else answer)
            [block] = sent.iter(f"{{{CASE}}}case")
            assert block.get("case_id") == WORKER_CASE
            assert block.findtext(f"{{{CASE}}}update/{{{CASE}}}visits") == written
            expected = "before" if written is None else written
            [device] = etree.fromstring(form_step(run)["caseDb"].encode()).xpath("case[@case_id=$id]", id=WORKER_CASE)
            assert device.findtext("visits") == expected
            seeded = operations.process_case_blocks(state, _submission(_initial()))
            assert seeded.refusal is None
            applied = operations.process_case_blocks(state, submission, cases=[seeded.touched[WORKER_CASE].case])
            assert applied.refusal is None
            assert applied.touched[WORKER_CASE].case.case_json["visits"] == expected

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(registry.base("hq-case-management"), configuration=config, declaration=None)
    with hq_check(config) as (state, record), hq_redis.shared(None):
        readings = _round_trip(state, record, editor_driver, core_runner, tmp_path, base, source, observe)
        for operation, answer in readings:
            [write] = operation["writes"]
            assert write["property"] == "visits" and write["value"] == answer
            assert write["condition"]["kind"] == "neq"


def _number_formulas(name):
    return {
        "by_number": "if(/data/amount = '01', 'first', if(/data/amount = '02', 'second', 'other'))",
        "by_answer": f"if(../../../../{name} = /data/amount, 'yes', 'no')",
        "in_range": "if(/data/amount >= '01' and /data/amount < '02', 'yes', 'no')",
        "by_text": f"if(../../../../{name} = '1', 'yes', 'no')",
        "by_choices": "if(/data/codes = 1, 'yes', 'no')",
        "by_day": "if(now() < 200000, 'yes', 'no')",
    }


def _saved_numbers_source(xmlns):
    root = etree.fromstring(_source(xmlns, "'visit'").encode())
    model = root.find(f".//{{{XFORMS}}}model")
    make_case = model.find(f"{{{XFORMS}}}instance")[0].find("{*}make_case")
    make_case.addprevious(etree.Element(f"{{{xmlns}}}amount"))
    control = etree.SubElement(root.find("{*}body"), f"{{{XFORMS}}}input", ref="/data/amount")
    etree.SubElement(control, f"{{{XFORMS}}}label").text = "Amount"
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/amount", type="xsd:int")
    make_case.addprevious(etree.Element(f"{{{xmlns}}}codes"))
    choices = etree.SubElement(root.find("{*}body"), f"{{{XFORMS}}}select", ref="/data/codes")
    etree.SubElement(choices, f"{{{XFORMS}}}label").text = "Codes"
    for code, label in (("01", "One"), ("2", "Two")):
        item = etree.SubElement(choices, f"{{{XFORMS}}}item")
        etree.SubElement(item, f"{{{XFORMS}}}label").text = label
        etree.SubElement(item, f"{{{XFORMS}}}value").text = code
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/codes", type="xsd:string")
    update = etree.SubElement(make_case.find(f"{{{CASE}}}case"), f"{{{CASE}}}update")
    for key, formula in _number_formulas("selection").items():
        etree.SubElement(update, f"{{{CASE}}}{key}")
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"/data/make_case/case/update/{key}", calculate=formula)
    return etree.tostring(root, encoding="unicode")


def _check_saved_numbers(sent, expected, *, name="selection", amount="1", codes="01"):
    assert sent.findtext(f"{{*}}{name}") == "01" and sent.findtext("{*}amount") == amount
    assert sent.findtext("{*}codes") == codes
    [case] = sent.findall(f"{{*}}make_case/{{{CASE}}}case")
    for key, value in expected.items():
        assert case.findtext(f"{{{CASE}}}update/{{{CASE}}}{key}") == value, key
    return case.attrib["case_id"]


def test_saved_numbers_keep_quoted_operands(hq, core_runner, editor_driver, tmp_path):
    """XPathEqExpr interprets 01 numerically only beside the Integer, and XPathCmpExpr orders by number."""
    def observe(stored, app, form, name):
        for key, formula in _number_formulas(name).items():
            path = f"/data/make_case/case/update/{key}"
            [bind] = stored.findall(f".//{{{XFORMS}}}bind[@nodeset='{path}']")
            assert expression_tree(bind.attrib["calculate"]) == expression_tree(formula), key
        for amount, choices, codes, expected in (
            ("1", "1", "01", {"by_number": "first", "by_answer": "yes", "in_range": "yes", "by_text": "no",
                              "by_choices": "yes", "by_day": "yes"}),
            ("2", "1 2", "01 2", {"by_number": "second", "by_answer": "no", "in_range": "no", "by_text": "no",
                                  "by_choices": "no", "by_day": "yes"}),
        ):
            run = _survey_run(core_runner, app, form, {
                f"/data/{name}": "01", "/data/amount": amount, "/data/codes": choices,
            })
            assert run["end"] == "submitted", run
            step = form_step(run)
            sent = etree.fromstring(step["submission"].encode())
            case_id = _check_saved_numbers(sent, expected, name=name, amount=amount, codes=codes)
            [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=case_id)
            submission, generated = unmarked_submission(run)
            applied = operations.process_case_blocks(state, submission)
            assert applied.refusal is None, applied
            server = applied.touched[generated.get(case_id, case_id)].case
            for key, value in expected.items():
                assert device.findtext(key) == server.case_json[key] == value, key

    with hq_check(CONFIGURATION) as (state, record), hq_redis.shared(None):
        readings = _round_trip(state, record, editor_driver, core_runner, tmp_path,
                               registry.base("hq-case-management"), _saved_numbers_source, observe)
        for operation, answer in readings:
            writes = {write["property"]: write["value"] for write in operation["writes"]}
            assert writes["by_answer"]["cond"]["left"] == answer
            assert writes["by_answer"]["cond"]["heldCoreComparison"]
            assert writes["by_number"]["cond"]["heldCoreComparison"]
            assert writes["by_number"]["else"]["cond"]["heldCoreComparison"]
            assert writes["by_choices"]["cond"]["heldCoreComparison"]
            assert writes["by_day"]["cond"]["heldCoreComparison"]
            assert [item["heldCoreComparison"] for item in writes["in_range"]["cond"]["clauses"]] == [True, True]
            assert not writes["by_text"]["cond"].get("heldCoreComparison")


@pytest.mark.parametrize(("amount", "expected"), [("1", "yes"), ("2", "no")])
def test_relative_wildcard_copy_keeps_numeric_equality(hq, core_runner, editor_driver, tmp_path, amount, expected):
    """Core compares the copied Integer to Text 01 as a number even on a multiple-choice bind."""
    question = "/data/amounts/amount"
    path = "/data/make_case/case/update/code_matches"

    def calculation(name):
        return f"if(../../../../codes = ../../../../{name}, 'yes', 'no')"

    def source(xmlns):
        root = etree.fromstring(_source(xmlns, "'visit'").encode())
        model = root.find(f".//{{{XFORMS}}}model")
        make_case = model.find(f"{{{XFORMS}}}instance")[0].find("{*}make_case")
        amounts = etree.Element(f"{{{xmlns}}}amounts")
        etree.SubElement(amounts, f"{{{xmlns}}}amount")
        make_case.addprevious(amounts)
        make_case.addprevious(etree.Element(f"{{{xmlns}}}codes"))
        group = etree.SubElement(root.find("{*}body"), f"{{{XFORMS}}}group", ref="/data/amounts")
        etree.SubElement(group, f"{{{XFORMS}}}label").text = "Amounts"
        control = etree.SubElement(group, f"{{{XFORMS}}}input", ref=question)
        etree.SubElement(control, f"{{{XFORMS}}}label").text = "Amount"
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=question, type="xsd:int")
        # FormDef.initialize runs the wildcard calculation after opening assignments.
        # A later edit to the named child does not fire a trigger indexed by '*'.
        ready = model.find(f"{{{XFORMS}}}setvalue")
        ready.addprevious(etree.Element(f"{{{XFORMS}}}setvalue", event="xforms-ready", ref=question, value=amount))
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/codes",
                         type="xsd:listItems", calculate="/data/amounts/*[1]")
        update = etree.SubElement(make_case.find(f"{{{CASE}}}case"), f"{{{CASE}}}update")
        etree.SubElement(update, f"{{{CASE}}}code_matches")
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=path, calculate=calculation("selection"))
        return etree.tostring(root, encoding="unicode")

    def observe(stored, app, form, name):
        [copy] = stored.findall(f".//{{{XFORMS}}}bind[@nodeset='/data/codes']")
        assert (copy.get("type"), copy.get("calculate")) == ("xsd:listItems", "/data/amounts/*[1]")
        [bind] = stored.findall(f".//{{{XFORMS}}}bind[@nodeset='{path}']")
        assert bind.get("calculate") == calculation(name)
        run = _survey_run(core_runner, app, form, {question: None, f"/data/{name}": "01"})
        assert run["end"] == "submitted", run
        step = form_step(run)
        [amount_input] = [event for event in step["events"] if event.get("dataPath") == question]
        assert amount_input["dataType"] == "integer"
        sent = etree.fromstring(step["submission"].encode())
        assert sent.findtext(f"{{*}}{name}") == "01"
        assert sent.findtext("{*}amounts/{*}amount") == sent.findtext("{*}codes") == amount
        [case] = sent.findall(f"{{*}}make_case/{{{CASE}}}case")
        assert case.findtext(f"{{{CASE}}}update/{{{CASE}}}code_matches") == expected
        case_id = case.attrib["case_id"]
        [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=case_id)
        submission, generated = unmarked_submission(run)
        applied = operations.process_case_blocks(state, submission)
        assert applied.refusal is None, applied
        server = applied.touched[generated.get(case_id, case_id)].case
        assert device.findtext("code_matches") == server.case_json["code_matches"] == expected

    with hq_check(CONFIGURATION) as (state, record), hq_redis.shared(None):
        readings = _round_trip(state, record, editor_driver, core_runner, tmp_path,
                               registry.base("hq-case-management"), source, observe)
        for operation, answer in readings:
            [write] = operation["writes"]
            assert write["property"] == "code_matches" and write["value"]["kind"] == "if"
            test = write["value"]["cond"]
            assert test["kind"] == "eq" and test["right"] == answer
            copy = test["left"]["term"]
            assert copy["kind"] == "field" and copy["spelling"] == "relative"
            assert copy["uuid"] != answer["term"]["uuid"]
