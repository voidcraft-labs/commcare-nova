"""Save to Case keeps numeric equality, blanks, exact choice answers and membership distinct."""

from dataclasses import replace

from lxml import etree

from proof.core.artifacts import XFORMS
from proof.core.test_session import form_step
from proof.editors import vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_type_expression import CASE, CONFIGURATION, _built_archive, _source
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_questions import BASE
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission


def _chain(question, first, second):
    return f"if(/data/{question} = {first}, 'A', if(/data/{question} = {second}, 'B', 'C'))"


SAME_TYPE = {
    "text_result": _chain("selection", "'1'", "'2'"),
    "exact_text": _chain("selection", "'1'", "'2'"),
    "number_result": _chain("quantity", "1", "2"),
    "choice_result": _chain("code", "'1'", "'2'"),
    "mixed_quantity": "if(/data/quantity = 1, 'A', if(/data/quantity = 0, 'B', if(/data/quantity = 2, 'C', 'D')))",
    "exact_choices": "if(selected(/data/choices, '1'), 'A', if(selected(/data/choices, '2'), 'B', 'C'))",
    "contains_one": "if(selected(/data/choices, '1'), 'yes', 'no')",
    "contains_code": "if(selected(/data/choices, '2'), 'yes', 'no')",
    "contains_both": "if(selected(/data/choices, '2') and selected(/data/choices, '1'), 'yes', 'no')",
    "mixed_result": "if(/data/mixed = 'other', 'yes', 'no')",
    "whole_text": "if(/data/mixed_text = '1 2', 'yes', 'no')",
    "phrase": "if(selected(/data/mixed_text, '1 2'), 'yes', 'no')",
}
MIXED = {
    **SAME_TYPE,
    "text_result": _chain("selection", "1", "2"),
    "number_result": _chain("quantity", "'1'", "'2'"),
    "choice_result": _chain("code", "1", "2"),
    "mixed_quantity": "if(/data/quantity = '1', 'A', if(/data/quantity = '', 'B', if(/data/quantity = 2, 'C', 'D')))",
    "exact_choices": _chain("choices", "'1'", "'2'"),
    "contains_code": "if(selected(/data/choices, /data/code), 'yes', 'no')",
    "contains_both": "if(selected(/data/choices, /data/code) and selected(/data/choices, '1'), 'yes', 'no')",
}


def _questions(xmlns):
    source = etree.fromstring(_source(xmlns, "'visit'").encode())
    [model] = source.iter(f"{{{XFORMS}}}model")
    [data] = source.iter(f"{{{xmlns}}}data")
    [body] = source.xpath("//*[local-name()='body']")
    etree.cleanup_namespaces(
        data, top_nsmap={"jrm": "http://dev.commcarehq.org/jr/xforms"}, keep_ns_prefixes=["jrm"],
    )
    [make_case] = data.findall(f"{{{xmlns}}}make_case")
    make_case.addprevious(etree.Element(f"{{{xmlns}}}quantity"))
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/quantity", type="xsd:int")
    quantity = etree.SubElement(body, f"{{{XFORMS}}}input", ref="/data/quantity")
    etree.SubElement(quantity, f"{{{XFORMS}}}label").text = "Quantity"
    for name, tag, title in (("code", "select1", "Visit code"), ("choices", "select", "All visit codes")):
        make_case.addprevious(etree.Element(f"{{{xmlns}}}{name}"))
        control = etree.SubElement(body, f"{{{XFORMS}}}{tag}", ref=f"/data/{name}")
        etree.SubElement(control, f"{{{XFORMS}}}label").text = title
        for value, label in (("2", "Two"), ("1", "One"), ("other", "Other"), ("01", "Zero one")):
            item = etree.SubElement(control, f"{{{XFORMS}}}item")
            etree.SubElement(item, f"{{{XFORMS}}}label").text = label
            etree.SubElement(item, f"{{{XFORMS}}}value").text = value
    # A choice with code '1' and the Boolean true both submit '1'. A
    # comparison with another nonempty code distinguishes what Core held.
    for name, calculation in (
        ("flag", "/data/selection != ''"),
        ("mixed", "if(/data/selection = '2', /data/choices, /data/flag)"),
        ("fallback_text", "if(/data/selection != '', '1  2', /data/choices)"),
        ("mixed_text", "if(/data/selection = 'north', /data/choices, /data/fallback_text)"),
    ):
        make_case.addprevious(etree.Element(f"{{{xmlns}}}{name}"))
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"/data/{name}",
                         type="xsd:string", calculate=calculation)
    return etree.tostring(source, encoding="unicode")


