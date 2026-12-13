"""A saved empty relationship removes a link. A guard can check the opening type and keep a new label."""

import base64
import json
from dataclasses import replace

import pytest
from lxml import etree

from proof.checks import manifest_usage, parity
from proof.checks.manifest_value_classes import _savetocase_index_at
from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.test_session import form_step
from proof.editors import compare, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_advanced_index_identifier import LOOKUP_FORM
from proof.editors.test_remaining_save_to_case import CASE, VELLUM, _survey_run
from proof.hq import operations
from proof.hq import redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_expressions import declare_instances
from proof.matrix.bases.hq_questions import BASE
from proof.matrix.registry import Declaration
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

VISIT = "visit-to-update"
OLD = "previous-household"
NEW = "new-household"
OTHER = "clinic-record"
SIBLING = "other-household"
NOTE = "Visited today"
PARENT = "instance('casedb')/casedb/case[@case_id = /data/full_name and @case_type = 'household']/@case_id"
SECOND = "instance('casedb')/casedb/case[@case_id = /data/sibling_key and @case_type = 'household']/@case_id"
GUARD = "nova_guard_record_visit_type"
VISIT_ID = "current()/../../../record_visit/case/@case_id"
GUARD_ID = f"if(count({PARENT}) > 0 and string({PARENT}) != {VISIT_ID}, {VISIT_ID}, '')"
LABEL = "Notes for this visit"
EDITED = "What changed at this visit?"
CONFIGURATION = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})


def _questions(name, mode):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(name)
    if mode != "paired":
        form.new_question("visit_key", "Visit ID")
    form.new_question("full_name", "Household ID")
    if mode != "paired":
        form.new_question("sibling_key", "Other household ID")
    form.new_question("note", LABEL)
    if mode in ("lookup", "guarded", "paired"):
        declare_instances(form, (("casedb", "jr://instance/casedb"),))
    return form.tostring(xml_declaration=True).decode()


def _author(author, mode, *, parent_type="household"):
    """The designer builds the transaction, including the bind with no calculation (saveToCase.js::getBindList)."""
    app_id = _pages.new_app(author)
    _pages.turn_web_apps_on(author, app_id)
    _pages.new_survey_module(author, app_id, name="Visits")
    ops.upload_form_source(author, app_id, 0, 0, lambda name: _questions(name, mode), "visit-questions")
    questions = []
    if mode == "paired":
        # Both names read the same opening household. Only site writes the type the earlier change gives it.
        links = {"home": ("household", PARENT), "site": ("clinic", PARENT)}
        questions.append({"type": "SaveToCase", "id": "convert", "properties": {
            "case_id": PARENT, "case_type": "household", "user_id": "/data/meta/userID",
            "useUpdate": True, "updateProperty": {"case_type": {"calculate": "'clinic'"}},
        }})
        visit = {
            "useCreate": True, "case_id": "uuid()", "caseName": "/data/full_name", "ownerId": "/data/meta/userID",
            "createProperty": {"note": {"calculate": "/data/note"}},
        }
    else:
        lookup = mode in ("lookup", "guarded")
        if mode == "unlink":
            # Cross both choices of Parent / Host Case Type with both ways to leave the ID empty.
            links = {
                "parent": ("household", "''"),
                "parent_neither": ("", ""),
                "parent_no_calculation": ("household", ""),
                "parent_no_type": ("", "''"),
            }
        else:
            links = {"parent": (parent_type, PARENT if lookup else "/data/full_name")}
        links["sibling"] = ("household", SECOND if lookup else "/data/sibling_key")
        visit = {
            "case_id": "/data/visit_key", "useUpdate": True, "updateProperty": {"note": {"calculate": "/data/note"}},
        }
    questions.append({"type": "SaveToCase", "id": "record_visit", "properties": {
        **visit, "case_type": "visit", "user_id": "/data/meta/userID",
        "useIndex": True,
        "indexProperty": {
            key: {"case_type": label, "relationship": "child", "calculate": calculation}
            for key, (label, calculation) in links.items()
        },
    }})
    if mode in ("guarded", "paired"):
        questions.append({"type": "SaveToCase", "id": GUARD, "properties": {
            "case_id": GUARD_ID,
            "case_type": "visit", "user_id": "/data/meta/userID",
            "useUpdate": True, "updateProperty": {"case_type": {"calculate": "'visit'"}},
        }})
    made = ops.builder_save(author, app_id, 0, 0, edit={"way": "add-questions", "questions": questions})
    assert made.loaded and made.saved and not made.page_errors and not made.question_errors(), made
    return app_id, links


