"""A shared question can update a visit. Only the saved link guard also writes household to its type."""

import base64

import pytest
from lxml import etree

from proof.core.client import load_answer_table
from proof.core.test_session import commands, form_step
from proof.editors import pages, test_retained_case_links as links, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_advanced_index_identifier import LOOKUP_FORM, _worker_case, _worker_database
from proof.editors.test_remaining_save_to_case import CASE, VELLUM
from proof.editors.test_save_to_case_type_expression import _built_archive
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source, new_advanced_module
from proof.matrix.variants.questions import SESSION_INSTANCE, _block, _with_blocks
from proof.observe import casedata
from proof.observe.sessions import admitted, unmarked_submission

LABEL = "Age at visit"
EDITED = "How old were they at this visit?"
COMPANION = {"identifier": "companion", "targetType": "pet", "relationship": "child"}
PET = "instance('casedb')/casedb/case[@case_id = 'pet-1' and @case_type = 'pet']/@case_id"
GUARD = "nova_guard_save_type"


def _author(author, guarded):
    from corehq.apps.app_manager.models import LoadUpdateAction

    app_id = _pages.new_app(author)
    _pages.turn_web_apps_on(author, app_id)
    new_advanced_module(author, app_id, "Households")
    new_advanced_module(author, app_id, "Visits")
    parent = ops.upload_form_source(author, app_id, 0, 0, _source(("age", LABEL, "int")), "age")
    ops.builder_save(author, app_id, 0, 0)
    blocks = [_block(
        "save", "household",
        '<update><age_at_visit/></update><index><companion case_type="pet" relationship="child"/></index>',
        "instance('commcaresession')/session/data/case_id_destination",
        [("update/age_at_visit", 'calculate="/data/age" relevant="count(/data/age) > 0"'),
         ("index/companion", f'calculate="{PET}"')],
    )]
    if guarded:
        own = "current()/../../../save/case/@case_id"
        blocks.append(_block(
            GUARD, "household", "<update><case_type/></update>",
            f"if(count({PET}) > 0 and string({PET}) != {own}, {own}, '')",
            [("update/case_type", "calculate=\"'household'\"")],
        ))

    def save_to_case(_root, form):
        return _with_blocks(
            form.source, blocks, data_before="<age />", binds_before="<itext>", group_after="<h:body>",
            instances=(SESSION_INSTANCE, '<instance src="jr://instance/casedb" id="casedb" />'),
        )

    ops.set_form_source(author, app_id, 0, 0, save_to_case, what="save age and companion")
    _pages.new_form(author, app_id, 1, form_type="shadow")
    _pages.delete_form(author, app_id, 1, 0)
    _pages.save_form_attributes(author, app_id, 1, 0, [
        ("name", "Record visit age"), ("shadow_parent", parent),
    ], "share the household form")

    def configure(app):
        households, visits = app.get_modules()
        households.case_type = "household"
        visits.case_type = "visit"
        households.get_form(0).actions.load_update_cases = [
            LoadUpdateAction(case_tag="destination", case_type="household", details_module=households.unique_id),
        ]
        visits.get_form(0).extra_actions.load_update_cases = [
            LoadUpdateAction(case_tag="destination", case_type="visit", details_module=visits.unique_id),
        ]

    _pages.change_app_model(author, app_id, "shared visit selection", configure)
    return app_id