def _check_membership(doc, writes, *, fixed_code):
    [choices] = [field for field in doc["fields"].values() if field["id"] == "choices"]
    [code] = [field for field in doc["fields"].values() if field["id"] == "code"]
    assert choices["kind"] == "multi_select" and code["kind"] == "single_select"

    def option(value):
        [item] = [item for item in choices["optionsSource"]["options"] if item["value"] == value]
        return {"kind": "choice", "field": choices["uuid"], "options": [item["uuid"]]}

    def contains(value):
        return {
            "kind": "multi-select-contains", "quantifier": "any",
            "property": {"kind": "term", "term": {"kind": "field", "uuid": choices["uuid"]}},
            "values": [value],
        }

    token = option("2") if fixed_code else {"kind": "term", "term": {"kind": "field", "uuid": code["uuid"]}}
    one, selected_code = contains(option("1")), contains(token)
    values = {row["property"]: row["value"] for row in writes}
    assert values["contains_one"]["cond"] == one
    assert values["contains_code"]["cond"] == selected_code
    assert values["contains_both"]["cond"] == {"kind": "and", "clauses": [selected_code, one]}


def _submissions(state, core_runner, app, form, stage, label):
    # A select takes a one-based position. The first two positions intentionally reverse the codes.
    # Each question groups the input, the submitted codes for selects and the expected case values.
    for selection, quantity, single, multiple in (
        (("1", "A", "A"), ("2", "B", "C"), ("3", "other", "C"), ("1", "2", "B", "no", "no", "no")),
        (("2", "B", "B"), ("3", "C", "D"), ("2", "1", "A"), ("2", "1", "A", "yes", "yes", "yes")),
        (("01", "A", "C"), ("1", "A", "A"), ("1", "2", "B"), ("1 2", "2 1", "C", "yes", "yes", "yes")),
        (("north", "C", "C"), (None, "C", "B"), ("4", "01", "A"), ("2 1", "1 2", "C", "yes", "no", "no")),
        (("0", "C", "C"), ("0", "C", "D"), ("4", "01", "A"), ("4", "01", "C", "no", "yes", "no")),
        # XPathSelectedFunc.multiSelected pads both strings with spaces, so two blank answers match.
        ((None, "C", "C"), (None, "C", "B"), (None, "", "C"), (None, "", "C", "no", "yes", "no")),
    ):
        text, numeric, exact = selection
        number, number_result, mixed = quantity
        position, code, choice = single
        positions, codes, whole, contains_one, contains_code, contains_both = multiple
        answers = {
            "/data/selection": text, "/data/quantity": number, "/data/code": position, "/data/choices": positions,
        }
        expected = {
            "text_result": numeric, "exact_text": exact, "number_result": number_result, "choice_result": choice,
            "mixed_quantity": mixed, "exact_choices": whole, "contains_one": contains_one,
            "contains_code": contains_code, "contains_both": contains_both,
            "mixed_result": "no" if text in (None, "2") else "yes",
            "whole_text": "yes" if text == "north" else "no",
            "phrase": "yes" if text == "north" else "no",
        }
        run = _survey_run(core_runner, app, form, answers)
        assert run["end"] == "submitted", (stage, answers, run)
        step = form_step(run)
        [question] = [event for event in step["events"] if event.get("dataPath") == "/data/selection"]
        assert question["text"] == label, (stage, question)
        payload, generated = unmarked_submission(run)
        root = etree.fromstring(payload)
        assert root.findtext("{*}mixed") == ("0" if text is None else "1"), (stage, answers, payload)
        assert root.findtext("{*}mixed_text") == (codes if text in (None, "north") else "1  2"), (stage, answers, payload)
        assert tuple(root.findtext(f"{{*}}{name}") for name in ("selection", "quantity", "code", "choices")) == (
            text or "", number or "", code, codes,
        ), (stage, answers, payload)
        [block] = root.iter(f"{{{CASE}}}case")
        [update] = block.findall(f"{{{CASE}}}update")
        sent = {etree.QName(child).localname: child.text for child in update}
        assert len(update) == len(expected) and sent == expected, (stage, answers, sent)
        [marked] = etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case")
        key = marked.attrib["case_id"]
        assert generated.get(key, key) == block.attrib["case_id"]
        [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=key)
        applied = operations.process_case_blocks(state, payload)
        assert applied.refusal is None and set(applied.touched) == {block.attrib["case_id"]}, applied
        server = applied.touched[block.attrib["case_id"]].case
        assert device.get("case_type") == server.type == "visit"
        for name, value in expected.items():
            assert device.findtext(name) == server.case_json[name] == value, (stage, answers, name)


