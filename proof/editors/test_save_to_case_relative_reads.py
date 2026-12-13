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
    }


def _visit_source(xmlns):
    root = etree.fromstring(_source(xmlns, "'visit'").encode())
    model = root.find(f".//{{{XFORMS}}}model")
    data = model.find(f"{{{XFORMS}}}instance")[0]
    data.insert(1, etree.Element(f"{{{xmlns}}}fallback"))
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/fallback", type="xsd:string")
    question = etree.SubElement(root.find("{*}body"), f"{{{XFORMS}}}input", ref="/data/fallback")
    etree.SubElement(question, f"{{{XFORMS}}}label").text = "Other visit"
    update = etree.SubElement(data.find(f"{{*}}make_case/{{{CASE}}}case"), f"{{{CASE}}}update")
    for key, calculation in _calculations("converted").items():
        etree.SubElement(update, f"{{{CASE}}}{key}")
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"{UPDATE}/{key}", calculate=calculation)
    return etree.tostring(root, encoding="unicode")


def _check_submissions(author, app_id, core_runner, app, form, sibling):
    from corehq.apps.receiverwrapper.util import submit_form_locally
    from corehq.form_processor.models import CommCareCase

    state = author.state
    for selection, chosen in (("north", "Visit north"), ("south", "Unscheduled")):
        answers = {"/data/selection": selection, "/data/fallback": "Unscheduled"}
        run = _survey_run(core_runner, app, form, answers)
        assert run["end"] == "submitted", run
        step = form_step(run)
        [case] = etree.fromstring(step["submission"].encode()).findall(f"{{*}}make_case/{{{CASE}}}case")
        case_id = case.attrib["case_id"]
        [update] = case.findall(f"{{{CASE}}}update")
        expected = {sibling: f"Visit {selection}", "copied": f"Visit {selection}", "chosen": chosen}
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
    """Both uses of ../converted must follow the write, even when the conditional selects the other answer."""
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
        doc = {key: value for key, value in first["held"][0]["found"].items() if key not in {"fieldParent", "refIndex"}}
        [module_uuid] = doc["moduleOrder"]
        [form_uuid] = doc["formOrder"][module_uuid]
        [operation] = doc["forms"][form_uuid]["caseOperations"]
        writes = {row["property"]: row for row in operation["writes"]}
        answers = {field["id"]: {"kind": "term", "term": {"kind": "field", "uuid": field["uuid"]}}
                   for field in doc["fields"].values()}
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
            "else": {"kind": "term", "term": {**answers["fallback"]["term"], "spelling": "relative"}},
        }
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
            assert reread["copied"] == writes["copied"]["value"]
            assert reread["chosen"] == chosen
            return fresh

        published = publish_and_read(first, "relative-case-unchanged", "converted")
        [edited] = retain.run_bundle([{
            **request, "id": "relative-case-rename", "input": published,
            "emitApplication": {**target, "mutations": [{
                "kind": "renameCaseProperties",
                "renames": [{"caseType": "visit", "from": "converted", "to": "visit_note"}],
            }]},
        }])
        assert edited["kind"] == "read", edited.get("findings")
        [visit] = [case for case in doc["caseTypes"] if case["name"] == "visit"]
        [prop] = [prop for prop in visit["properties"] if prop["name"] == "converted"]
        # The expected document changes only at the renamed property, its write and its two reads.
        prop["name"] = writes["converted"]["property"] = "visit_note"
        for read in (chosen["then"], writes["copied"]["value"]):
            read["term"]["node"]["facet"]["name"] = "visit_note"
        publish_and_read(edited, "relative-case-edited", "visit_note")