def _assert_source(core_runner, xml, mode, links, label):
    source = etree.fromstring(xml.encode())
    blocks = [row for row in source.iter() if row.get(f"{VELLUM}role") == "SaveToCase"]
    expected = [("record_visit", "visit")]
    if mode == "paired":
        expected.insert(0, ("convert", "household"))
    if mode in ("guarded", "paired"):
        expected.append((GUARD, "visit"))
    assert [(etree.QName(row).localname, row.get(f"{VELLUM}case_type")) for row in blocks] == expected
    assert label in source.xpath("//*[local-name()='value']/text()")
    [visit] = [row for row in blocks if etree.QName(row).localname == "record_visit"]
    [index] = visit.iter(f"{CASE}index")
    assert [(etree.QName(node).localname, node.get("case_type"), node.get("relationship")) for node in index] == [
        (key, link_type, "child") for key, (link_type, _) in links.items()
    ]
    pairs = []
    calculations = {f"/data/record_visit/case/index/{key}": value for key, (_, value) in links.items()}
    if mode == "paired":
        calculations["/data/convert/case/@case_id"] = PARENT
        calculations["/data/convert/case/update/case_type"] = "'clinic'"
    if mode in ("guarded", "paired"):
        calculations[f"/data/{GUARD}/case/@case_id"] = GUARD_ID
        calculations[f"/data/{GUARD}/case/update/case_type"] = "'visit'"
    for path, calculation in calculations.items():
        [bind] = source.iterfind(f".//{{{XFORMS}}}bind[@nodeset='{path}']")
        if not calculation:
            assert "calculate" not in bind.attrib
        else:
            pairs.append([calculation, bind.attrib["calculate"]])
    trees = core_runner.request("xpathSame", deadline=60.0, pairs=pairs)["results"]
    assert len(trees) == len(pairs) and all(tree["same"] for tree in trees), (pairs, trees)


def _seed(core_runner, links):
    """Read every preexisting link through Core before any of the walks can remove it."""
    old = "".join(f'<{key} case_type="household" relationship="child">{OLD}</{key}>' for key in [*links, "untouched"])
    cases = [
        _case(OLD, _create("household", "Previous household")),
        _case(NEW, _create("household", "New household")),
        _case(OTHER, _create("clinic", "Clinic")),
        _case(SIBLING, _create("household", "Other household")),
        _case(VISIT, _create("visit", "Visit") + f"<update><note>Pending</note></update><index>{old}</index>"),
    ]
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    for case in cases:
        restore.append(etree.fromstring(case.encode()))
    restored = etree.tostring(restore)
    found = core_runner.evaluate(
        formBase64=base64.b64encode(LOOKUP_FORM).decode(),
        restoreBase64=base64.b64encode(restored).decode(),
        expressions=[f"instance('casedb')/casedb/case[@case_id = '{VISIT}']/index/{key}" for key in links],
        instances=["casedb"],
    )
    assert [value.get("value") for value in found["values"]] == [OLD] * len(links), found
    return restored, _submission(*cases)


def _server_links(case):
    # SqlCaseUpdateStrategy._apply_index_action retains deleted indices with an empty referenced_id.
    return sorted((i.identifier, i.referenced_type, i.relationship, i.referenced_id) for i in case.live_indices)


def _xml_links(index):
    return sorted((etree.QName(i).localname, i.get("case_type"), i.get("relationship"), i.text or "") for i in index)


def _blank_id_refusal(run, received, answer):
    from casexml.apps.case.exceptions import IllegalCaseId

    step = form_step(run)
    assert run["end"] == "submission-refused", run
    assert step["processing"]["class"] == "org.javarosa.xml.util.InvalidStructureException"
    assert "The case_id attribute of a <case>" in step["processing"]["message"]
    assert isinstance(received.refusal, IllegalCaseId) and not received.touched, received
    return {"answer": answer, "worker": step, "refused": str(received.refusal)}


