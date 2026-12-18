"""A Save to Case calculation can read another property of the same update."""

from lxml import etree

from proof.core.artifacts import XFORMS
from proof.core.test_session import form_step
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_type_expression import CASE, CONFIGURATION, _built_archive, _source
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

UPDATE = "/data/make_case/case/update"


def _calculations(sibling):
    return {
        sibling: "concat('Visit ', /data/selection)",
        "copied": f"../{sibling}",
        "chosen": f"if(/data/selection = 'north', ../{sibling}, ../../../../fallback)",
        "amount_match": "if(../../../../amount = 1, 'first', if(../../../../amount = 2, 'second', 'other'))",
        "visit_code": "'01'",
        # Keep a visible value even when the filter removes the only leaf.
        "choice_match": f"concat('match:', ../{sibling}[../../../../colors = ../../../../phrase])",
        "number_match": f"concat('match:', ../{sibling}[../visit_code = 1])",
        "text_match": f"concat('match:', ../{sibling}[../visit_code = '1'])",
    }


def _visit_source(xmlns):
    root = etree.fromstring(_source(xmlns, "'visit'").encode())
    model = root.find(f".//{{{XFORMS}}}model")
    data = model.find(f"{{{XFORMS}}}instance")[0]
    body = root.find("{*}body")
    make_case = data.find("{*}make_case")
    for name, label, bind_type in (
        ("fallback", "Other visit", "xsd:string"),
        ("phrase", "Color codes", "xsd:string"),
        ("amount", "Amount", "xsd:double"),
    ):
        make_case.addprevious(etree.Element(f"{{{xmlns}}}{name}"))
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"/data/{name}", type=bind_type)
        question = etree.SubElement(body, f"{{{XFORMS}}}input", ref=f"/data/{name}")
        etree.SubElement(question, f"{{{XFORMS}}}label").text = label
    make_case.addprevious(etree.Element(f"{{{xmlns}}}colors"))
    colors = etree.SubElement(body, f"{{{XFORMS}}}select", ref="/data/colors")
    etree.SubElement(colors, f"{{{XFORMS}}}label").text = "Colors"
    for code in ("red", "blue"):
        item = etree.SubElement(colors, f"{{{XFORMS}}}item")
        etree.SubElement(item, f"{{{XFORMS}}}label").text = code.title()
        etree.SubElement(item, f"{{{XFORMS}}}value").text = code
    update = etree.SubElement(make_case.find(f"{{{CASE}}}case"), f"{{{CASE}}}update")
    for key, calculation in _calculations("converted").items():
        etree.SubElement(update, f"{{{CASE}}}{key}")
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"{UPDATE}/{key}", calculate=calculation)
    return etree.tostring(root, encoding="unicode")


def _check_submissions(author, app_id, core_runner, app, form, sibling):
    from corehq.apps.receiverwrapper.util import submit_form_locally
    from corehq.form_processor.models import CommCareCase

    state = author.state
    # XPathEqExpr.testEquality matches differences below 1e-12. The submitted answer stays precise.
    for selection, chosen, phrase, choice_match, amount, amount_match in (
        ("north", "Visit north", "red  blue", "match:", "1.0000000000005", "first"),
        ("south", "Unscheduled", "red blue", "match:Visit south", "2.0000000000005", "second"),
        ("west", "Unscheduled", "red blue", "match:Visit west", "1.000000000002", "other"),
    ):
        answers = {
            "/data/selection": selection, "/data/fallback": "Unscheduled",
            "/data/phrase": phrase, "/data/amount": amount, "/data/colors": "1 2",
        }
        run = _survey_run(core_runner, app, form, answers)
        assert run["end"] == "submitted", run
        step = form_step(run)
        [question] = [event for event in step["events"] if event.get("dataPath") == "/data/amount"]
        assert (question["dataType"], question["text"], question["answer"]) == ("decimal", "Amount", amount)
        root = etree.fromstring(step["submission"].encode())
        assert root.findtext("{*}amount") == amount
        assert (root.findtext("{*}colors"), root.findtext("{*}phrase")) == ("red blue", phrase)
        [case] = root.findall(f"{{*}}make_case/{{{CASE}}}case")
        case_id = case.attrib["case_id"]
        [update] = case.findall(f"{{{CASE}}}update")
        expected = {
            sibling: f"Visit {selection}", "copied": f"Visit {selection}", "chosen": chosen,
            "amount_match": amount_match, "visit_code": "01", "choice_match": choice_match,
            "number_match": f"match:Visit {selection}", "text_match": "match:",
        }
        assert sorted((leaf.tag, leaf.text) for leaf in update) == sorted(
            (f"{{{CASE}}}{key}", value) for key, value in expected.items()
        )
        [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=case_id)
        assert device.get("case_type") == "visit"
        assert {key: device.findtext(key) for key in expected} == expected

        # Core reuses generated IDs on each walk. Give each submission its own copy of HQ's state.
        submission, generated = unmarked_submission(run)
        with state.fork(), state.committing(), author.step(f"receive-{selection}", submission):
            received = submit_form_locally(submission, state.domain, app_id=app_id)
            assert received.xform.is_normal
            assert (received.xform.app_id, received.xform.xmlns) == (app_id, form.xmlns)
            server = CommCareCase.objects.get_case(generated.get(case_id, case_id), state.domain)
            assert (server.type, server.case_json) == ("visit", expected)