def _walk(state, core_runner, app, xmlns, guarded, hit):
    from casexml.apps.case.exceptions import IllegalCaseId

    old = (("companion", "pet", "old-pet", "child"),)
    household = _worker_case("selected-household", "household", "Household", indices=old)
    visit = _worker_case("selected-visit", "visit", "Visit", indices=old)
    database = _worker_database(
        _worker_case("old-pet", "pet", "Old companion"),
        _worker_case("pet-1", "pet" if hit else "clinic", "Candidate"), household, visit,
    )
    restore = casedata.restore(database, state.domain)
    found = core_runner.evaluate(
        formBase64=base64.b64encode(LOOKUP_FORM).decode(), restoreBase64=base64.b64encode(restore).decode(),
        expressions=[f"instance('casedb')/casedb/case[@case_id = '{case.case_id}']/index/companion"
                     for case in (household, visit)], instances=["casedb"],
    )
    assert [value.get("value") for value in found["values"]] == ["old-pet", "old-pet"], found
    table = load_answer_table()
    table["novaKinds"]["visit-age"] = ["42"]
    trace = core_runner.session(app, restore=restore, answer_table=table, question_kinds={"/data/age": "visit-age"})
    evidence = []
    for command, selected in (("m0-f0", household), ("m1-f0", visit)):
        [run] = [one for one in trace["runs"] if command in commands(one)]
        step = form_step(run)
        assert step and step.get("xmlns") == xmlns, run
        payload, _ = unmarked_submission(run)
        main, *guards = etree.fromstring(payload).iter(f"{CASE}case")
        key = selected.case_id
        assert main.get("case_id") == key
        [answer] = main.find(f"{CASE}update")
        assert (answer.tag, answer.text) == (f"{CASE}age_at_visit", "42")
        expected = [("companion", "pet", "child", "pet-1" if hit else "")]
        assert links._xml_links(main.find(f"{CASE}index")) == expected
        assert [guard.get("case_id") for guard in guards] == ([key if hit else ""] if guarded else [])
        if guarded:
            assert guards[0].findtext(f"{CASE}update/{CASE}case_type") == "household"
        cases = casedata.hq_cases(database, state.domain)
        [before] = [case for case in cases if case.case_id == key]
        assert links._server_links(before) == [("companion", "pet", "child", "old-pet")]
        received = operations.process_case_blocks(state, payload, cases=cases)
        row = {"command": command, "script": run["script"], "worker": step}
        evidence.append(row)
        if guarded and not hit:
            # A blank ID in the second block refuses the submission. Core returns no post-submit database.
            assert run["end"] == "submission-refused", run
            assert step["processing"]["class"] == "org.javarosa.xml.util.InvalidStructureException"
            assert "The case_id attribute of a <case>" in step["processing"]["message"]
            assert isinstance(received.refusal, IllegalCaseId) and not received.touched, received
            row["refused"] = str(received.refusal)
            continue
        assert run["end"] == "submitted", run
        assert received.refusal is None and set(received.touched) == {key}, received
        server = received.touched[key].case
        [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=key)
        assert server.name == device.findtext("case_name") == selected.name
        assert server.type == device.get("case_type") == ("household" if guarded else selected.case_type)
        assert server.case_json["age_at_visit"] == device.findtext("age_at_visit") == "42"
        assert links._server_links(server) == links._xml_links(device.findall("index/*")) == (expected if hit else [])
        row["server"] = {"id": server.case_id, "type": server.type, "age": server.case_json["age_at_visit"],
                         "links": links._server_links(server)}
    return evidence