def _submit_paired(state, core_runner, app, form, seed, answer):
    """Core CaseXmlParser.indexCase and HQ SqlCaseUpdateStrategy._apply_index_action keep both labels by name."""
    restore, initial = seed
    run = _survey_run(core_runner, app, form, {"/data/full_name": answer, "/data/note": NOTE}, restore=restore)
    step = form_step(run)
    convert, visit, guard = etree.fromstring(step["submission"].encode()).iter(f"{CASE}case")
    key = visit.attrib["case_id"]
    selected = NEW if answer == NEW else ""
    expected = [("home", "household", "child", selected), ("site", "clinic", "child", selected)]
    assert convert.get("case_id") == selected
    assert convert.findtext(f"{CASE}update/{CASE}case_type") == "clinic"
    assert key and visit.findtext(f"{CASE}create/{CASE}case_type") == "visit"
    assert visit.findtext(f"{CASE}create/{CASE}case_name") == answer
    assert _xml_links(visit.find(f"{CASE}index")) == expected
    assert guard.get("case_id") == (key if selected else "")
    assert guard.findtext(f"{CASE}update/{CASE}case_type") == "visit"

    before = operations.process_case_blocks(state, initial)
    assert before.refusal is None, before.refusal
    assert before.touched[NEW].case.type == "household" and before.touched[OTHER].case.type == "clinic"
    payload, generated = unmarked_submission(run)
    received = operations.process_case_blocks(state, payload, cases=[row.case for row in before.touched.values()])
    if not selected:
        # Both the conversion and the guard miss. A refusal alone would miss a dropped check on the visit.
        return _blank_id_refusal(run, received, answer)

    assert run["end"] == "submitted", run
    assert received.refusal is None and set(received.touched) == {NEW, generated[key]}, received
    device = etree.fromstring(step["caseDb"].encode())
    [converted] = device.xpath("case[@case_id=$key]", key=NEW)
    [created] = device.xpath("case[@case_id=$key]", key=key)
    assert received.touched[NEW].case.type == converted.get("case_type") == "clinic"
    server = received.touched[generated[key]].case
    assert server.type == created.get("case_type") == "visit"
    assert server.name == created.findtext("case_name") == NEW
    assert server.case_json["note"] == created.findtext("note") == NOTE
    assert _xml_links(created.find("index")) == _server_links(server) == expected
    return {"answer": answer, "worker": step, "serverType": received.touched[NEW].case.type,
            "serverLinks": _server_links(server), "serverNote": server.case_json["note"]}


def _submit(state, core_runner, app, form, seed, mode, links, answer, sibling):
    restore, initial = seed
    run = _survey_run(core_runner, app, form, {
        "/data/visit_key": VISIT, "/data/full_name": answer, "/data/sibling_key": sibling, "/data/note": NOTE,
    }, restore=restore)
    before = operations.process_case_blocks(state, initial)
    assert before.refusal is None, before.refusal
    assert _server_links(before.touched[VISIT].case) == sorted(
        (key, "household", "child", OLD) for key in [*links, "untouched"]
    )
    # A direct ID has no type test. A missing or wrong-type selector produces a present empty leaf.
    parent = answer if mode == "direct" or (mode != "unlink" and answer == NEW) else ""
    neighbor = SIBLING if sibling == SIBLING else ""
    expected = sorted(
        (key, link_type, "child", neighbor if key == "sibling" else parent)
        for key, (link_type, _) in links.items()
    )
    payload, _ = unmarked_submission(run)
    transaction, *guards = etree.fromstring(payload).iter(f"{CASE}case")
    assert transaction.get("case_id") == VISIT
    assert transaction.findtext(f"{CASE}update/{CASE}note") == NOTE
    assert _xml_links(transaction.find(f"{CASE}index")) == expected
    assert [guard.get("case_id") for guard in guards] == (
        [VISIT if parent else ""] if mode == "guarded" else []
    )
    if guards:
        assert guards[0].findtext(f"{CASE}update/{CASE}case_type") == "visit"
    received = operations.process_case_blocks(state, payload, cases=[row.case for row in before.touched.values()])
    step = form_step(run)
    if mode == "guarded" and not parent:
        return _blank_id_refusal(run, received, answer)
    assert run["end"] == "submitted", run
    assert received.refusal is None and set(received.touched) == {VISIT}, received
    server = received.touched[VISIT].case
    [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=VISIT)
    assert server.case_json["note"] == device.findtext("note") == NOTE
    assert server.type == device.get("case_type") == "visit"
    live = sorted([row for row in expected if row[-1]] + [("untouched", "household", "child", OLD)])
    assert _xml_links(device.find("index")) == _server_links(server) == live
    return {"answer": answer, "sibling": sibling, "worker": step,
            "serverLinks": _server_links(server), "serverNote": server.case_json["note"]}


