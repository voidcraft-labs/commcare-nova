"""Sibling groups that read the same answer can only link the row they just converted."""

from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import test_retained_case_links as links, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import CASE, VELLUM
from proof.editors.test_save_to_case_type_expression import _built_archive
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_expressions import declare_instances
from proof.observe.sessions import admitted, unmarked_submission

LABEL = "Record a visit?"
EDITED = "Did this member have a visit?"
GUARDIAN = {"identifier": "guardian", "targetType": "household", "relationship": "child"}


def _questions(name):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(name)
    form.new_question("full_name", "Household ID")
    form.new_question("visit_limit", "How many members are scheduled for visits?", "int")
    entries = form.new_group("entries", "Members", "repeatGroup")
    entries.new_question("member_name", "Member name")
    entries.new_question("decision", LABEL, constraint=". = 'skip' or position(..) < /data/visit_limit")
    declare_instances(form, (("casedb", "jr://instance/casedb"),))
    return form.tostring(xml_declaration=True).decode()


def _author(author):
    app_id = _pages.new_app(author)
    _pages.turn_web_apps_on(author, app_id)
    _pages.new_survey_module(author, app_id, name="Visits")
    ops.upload_form_source(author, app_id, 0, 0, _questions, "member-questions")
    row = "#form/entries"
    visible = {"relevantAttr": "current()/../decision = 'visit'"}
    # saveToCase.js::getBindList calculates a fresh ID in the repeat. Each group reads its own row.
    target = "current()/../../../../member/case/@case_id"
    saved = ops.builder_save(author, app_id, 0, 0, edit={"way": "add-questions", "questions": [
        {"type": "SaveToCase", "id": "member", "parent": row, "properties": {
            "useCreate": True, "case_type": "member", "case_id": "uuid()", "user_id": "/data/meta/userID",
            "caseName": "current()/../../../../member_name", "ownerId": "/data/meta/userID",
        }},
        {"type": "Group", "id": "visits", "label": "Visits", "parent": row, "properties": visible},
        {"type": "SaveToCase", "id": "convert", "parent": f"{row}/visits", "properties": {
            "case_id": target, "case_type": "member", "user_id": "/data/meta/userID",
            "useUpdate": True, "updateProperty": {"case_type": {"calculate": "'visit'"}},
        }},
        {"type": "Group", "id": "connections", "label": "Connections", "parent": row, "properties": visible},
        {"type": "SaveToCase", "id": "connect", "parent": f"{row}/connections", "properties": {
            "case_id": target, "case_type": "visit", "user_id": "/data/meta/userID", "useIndex": True,
            "indexProperty": {
                "guardian": {"case_type": "household", "relationship": "child", "calculate": links.PARENT},
            },
        }},
    ]})
    assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
    return app_id