@pytest.mark.parametrize("guarded", [True, False], ids=["guarded", "unguarded"])
def test_shared_entry_companion_link(hq, core_runner, editor_driver, tmp_path, guarded):
    journey = "shared-companion-" + ("guarded" if guarded else "unguarded")
    with hq_check(links.CONFIGURATION) as (state, record):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _author(author, guarded)

        def identities():
            return [(menu.unique_id, menu.get_form(0).unique_id, menu.get_form(0).xmlns)
                    for menu in operations.held_app(state, app_id).get_modules()]

        original = identities()
        (_, parent, xmlns), (_, entry, shared) = original
        assert shared == xmlns

        def observe(stage, label):
            for form_id in (parent, entry):
                tab = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
                assert tab.save and tab.save.status == 200 and not tab.refused, tab
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, parent)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            source = etree.fromstring(saved.stored_source.encode())
            assert label in source.xpath("//*[local-name()='value']/text()")
            names = [etree.QName(node).localname for node in source.iter() if node.get(f"{VELLUM}role") == "SaveToCase"]
            assert names == (["save", GUARD] if guarded else ["save"])
            assert identities() == original
            held = operations.held_app(state, app_id)
            assert held.get_form(entry).shadow_parent_form_id == parent
            [primary] = held.get_form(parent).actions.load_update_cases
            [replacement] = held.get_form(entry).extra_actions.load_update_cases
            assert primary.case_tag == replacement.case_tag == "destination"
            assert (primary.case_type, primary.details_module) == ("household", original[0][0])
            assert (replacement.case_type, replacement.details_module) == ("visit", original[1][0])
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as native:
                assert native["admitted"], native["problems"]
                results = {name: _walk(state, core_runner, native["app"], xmlns, guarded, hit)
                           for name, hit in (("hit", True), ("miss", False))}
            write_evidence(f"{journey}-{stage}", {"source": saved.stored_source, "results": results})

        observe("original", LABEL)
        capture = links._source_reader(author, app_id)

        def publish(stage, source, label, edit=None):
            target = {"appId": app_id, "domain": state.domain}
            if edit:
                target["mutations"] = [edit]
            [reading] = retain.run_bundle([{
                "id": f"{journey}-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
            links._assert_link_claims(source, reading, "nova_operations/save", "companion")
            doc = {k: v for k, v in reading["held"][0]["found"].items() if k not in {"fieldParent", "refIndex"}}
            catalog = {row["name"]: row.get("relations", []) for row in doc["caseTypes"]}
            assert catalog["household"] == [COMPANION] and catalog["visit"] == ([] if guarded else [COMPANION])
            [shadow] = [form["shadowOf"] for form in doc["forms"].values() if form.get("shadowOf")]
            [choice] = shadow["selections"]
            assert (choice["kind"], choice["caseType"]) == ("replace", "visit")
            [own] = doc["forms"][shadow["form"]]["caseOperations"]
            assert own["action"] == "own" and [w["property"] for w in own["writes"]] == ["age_at_visit"]
            [link] = own["links"]
            assert link.get("nativeIndex") == (None if guarded else "lookup")
            assert link["target"] == {"kind": "expression", "expr": {
                "kind": "term", "term": {"kind": "literal", "value": "pet-1"},
            }}
            changes = set(reading["firstPublish"])
            assert "forms-and-settings-rewritten" in changes
            assert changes == {row["id"] for row in reading["firstPublishPlaces"]}
            assert changes <= {"forms-and-settings-rewritten", "incomplete-forms-tile-hidden",
                               "case-settings-respelled", "list-settings-respelled", "form-titles-written"}, changes
            write_evidence(f"{journey}-{stage}-reading", {"changes": reading["firstPublishPlaces"], "doc": doc})
            application = reading["application"]
            with author.step(f"publish-{journey}-{stage}"):
                reply = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert reply.status == 200 and reply.response["success"] and reply.response["app_id"] == app_id, reply
            observe(stage, label)
            if edit:
                doc["fields"][edit["uuid"]].update(edit["patch"])
            wire = []
            for menu, (menu_id, form_id, namespace) in zip(doc["moduleOrder"], original, strict=True):
                [form] = doc["formOrder"][menu]
                wire.append({"entityKind": "module", "novaEntityUuid": menu, "uniqueId": menu_id, "xmlns": None})
                wire.append({"entityKind": "form", "novaEntityUuid": form, "uniqueId": form_id,
                             "xmlns": namespace if form_id == parent else None})
            fresh = capture()
            [read] = retain.run_bundle([{
                "id": f"{journey}-{stage}-read-back", "mode": "read-back", "canon": True, "expected": doc,
                "input": {**fresh, "identity": "match", "appId": doc["appId"],
                          "document": {"doc": doc, "identity": wire}},
            }])
            assert read["kind"] == "read" and read["differences"] == [], read
            links._assert_link_claims(fresh, read, "nova_operations/save", "companion")
            return doc, fresh

        adopted, refreshed = publish("adopted", capture(), LABEL)
        [age] = [key for key, field in adopted["fields"].items() if field["id"] == "age"]
        publish("edited", refreshed, EDITED, {
            "kind": "updateField", "uuid": age, "targetKind": adopted["fields"][age]["kind"],
            "patch": {"label": {"parts": [{"kind": "text", "text": EDITED}]}},
        })