def _assert_read(doc, mode, links):
    [form] = doc["forms"].values()
    if mode == "paired":
        convert, operation = form["caseOperations"]
        assert (convert["action"], convert["caseType"], convert["retype"]) == ("update", "household", "clinic")
        assert operation["action"] == "create" and operation["target"] == {"kind": "new"}
        home, site = operation["links"]
        # The two identical selectors and a single check cannot distinguish these assignments on their own.
        assert home["nativeIndex"] == "lookup" and "nativeIndex" not in site
        assert convert["target"] == home["target"] == site["target"]
        assert not any(link.get("keepTargetId") for link in (home, site))
        catalog = {row["name"]: row.get("relations", []) for row in doc["caseTypes"]}
        assert not catalog["household"] and not catalog["clinic"], catalog
        assert sorted(catalog["visit"], key=lambda row: row["identifier"]) == [
            {"identifier": "home", "targetType": "household", "relationship": "child"},
            {"identifier": "site", "targetType": "clinic", "relationship": "child"},
        ], catalog
    else:
        [operation] = form["caseOperations"]
        assert operation["action"] == "update"
    assert operation["caseType"] == "visit"
    assert [link["identifier"] for link in operation["links"]] == list(links)
    for link in operation["links"]:
        link_type, calculation = links[link["identifier"]]
        assert link["targetType"] == link_type and link["relationship"] == "child"
        if calculation in ("", "''"):
            assert link["target"] is None
        else:
            assert link["target"]["kind"] == "expression"
        if mode == "paired":
            continue
        native = None
        if calculation == "''":
            native = "empty"
        elif calculation == SECOND or (calculation == PARENT and mode == "lookup"):
            native = "lookup"
        assert link.get("nativeIndex") == native, link
    assert all(case_type["name"] for case_type in doc["caseTypes"])


def _assert_link_claims(source, reading, block, *names):
    """Each index leaf in HQ's form needs its own held claim, even when no calculation names it."""
    key = "xform:model/instance//*"
    entry = "questions/savetocase-link-index-name-child-extension-and-unlink-empty"
    manifest = parity.manifest()
    [row] = [item for item in manifest.entries[key] if item.id == entry]
    assert row.disposition == "HELD"
    paths, places = [], []
    for use in parity.source_uses(json.loads(source["source"]["body"]), manifest).uses:
        if use.key != key:
            continue
        form, _, index = _savetocase_index_at(use)
        if index is None or use.at.element.getparent() is not index:
            continue
        assert manifest_usage.standing(manifest, use)[0] == manifest_usage.HELD
        paths.append((use.artifact, form.paths[use.at.element]))
        places.append((use.artifact, use.where, "held"))
    assert sorted(paths) == sorted(("form:0.0", f"/data/{block}/case/index/{name}") for name in names)
    # The generic parity join permits another allowing entry at the same place.
    # Here a claim for a block or its calculation cannot stand in for the link.
    claims = [(r.artifact, r.where, r.standing) for r in parity.records_of(reading["claims"])
              if r.key == key and r.entry == entry]
    assert sorted(claims) == sorted(places)


def _source_reader(author, app_id):
    from corehq import privileges

    state = author.state
    base = replace(BASE, configuration=CONFIGURATION, declaration=Declaration(runs_only_on=None))
    with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        with author.step("case-links-reader"):
            credential = operations.seed_api_user(state, "case-links@example.invalid", edit_locations=True)

    def capture():
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            responses = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        return retain.reading_input(responses, data, media, base, claims="full")

    return capture


@pytest.mark.parametrize(("mode", "parent_type", "answers"), [
    pytest.param("direct", "", [OTHER], id="blank-type"),
    pytest.param("lookup", "clinic", [NEW, OTHER], id="different-type"),
])
def test_nova_stops_at_an_active_link_whose_type_it_cannot_keep(
    hq, core_runner, editor_driver, tmp_path, mode, parent_type, answers,
):
    """An active ID can have a blank label. A household lookup can write a clinic label with no retype."""
    with hq_check(CONFIGURATION) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id, links = _author(author, mode, parent_type=parent_type)
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
        _assert_source(core_runner, saved.stored_source, mode, links, LABEL)
        seed = _seed(core_runner, links)
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path)) as native:
            assert native["admitted"], native["problems"]
            # The lookup links a household under the clinic label but removes the old link for a clinic ID.
            results = [_submit(state, core_runner, native["app"], form, seed, mode, links, answer, SIBLING)
                       for answer in answers]

        journey = f"retained-case-links-{mode}-refused"
        capture = _source_reader(author, app_id)
        [read] = retain.run_bundle([{"id": journey, "mode": "first-read", "input": capture()}])
        assert read["kind"] == "account", read
        assert [row["code"] for row in read["findings"]] == [
            "questions/savetocase-block-outside-nova-s-own-block-shape",
        ], read["findings"]
        [finding] = read["findings"]
        assert finding["place"]["kind"] == "question" and finding["place"]["path"] == "record_visit", finding
        write_evidence(journey, {"source": saved.stored_source, "outcomes": results, "finding": finding})