def test_relative_case_reads_follow_the_property_through_rename(hq, core_runner, editor_driver, tmp_path):
    """Direct, conditional and filtered reads of ../converted must all follow the write."""
    from corehq import privileges

    base = registry.base("hq-case-management")
    with hq_check(CONFIGURATION) as (state, record), hq_redis.shared(None):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Visit notes")
        _pages.new_survey_module(author, app_id, name="Visits")
        menu = operations.held_app(state, app_id).get_module(0)
        form = menu.get_form(0)
        original = menu.unique_id, form.unique_id, form.xmlns
        _patched(state, app_id, form.unique_id, _visit_source(form.xmlns), "relative case calculations")

        def observe(stage, sibling):
            saved = ops.builder_save(author, app_id, 0, 0)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            current = operations.held_app(state, app_id).get_module(0)
            held = current.get_form(0)
            assert (current.unique_id, held.unique_id, held.xmlns) == original
            stored = etree.fromstring(saved.stored_source.encode())
            calculations = _calculations(sibling)
            assert set(calculations) <= held.get_save_to_case_updates()["visit"]
            for key, calculation in calculations.items():
                [bind] = stored.xpath("//*[local-name()='bind' and @nodeset=$path]", path=f"{UPDATE}/{key}")
                assert bind.get("calculate") == calculation and bind.get("type") is None, (stage, key, bind.attrib)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                _check_submissions(author, app_id, core_runner, admission["app"], held, sibling)

        observe("hq-source", "converted")
        with state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("relative-case-reader"):
                credential = operations.seed_api_user(state, "visit-reader@example.invalid", edit_locations=True)

        def capture():
            with state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(answers, project, media, base, claims="full")

        target = {"appId": app_id, "domain": state.domain}
        request = {"mode": "first-read", "holds": [{"key": "app", "pointer": "", "value": None}]}
        [first] = retain.run_bundle([{
            **request, "id": "relative-case-first", "input": capture(), "emitApplication": target,
        }])
        assert first["kind"] == "read", first.get("findings")
        assert first["firstPublishPlaces"][0] == {"id": "forms-and-settings-rewritten", "places": [""]}
        assert [entry["id"] for entry in first["firstPublishPlaces"]] == first["firstPublish"]
        doc = {key: value for key, value in first["held"][0]["found"].items() if key != "fieldParent"}
        [module_uuid] = doc["moduleOrder"]
        [form_uuid] = doc["formOrder"][module_uuid]
        [operation] = doc["forms"][form_uuid]["caseOperations"]
        writes = {row["property"]: row for row in operation["writes"]}
        fields = {field["id"]: field for field in doc["fields"].values()}
        answers = {name: {"kind": "term", "term": {"kind": "field", "uuid": field["uuid"]}}
                   for name, field in fields.items()}

        def relative_answer(name):
            return {"kind": "term", "term": {**answers[name]["term"], "spelling": "relative"}}

        assert fields["amount"]["kind"] == "decimal"
        assert writes["amount_match"]["value"] == {
            "kind": "switch", "on": relative_answer("amount"),
            "cases": [
                {"when": {"kind": "literal", "value": number},
                 "then": {"kind": "term", "term": {"kind": "literal", "value": result}}}
                for number, result in ((1, "first"), (2, "second"))
            ],
            "fallback": {"kind": "term", "term": {"kind": "literal", "value": "other"}},
        }
        relative = {"kind": "term", "term": {
            "kind": "form-node", "spelling": "relative",
            "node": {"kind": "form-case-effect", "operation": operation["uuid"],
                     "facet": {"role": "property", "name": "converted"}},
        }}
        assert writes["copied"]["value"] == relative
        chosen = writes["chosen"]["value"]
        assert chosen == {
            "kind": "if",
            "cond": {"kind": "eq", "left": answers["selection"],
                     "right": {"kind": "term", "term": {"kind": "literal", "value": "north"}}},
            "then": relative,
            "else": relative_answer("fallback"),
        }
        filtered = {
            name: writes[name]["value"]["parts"][1]["term"]
            for name in ("choice_match", "number_match", "text_match")
        }
        for read in filtered.values():
            [test] = read["filters"]
            assert read["spelling"] == "relative" and read["node"] == test["step"] == relative["term"]["node"]
        [choice] = filtered["choice_match"]["filters"][0]["where"]
        assert choice == {"kind": "eq", "left": relative_answer("colors"), "right": relative_answer("phrase")}
        for key, operand in (("number_match", 1), ("text_match", "1")):
            [comparison] = filtered[key]["filters"][0]["where"]
            assert comparison["kind"] == "eq"
            assert comparison["left"]["term"]["spelling"] == "relative"
            assert comparison["left"]["term"]["node"]["facet"] == {"role": "property", "name": "visit_code"}
            assert comparison["right"] == {"kind": "term", "term": {"kind": "literal", "value": operand}}
        identity = [
            {"entityKind": "module", "novaEntityUuid": module_uuid, "uniqueId": menu.unique_id, "xmlns": None},
            {"entityKind": "form", "novaEntityUuid": form_uuid, "uniqueId": form.unique_id, "xmlns": form.xmlns},
        ]

        def publish_and_read(publication, stage, sibling):
            app = publication["application"]
            with author.step(stage):
                reply = operations.apply_upload(state, nova_shaped_upload(app, app["name"], app_id=app_id))
            assert reply.status == 200 and reply.response["success"], reply
            observe(stage, sibling)
            fresh = capture()
            [matched] = retain.run_bundle([{
                "id": f"{stage}-read-back", "mode": "read-back", "expected": doc, "canon": True,
                "holds": [{"key": "app", "pointer": f"/forms/{form_uuid}/caseOperations/0/writes", "value": None}],
                "input": {**fresh, "appId": doc["appId"], "identity": "match",
                          "document": {"doc": doc, "identity": identity}},
            }])
            assert matched["kind"] == "read" and matched["differences"] == [], matched
            reread = {row["property"]: row["value"] for row in matched["held"][0]["found"]}
            assert reread == {row["property"]: row["value"] for row in operation["writes"]}
            return fresh

        published = publish_and_read(first, "relative-case-unchanged", "converted")
        [edited] = retain.run_bundle([{
            **request, "id": "relative-case-rename", "input": published,
            "emitApplication": {**target, "mutations": [{
                "kind": "renameCaseProperties",
                "referenceScope": "all",
                "renames": [{"caseType": "visit", "from": "converted", "to": "visit_note"}],
            }]},
        }])
        assert edited["kind"] == "read", edited.get("findings")
        [visit] = [case for case in doc["caseTypes"] if case["name"] == "visit"]
        [prop] = [prop for prop in visit["properties"] if prop["name"] == "converted"]
        # Each filter names the renamed leaf twice, as its result and as its predicate's context.
        prop["name"] = writes["converted"]["property"] = "visit_note"
        for read in (chosen["then"], writes["copied"]["value"]):
            read["term"]["node"]["facet"]["name"] = "visit_note"
        for read in filtered.values():
            read["node"]["facet"]["name"] = read["filters"][0]["step"]["facet"]["name"] = "visit_note"
        publish_and_read(edited, "relative-case-edited", "visit_note")