def _submit(state, core_runner, app, form, limit, decisions):
    seed = _case(links.NEW, _create("household", "Guardian household"))
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    restore.append(etree.fromstring(seed.encode()))
    # FormRun.java::question tries the same answers in every row. With one visit scheduled,
    # Core accepts "visit" in the first row and only "skip" in the second.
    table = load_answer_table()
    table["repeats"]["add"] = 2
    table["novaKinds"].update({
        "household-id": [links.NEW], "visit-limit": [str(limit)], "member-name": ["Sam"],
        "visit-decision": ["visit", "skip"],
    })
    trace = core_runner.session(app, restore=etree.tostring(restore), answer_table=table, question_kinds={
        "/data/full_name": "household-id", "/data/visit_limit": "visit-limit",
        "/data/entries/member_name": "member-name", "/data/entries/decision": "visit-decision",
    })
    [(run, step)] = [(run, step) for run in trace["runs"]
                     if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
    assert run["end"] == "submitted", run
    payload, generated = unmarked_submission(run)
    initial = operations.process_case_blocks(state, _submission(seed))
    assert initial.refusal is None, initial.refusal
    received = operations.process_case_blocks(state, payload, cases=[initial.touched[links.NEW].case])
    assert received.refusal is None, received.refusal
    device = etree.fromstring(step["caseDb"].encode())
    rows = etree.fromstring(step["submission"].encode()).findall("{*}entries")
    assert len(rows) == 2
    results = {}
    for row, answer in zip(rows, decisions, strict=True):
        assert row.findtext("{*}decision") == answer
        converted = answer == "visit"
        expected = [("guardian", "household", "child", links.NEW)] if converted else []
        created, *changes = row.iter(f"{CASE}case")
        key = created.attrib["case_id"]
        assert key in generated and key not in results
        assert created.findtext("{*}create/{*}case_type") == "member"
        assert created.findtext("{*}create/{*}case_name") == "Sam"
        if converted:
            convert, connect = changes
            assert convert.get("case_id") == connect.get("case_id") == key
            assert convert.findtext("{*}update/{*}case_type") == "visit"
            assert connect.find("{*}update") is None
            assert links._xml_links(connect.find("{*}index")) == expected
        else:
            assert not changes
        [local] = device.xpath("case[@case_id=$key]", key=key)
        server = received.touched[generated[key]].case
        assert server.name == local.findtext("case_name") == "Sam"
        assert server.type == local.get("case_type") == ("visit" if converted else "member")
        assert links._server_links(server) == links._xml_links(local.findall("index/*")) == expected
        results[key] = {"name": server.name, "type": server.type, "links": links._server_links(server)}
    assert set(received.touched) == {generated[key] for key in results}
    return {"worker": step, "server": results}


def test_only_converted_rows_gain_a_guardian(hq, core_runner, editor_driver, tmp_path):
    with hq_check(links.CONFIGURATION) as (state, record):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _author(author)
        original = operations.held_app(state, app_id).get_module(0).get_form(0)
        menu_id, form_id, xmlns = original.get_module().unique_id, original.unique_id, original.xmlns

        def observe(stage, label):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            xml = etree.fromstring(saved.stored_source.encode())
            assert label in xml.xpath("//*[local-name()='value']/text()")
            blocks = [node for node in xml.iter() if node.get(f"{VELLUM}role") == "SaveToCase"]
            assert [(etree.QName(node.getparent()).localname, etree.QName(node).localname,
                     node.get(f"{VELLUM}case_type")) for node in blocks] == [
                ("entries", "member", "member"), ("visits", "convert", "member"), ("connections", "connect", "visit"),
            ]
            held = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (held.get_module().unique_id, held.unique_id, held.xmlns) == (menu_id, form_id, xmlns)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as native:
                assert native["admitted"], native["problems"]
                outcomes = {
                    name: _submit(state, core_runner, native["app"], held, limit, decisions)
                    for name, limit, decisions in (
                        ("visit", 2, ("visit", "visit")),
                        ("skip", 0, ("skip", "skip")),
                        ("mixed", 1, ("visit", "skip")),
                    )
                }
            write_evidence(f"case-link-groups-{stage}", {"source": saved.stored_source, "outcomes": outcomes})

        observe("original", LABEL)
        capture = links._source_reader(author, app_id)

        def publish(stage, source, label, edit=None):
            journey = f"case-link-groups-{stage}"
            target = {"appId": app_id, "domain": state.domain}
            if edit:
                target["mutations"] = [edit]
            [reading] = retain.run_bundle([{
                "id": journey, "mode": "first-read", "input": source, "emitApplication": target,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
            links._assert_link_claims(source, reading, "entries/connections/connect", "guardian")
            doc = {k: v for k, v in reading["held"][0]["found"].items() if k not in {"fieldParent", "refIndex"}}
            catalog = {row["name"]: row.get("relations", []) for row in doc["caseTypes"]}
            assert catalog["visit"] == [GUARDIAN] and not catalog["member"], catalog
            [menu] = doc["moduleOrder"]
            [form] = doc["formOrder"][menu]
            created, convert, connect = doc["forms"][form]["caseOperations"]
            assert created["caseType"] == "member" and created["target"] == {"kind": "new"}
            assert convert["target"] == connect["target"] == {"kind": "op", "opUuid": created["uuid"]}
            assert convert["retype"] == "visit" and connect["placement"]["noImplicitUpdate"]
            [link] = connect["links"]
            assert link["target"]["kind"] == "expression" and link["nativeIndex"] == "lookup"
            assert {k: link[k] for k in GUARDIAN} == GUARDIAN
            places = reading["firstPublishPlaces"]
            changes = set(reading["firstPublish"])
            assert "forms-and-settings-rewritten" in changes
            assert changes == {row["id"] for row in places}
            assert changes <= {"forms-and-settings-rewritten", "incomplete-forms-tile-hidden",
                               "list-settings-respelled", "form-titles-written"}, changes
            write_evidence(f"{journey}-reading", {"changes": places, "doc": doc})
            application = reading["application"]
            with author.step(f"publish-{journey}"):
                upload = nova_shaped_upload(application, application["name"], app_id=app_id)
                reply = operations.apply_upload(state, upload)
            assert reply.status == 200 and reply.response["success"] and reply.response["app_id"] == app_id, reply
            observe(stage, label)
            if edit:
                doc["fields"][edit["uuid"]].update(edit["patch"])
            wire = [
                {"entityKind": "module", "novaEntityUuid": menu, "uniqueId": menu_id, "xmlns": None},
                {"entityKind": "form", "novaEntityUuid": form, "uniqueId": form_id, "xmlns": xmlns},
            ]
            source = capture()
            [read] = retain.run_bundle([{
                "id": f"{journey}-read-back", "mode": "read-back", "canon": True, "expected": doc,
                "input": {**source, "identity": "match", "appId": doc["appId"],
                          "document": {"doc": doc, "identity": wire}},
            }])
            assert read["kind"] == "read" and read["differences"] == [], read
            links._assert_link_claims(source, read, "entries/connections/connect", "guardian")
            return doc, source

        adopted, refreshed = publish("adopted", capture(), LABEL)
        [decision] = [key for key, field in adopted["fields"].items() if field["id"] == "decision"]
        publish("edited", refreshed, EDITED, {
            "kind": "updateField", "uuid": decision, "targetKind": "text",
            "patch": {"label": {"parts": [{"kind": "text", "text": EDITED}]}},
        })