def test_save_to_case_preserves_nested_equality_across_both_publishes(hq, core_runner, editor_driver, tmp_path):
    from corehq import privileges

    base = replace(BASE, configuration=CONFIGURATION, declaration=None)
    with hq_check(CONFIGURATION) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Visit outcomes")
        _pages.new_survey_module(author, app_id, name="Visits")
        menu = operations.held_app(state, app_id).get_module(0)
        original = menu.get_form(0)
        _patched(state, app_id, original.unique_id, _questions(original.xmlns), "add quantity and visit codes")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("case-equality-reader"):
                credential = operations.seed_api_user(state, "case-equality@example.invalid", edit_locations=True)

        def save(writes=None):
            edit = None if writes is None else {
                "way": "builder-model", "path": "/data/make_case", "property": "createProperty",
                "value": {key: {"calculate": formula} for key, formula in writes.items()},
            }
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, original.unique_id, edit=edit)
            assert saved.loaded and saved.saved and saved.stored_source and not saved.page_errors, saved
            assert not saved.question_errors() and not saved.form_errors, saved
            held = operations.held_app(state, app_id).get_form(original.unique_id)
            [reference] = held.case_references_data.get_save_references()
            assert reference.path == "/data/make_case" and reference.case_type == "visit"
            assert set(MIXED) <= set(reference.properties)
            if writes:
                tree = etree.fromstring(saved.stored_source.encode())
                for name, formula in writes.items():
                    path = f"/data/make_case/case/update/{name}"
                    assert tree.xpath("//*[local-name()='bind' and @nodeset=$path]/@calculate", path=path) == [formula]

        def observe(stage, label):
            [current] = operations.held_app(state, app_id).modules
            [form] = current.forms
            assert (current.unique_id, form.unique_id, form.xmlns) == (menu.unique_id, original.unique_id, original.xmlns)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                _submissions(state, core_runner, opened["app"], form, stage, label)

        def capture():
            with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(answers, project, media, base, claims="full")

        def read(stage, source, *, mutations=(), expected=None):
            target = {"appId": app_id, "domain": state.domain}
            if mutations:
                target["mutations"] = mutations
            requests = [{
                "id": f"case-equality-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }]
            if expected is not None:
                # Read the same HQ answers against the app and wire identities adopted before this publish.
                [module_id] = expected["moduleOrder"]
                [form_id] = expected["formOrder"][module_id]
                identity = [
                    {"entityKind": "module", "novaEntityUuid": module_id, "uniqueId": menu.unique_id, "xmlns": None},
                    {"entityKind": "form", "novaEntityUuid": form_id, "uniqueId": original.unique_id, "xmlns": original.xmlns},
                ]
                requests.append({
                    "id": f"case-equality-{stage}-matched", "mode": "read-back", "canon": True, "expected": expected,
                    "input": {**source, "identity": "match", "appId": expected["appId"],
                              "document": {"doc": expected, "identity": identity}},
                })
            result, *matched = retain.run_bundle(requests)
            if result["kind"] != "read":
                write_evidence(f"case-equality-{stage}-source", source)
                raise AssertionError(f"{stage} findings: {result.get('findings')}")
            if expected is not None:
                [checked] = matched
                assert checked["kind"] == "read" and checked["differences"] == [], checked
            doc = {key: value for key, value in result["held"][0]["found"].items()
                   if key not in {"fieldParent", "refIndex"}}
            [form] = doc["forms"].values()
            [create] = form["caseOperations"]
            assert create["action"] == "create" and create["caseType"] == "visit"
            assert sorted(row["property"] for row in create["writes"]) == sorted(MIXED)
            _check_membership(doc, create["writes"], fixed_code=stage == "same-type")
            [visit] = [case for case in doc["caseTypes"] if case["name"] == "visit"]
            types = {prop["name"]: prop.get("data_type", "text") for prop in visit["properties"]}
            assert {name: types[name] for name in MIXED} == dict.fromkeys(MIXED, "text")
            disclosures = (result["firstPublish"], result["firstPublishPlaces"])
            write_evidence(f"case-equality-{stage}", {"changes": disclosures, "operation": create})
            return result["application"], doc, disclosures

        def publish(application, stage):
            with author.step(stage):
                sent = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert sent.status == 200 and sent.response["success"] and sent.response["app_id"] == app_id, sent

        save(SAME_TYPE)
        _, _, control = read("same-type", capture())
        save(MIXED)
        observe("source", "Selection")
        first, adopted, changes = read("source", capture())
        assert changes == control
        publish(first, "first-publish")
        observe("published", "Selection")
        save()
        observe("reopened", "Selection")
        reopened = capture()
        _, current, fresh = read("reopened", reopened, expected=adopted)
        [field] = [item for item in current["fields"].values() if item["id"] == "selection"]
        label = "Which visit was selected?"
        patch = {"label": {"parts": [{"kind": "text", "text": label}]}}
        edited, _, review = read("edited", reopened, mutations=[{
            "kind": "updateField", "uuid": field["uuid"], "targetKind": "text", "patch": patch,
        }])
        assert review == fresh
        publish(edited, "second-publish")
        observe("second-publish", label)
        save()
        observe("edited", label)
        field.update(patch)
        _, final, after = read("final", capture(), expected=current)
        [selection] = [item for item in final["fields"].values() if item["id"] == "selection"]
        assert selection["label"] == patch["label"]
        assert after == fresh