@pytest.mark.parametrize("mode", ["unlink", "lookup", "guarded", "paired"])
def test_vellum_keeps_the_saved_link_action_after_adoption_and_a_later_nova_edit(
    hq, core_runner, editor_driver, tmp_path, mode,
):
    journey = f"retained-case-links-{mode}"
    with hq_check(CONFIGURATION) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id, links = _author(author, mode)
        original = operations.held_app(state, app_id).get_module(0).get_form(0)
        menu_id, form_id, xmlns = original.get_module().unique_id, original.unique_id, original.xmlns
        seed = _seed(core_runner, links)
        answers = [(NEW, SIBLING)]
        if mode in ("lookup", "guarded"):
            # Only the first selector participates in the guard. A miss on the second always unlinks it.
            answers.extend([(OTHER, SIBLING), ("missing", SIBLING), (NEW, OTHER)])

        def observe(stage, label):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            _assert_source(core_runner, saved.stored_source, mode, links, label)
            held = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (held.get_module().unique_id, held.unique_id, held.xmlns) == (menu_id, form_id, xmlns)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as native:
                assert native["admitted"], native["problems"]
                if mode == "paired":
                    results = [_submit_paired(state, core_runner, native["app"], held, seed, answer)
                               for answer in (NEW, OTHER)]
                else:
                    results = [_submit(state, core_runner, native["app"], held, seed, mode, links, answer, sibling)
                               for answer, sibling in answers]
            write_evidence(f"{journey}-{stage}", {"source": saved.stored_source, "outcomes": results})

        observe("original", LABEL)
        capture = _source_reader(author, app_id)

        def publish(stage, source, mutations=None):
            publish_to = {"appId": app_id, "domain": state.domain}
            if mutations is not None:
                publish_to["mutations"] = mutations
            [reading] = retain.run_bundle([{
                "id": f"{journey}-{stage}", "mode": "first-read", "input": source, "emitApplication": publish_to,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
            _assert_link_claims(source, reading, "record_visit", *links)
            doc = {k: v for k, v in reading["held"][0]["found"].items() if k not in {"fieldParent", "refIndex"}}
            _assert_read(doc, mode, links)
            changes = reading["firstPublish"]
            places = reading["firstPublishPlaces"]
            assert "forms-and-settings-rewritten" in changes
            assert set(changes) == {row["id"] for row in places}
            assert set(changes) <= {"forms-and-settings-rewritten", "incomplete-forms-tile-hidden",
                                    "list-settings-respelled", "form-titles-written"}, changes
            write_evidence(f"{journey}-{stage}-reading", {"source": source, "changes": places, "doc": doc})
            application = reading["application"]
            with author.step(f"publish-{journey}-{stage}"):
                upload = nova_shaped_upload(application, application["name"], app_id=app_id)
                reply = operations.apply_upload(state, upload)
            assert reply.status == 200 and reply.response["success"], reply
            return doc

        def read_back(stage, doc):
            source = capture()
            [menu] = doc["moduleOrder"]
            [form] = doc["formOrder"][menu]
            wire = [
                {"entityKind": "module", "novaEntityUuid": menu, "uniqueId": menu_id, "xmlns": None},
                {"entityKind": "form", "novaEntityUuid": form, "uniqueId": form_id, "xmlns": xmlns},
            ]
            [read] = retain.run_bundle([{
                "id": f"{journey}-{stage}-read-back", "mode": "read-back", "canon": True, "expected": doc,
                "holds": [{"key": "app", "pointer": "", "value": None}],
                "input": {**source, "identity": "match", "appId": doc["appId"],
                          "document": {"doc": doc, "identity": wire}},
            }])
            assert read["kind"] == "read" and read["differences"] == [], read
            _assert_read(read["held"][0]["found"], mode, links)
            _assert_link_claims(source, read, "record_visit", *links)
            return source

        adopted = publish("adopted", capture())
        observe("adopted", LABEL)
        refreshed = read_back("adopted", adopted)
        [note] = [question for question in adopted["fields"].values() if question["id"] == "note"]
        label = {"parts": [{"kind": "text", "text": EDITED}]}
        edited = publish("edited", refreshed, [{
            "kind": "updateField", "uuid": note["uuid"], "targetKind": "text", "patch": {"label": label},
        }])
        edited["fields"][note["uuid"]]["label"] = label
        observe("edited", EDITED)
        read_back("edited", edited)
