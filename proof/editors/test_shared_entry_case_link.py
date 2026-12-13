"""A shared question can update a visit. Only the saved link guard also writes household to its type."""

import base64
from dataclasses import replace

import pytest
from lxml import etree

from proof.core.artifacts import XFORMS
from proof.core.client import load_answer_table
from proof.core.test_session import commands, form_step, screens
from proof.editors import compare, pages, test_retained_case_links as links, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_advanced_index_identifier import LOOKUP_FORM, _worker_case, _worker_database
from proof.editors.test_remaining_save_to_case import CASE, VELLUM
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source, new_advanced_module
from proof.matrix.bases.search import field as search_field, save_search
from proof.matrix.registry import Declaration
from proof.matrix.variants.questions import SESSION_INSTANCE, _block, _with_blocks
from proof.observe import casedata
from proof.observe.build import arrange
from proof.observe.sessions import HqSearches, admitted, answered_cases, unmarked_submission

LABEL = "Age at visit"
EDITED = "How old were they at this visit?"
COMPANION = {"identifier": "companion", "targetType": "pet", "relationship": "child"}
PET = "instance('casedb')/casedb/case[@case_id = 'pet-1' and @case_type = 'pet']/@case_id"
GUARD = "nova_guard_save_type"
SEARCH = ("search-all", "search-primary")
VISIT_ID = "instance('commcaresession')/session/data/case_id_visit"
CASES = "instance('casedb')/casedb/case"
VILLAGE = f"count({CASES}[@case_id = {CASES}[@case_type = 'visit']/index/companion]/village) > 0"


def _configuration(mode):
    # ota.views.app_aware_search checks Simple Case Search before the project's CaseSearchConfig.
    flags = {"SYNC_SEARCH_CASE_CLAIM"} if mode in SEARCH else set()
    if mode in ("search-all", "list-only"):
        flags.add("CASE_SEARCH_ADVANCED")
    return replace(links.CONFIGURATION, case_search_enabled=mode in SEARCH, flags=flags)


def _author(author, mode, *, web_apps=True, search_first=False):
    from corehq.apps.app_manager.models import AutoSelectCase, LoadUpdateAction

    app_id = _pages.new_app(author)
    if web_apps:
        _pages.turn_web_apps_on(author, app_id)
    new_advanced_module(author, app_id, "Households")
    new_advanced_module(author, app_id, "Visits")
    questions = [("age", LABEL, "int")]
    if mode == "calculated":
        questions.append(("directions", "How can we get there?", "string"))
    parent = ops.upload_form_source(author, app_id, 0, 0, _source(*questions), "age")
    ops.builder_save(author, app_id, 0, 0)
    blocks = [_block(
        "save", "household",
        '<update><age_at_visit/></update><index><companion case_type="pet" relationship="child"/></index>',
        "instance('commcaresession')/session/data/case_id_destination",
        [("update/age_at_visit", 'calculate="/data/age" relevant="count(/data/age) > 0"'),
         ("index/companion", f'calculate="{PET}"')],
    )]
    if mode == "guarded":
        own = "current()/../../../save/case/@case_id"
        blocks.append(_block(
            GUARD, "household", "<update><case_type/></update>",
            f"if(count({PET}) > 0 and string({PET}) != {own}, {own}, '')",
            [("update/case_type", "calculate=\"'household'\"")],
        ))

    def save_to_case(_root, form):
        text = _with_blocks(
            form.source, blocks, data_before="<age />", binds_before="<itext>", group_after="<h:body>",
            instances=(SESSION_INSTANCE, '<instance src="jr://instance/casedb" id="casedb" />'),
        )
        if mode != "calculated":
            return text
        root = etree.fromstring(text.encode())
        [directions] = root.findall(f".//{{{XFORMS}}}bind[@nodeset='/data/directions']")
        directions.set("relevant", VILLAGE)
        return etree.tostring(root, encoding="unicode")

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
        extra = visits.get_form(0).extra_actions
        if mode == "calculated":
            # ShadowForm._merge_actions keeps this order. The raw load checks that the ID exists,
            # even though the chosen visit has a different type from the destination's label.
            extra.load_update_cases = [
                LoadUpdateAction(case_tag="visit", case_type="visit", details_module=visits.unique_id),
                LoadUpdateAction(case_tag="destination", case_type="household", details_module=households.unique_id,
                                 auto_select=AutoSelectCase(mode="raw", value_key=VISIT_ID)),
            ]
        else:
            extra.load_update_cases = [
                LoadUpdateAction(case_tag="destination", case_type="visit", details_module=visits.unique_id),
            ]

    _pages.change_app_model(author, app_id, "shared visit selection", configure)
    if mode == "list-only" or mode in SEARCH:
        _pages.save_module_attributes(author, app_id, 1, [("additional_case_types", "clinic")], "include clinics")
    if mode in SEARCH:
        save_search(author, app_id, 1, fields=[search_field("case_name", "Record name")], auto_launch=search_first)
    return app_id


def _database(hit):
    old = (("companion", "pet", "old-pet", "child"),)
    return _worker_database(
        _worker_case("old-pet", "pet", "Old companion"),
        _worker_case("pet-1", "pet" if hit else "clinic", "Candidate"),
        _worker_case("selected-household", "household", "Household", indices=old),
        _worker_case("selected-visit", "visit", "Visit", indices=old),
        _worker_case("selected-clinic", "clinic", "Visit", indices=old),
    )


def _search(state, app_id, core_runner, app, database, restore, script, mode):
    # Take the same path up to the visit list, then choose Search instead of the local row.
    prefix = script[:script.index({"select": "selected-visit"})]
    selected = "selected-clinic" if mode == "search-all" else "selected-visit"
    path = [*prefix, {"select": "action 0"}, {"search": {"case_name": "Visit"}}, {"select": selected}]
    searches = HqSearches(state, database, mode, state.operation, app_id)
    responses = []

    def answer(url, params):
        status, body = searches(url, params)
        responses.append(answered_cases(body))
        return status, body

    with searches.stack:
        [run] = core_runner.session(app, restore=restore, script=[path], searches=answer)["runs"]
    # SessionOp stops after the standalone request rewinds the selected ID. Formplayer continues below.
    assert run["end"] == "no-form", run
    [query] = screens(run, "search")
    [request] = query["requests"]
    assert request["status"] == 200 and set(request["caseTypes"]) == {"visit", "clinic"}, query
    [found] = responses
    assert {"selected-visit", "selected-clinic"} <= set(found), responses
    local, results = screens(run, "case-list")
    assert [row["caseId"] for row in local["rows"]] == ["selected-visit"]
    offered = {"selected-visit", "selected-clinic"} if mode == "search-all" else {"selected-visit"}
    assert {row["caseId"] for row in results["rows"]} == offered, results
    [end] = screens(run, "no-form")
    stack = end["stackAfterEnd"]
    assert stack["nextFrameReady"] and [step["value"] for step in stack["steps"]
                                        if step["id"] == "case_id_destination"] == [selected], stack
    return {"hq": found, "run": run}


def _assert_companion_write(block, *, hit=True, writes=(("age_at_visit", "42"),)):
    update, index = block
    assert update.tag == f"{CASE}update" and index.tag == f"{CASE}index"
    assert [(node.tag, node.text) for node in update] == [(f"{CASE}{key}", value) for key, value in writes]
    expected = [("companion", "pet", "child", "pet-1" if hit else "")]
    assert links._xml_links(index) == expected
    return expected


def _walk(state, app_id, core_runner, app, xmlns, mode, hit, *, linked=True):
    from casexml.apps.case.exceptions import IllegalCaseId

    guarded = mode == "guarded"
    database = _database(hit)
    old, candidate, household, visit, clinic = database.cases
    if mode == "calculated":
        # The other cases still point to the pet. Only a visit's link can reveal the question.
        old = replace(old, properties=(("village", "Linden"),))
        if not linked:
            visit = replace(visit, indices=())
        database = replace(database, cases=(old, candidate, household, visit, clinic))
    restore = casedata.restore(database, state.domain)
    visit_link = f"{CASES}[@case_id = '{visit.case_id}']/index/companion"
    found = core_runner.evaluate(
        formBase64=base64.b64encode(LOOKUP_FORM).decode(), restoreBase64=base64.b64encode(restore).decode(),
        expressions=[f"{CASES}[@case_id = '{household.case_id}']/index/companion",
                     visit_link if linked else f"count({visit_link})"], instances=["casedb"],
    )
    assert [value.get("value") for value in found["values"]] == ["old-pet", "old-pet" if linked else "0"], found
    table = load_answer_table()
    table["novaKinds"]["visit-age"] = ["42"]
    kinds = {"/data/age": "visit-age"}
    if mode == "calculated":
        table["novaKinds"]["visit-directions"] = ["Turn left"]
        kinds["/data/directions"] = "visit-directions"
    trace = core_runner.session(app, restore=restore, answer_table=table, question_kinds=kinds)
    evidence = []
    for command, selected in (("m0-f0", household), ("m1-f0", visit)):
        matches = [one for one in trace["runs"] if command in commands(one)]
        assert len(matches) == 1, (command, trace["runs"])
        [run] = matches
        step = form_step(run)
        assert step and step.get("xmlns") == xmlns, run
        payload, _ = unmarked_submission(run)
        submission = etree.fromstring(payload)
        if mode == "calculated":
            answers = [event["answer"] for event in step["events"] if event.get("dataPath") == "/data/directions"]
            assert answers == (["Turn left"] if linked else []), step
            assert submission.findtext("{*}directions") == ("Turn left" if linked else None), payload
        main, *guards = submission.iter(f"{CASE}case")
        key = selected.case_id
        assert main.get("case_id") == key
        expected = _assert_companion_write(main, hit=hit)
        assert [guard.get("case_id") for guard in guards] == ([key if hit else ""] if guarded else [])
        if guarded:
            assert guards[0].findtext(f"{CASE}update/{CASE}case_type") == "household"
        cases = casedata.hq_cases(database, state.domain)
        [before] = [case for case in cases if case.case_id == key]
        prior = [("companion", "pet", "child", "old-pet")] if selected == household or linked else []
        assert links._server_links(before) == prior
        received = operations.process_case_blocks(state, payload, cases=cases)
        row = {"command": command, "script": run["script"], "worker": step}
        if selected == visit:
            [local] = screens(run, "case-list")
            assert [item["caseId"] for item in local["rows"]] == [visit.case_id], local
            if mode == "calculated":
                assert local["datum"] == "case_id_visit" and local["chosen"] == {"select": key}, local
                [destination] = [s for s in screens(run, "computed") if s["datum"] == "case_id_destination"]
                assert destination["step"]["value"] == key, destination
                row["calculated"] = destination
            row["list"] = local
            if hit and mode in SEARCH:
                row["search"] = _search(state, app_id, core_runner, app, database, restore, run["script"], mode)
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


def _identities(state, app_id):
    return [(menu.unique_id, menu.get_form(0).unique_id, menu.get_form(0).xmlns)
            for menu in operations.held_app(state, app_id).get_modules()]


def _publish_twice(author, app_id, journey, observe, check_doc, *, web_apps=True):
    """Keep each menu and its one form on the original app, including entries sharing another form's source."""
    state = author.state
    original = _identities(state, app_id)
    observe("original", LABEL)
    read_source = links._source_reader(author, app_id)

    def capture():
        source = read_source()
        if not web_apps:
            source["declaration"] = Declaration("android").as_json()
        return source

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
        if not web_apps:
            assert doc["appSettings"]["runsOnlyOn"] == "android"
        check_doc(doc)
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
                         "xmlns": None if doc["forms"][form].get("shadowOf") else namespace})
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


def _check_calculated(doc, shadow):
    visit, destination = shadow["selections"]
    assert (visit["kind"], visit["tag"], visit["caseType"]) == ("add", "visit", "visit")
    assert visit["source"] == {"kind": "choose", "module": doc["moduleOrder"][1]}
    assert (destination["kind"], destination["caseType"]) == ("replace", "household")
    assert destination["source"] == {"kind": "expression", "value": {"kind": "term", "term": {
        "kind": "session-datum", "datum": {"kind": "form-selection", "selection": visit["uuid"]},
    }}}
    # No list column or question writes village. Its only type evidence comes through the visit's index.
    assert [row["name"] for row in doc["caseTypes"]
            if any(prop["name"] == "village" for prop in row["properties"])] == ["pet"]
    [question] = [field for field in doc["fields"].values() if field["id"] == "directions"]
    condition = question["relevant"]
    assert condition["kind"] == "gt" and condition["right"] == {"kind": "term", "term": {"kind": "literal", "value": 0}}
    count = condition["left"]
    assert count["kind"] == "count"
    villages = count["via"]
    assert villages["kind"] == "project" and villages["value"] == {"kind": "prop", "caseType": "pet", "property": "village"}
    assert (villages["of"]["kind"], villages["of"]["source"]) == ("cases", "casedb")
    [match] = villages["of"]["where"]
    assert match["kind"] == "eq" and match["left"] == {
        "kind": "term", "term": {"kind": "prop", "caseType": "pet", "property": "case_id"},
    }
    assert match["right"] == {
        "kind": "project", "value": {"kind": "case-index", "caseType": "visit", "identifier": "companion"},
        "of": {"kind": "cases", "source": "casedb", "where": [{
            "kind": "eq", "left": {"kind": "term", "term": {"kind": "case-row-type"}},
            "right": {"kind": "term", "term": {"kind": "case-type", "caseType": "visit"}},
        }]},
    }


def _round_trip(editor_driver, mode, journey, worker, *, web_apps):
    guarded = mode == "guarded"
    additional = ["clinic"] if mode == "list-only" or mode in SEARCH else []
    with hq_check(_configuration(mode)) as (state, record):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _author(author, mode, web_apps=web_apps, search_first=web_apps and mode in SEARCH)
        original = _identities(state, app_id)
        (_, parent, xmlns), (_, entry, shared) = original
        assert shared == xmlns

        def observe(stage, label):
            if mode in SEARCH:
                search = pages.fresh_section_save(editor_driver, state, pages.CASE_SEARCH, app_id, original[1][0])
                assert search.save and search.save.status == 200 and not search.refused, search
            for form_id in (parent, entry):
                tab = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
                assert tab.save and tab.save.status == 200 and not tab.refused, tab
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, parent)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            source = etree.fromstring(saved.stored_source.encode())
            assert label in source.xpath("//*[local-name()='value']/text()")
            names = [etree.QName(node).localname for node in source.iter() if node.get(f"{VELLUM}role") == "SaveToCase"]
            assert names == (["save", GUARD] if guarded else ["save"])
            assert _identities(state, app_id) == original
            held = operations.held_app(state, app_id)
            assert held.cloudcare_enabled == web_apps
            if mode in SEARCH:
                workflow = held.get_module(1).search_config
                assert workflow.auto_launch == web_apps and not workflow.inline_search and not workflow.default_search
            assert held.get_form(entry).shadow_parent_form_id == parent
            [primary] = held.get_form(parent).actions.load_update_cases
            loads = held.get_form(entry).extra_actions.load_update_cases
            if mode == "calculated":
                visit, replacement = loads
                assert (visit.case_tag, visit.case_type, visit.details_module) == ("visit", "visit", original[1][0])
                assert not visit.auto_select and replacement.auto_select.mode == "raw"
                assert (replacement.case_type, replacement.details_module) == ("household", original[0][0])
            else:
                [replacement] = loads
                assert (replacement.case_type, replacement.details_module) == ("visit", original[1][0])
            assert primary.case_tag == replacement.case_tag == "destination"
            assert (primary.case_type, primary.details_module) == ("household", original[0][0])
            assert held.get_module(1).additional_case_types == additional
            results = worker(state, app_id, stage, label, record, xmlns)
            write_evidence(f"{journey}-{stage}", {"source": saved.stored_source, "results": results})

        def check_doc(doc):
            catalog = {row["name"]: row.get("relations", []) for row in doc["caseTypes"]}
            assert catalog["household"] == [COMPANION] and catalog["visit"] == ([] if guarded else [COMPANION])
            if additional:
                menu = doc["modules"][doc["moduleOrder"][1]]
                listing = menu["caseListConfig"]
                assert listing["additionalCaseTypes"] == additional
                assert bool(listing.get("searchInputs")) == (mode in SEARCH)
                expected = "primary-only" if mode == "search-primary" else None
                assert menu.get("caseSearchConfig", {}).get("resultRecordTypes") == expected
                if mode in SEARCH:
                    assert menu.get("caseSearchConfig", {}).get("workflow") == (None if web_apps else "listFirst")
                assert catalog["clinic"] == ([COMPANION] if mode == "search-all" else []), catalog
            [shadow] = [form["shadowOf"] for form in doc["forms"].values() if form.get("shadowOf")]
            if mode == "calculated":
                _check_calculated(doc, shadow)
            else:
                [choice] = shadow["selections"]
                assert (choice["kind"], choice["caseType"]) == ("replace", "visit")
            [own] = doc["forms"][shadow["form"]]["caseOperations"]
            assert own["action"] == "own" and [w["property"] for w in own["writes"]] == ["age_at_visit"]
            [link] = own["links"]
            assert link.get("nativeIndex") == (None if guarded else "lookup")
            assert link["target"] == {"kind": "expression", "expr": {
                "kind": "term", "term": {"kind": "literal", "value": "pet-1"},
            }}

        _publish_twice(author, app_id, journey, observe, check_doc, web_apps=web_apps)


@pytest.mark.parametrize("mode", ["guarded", "unguarded", "calculated", "list-only", *SEARCH])
def test_shared_entry_companion_link(hq, core_runner, editor_driver, tmp_path, mode):
    journey = "shared-companion-" + mode

    def worker(state, app_id, stage, _label, record, xmlns):
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        suite = etree.fromstring(built.files["suite.xml"])
        datums = suite.xpath("./entry[command[@id='m1-f0']]/session/datum")
        if mode == "calculated":
            datum, destination = datums
            assert (datum.get("id"), destination.get("id")) == ("case_id_visit", "case_id_destination")
            source = operations.held_app(state, app_id).get_module(0).get_form(0).source
            [directions] = etree.fromstring(source.encode()).findall(f".//{{{XFORMS}}}bind[@nodeset='/data/directions']")
            pairs = [[destination.attrib["function"], VISIT_ID], [directions.attrib["relevant"], VILLAGE]]
            parsed = core_runner.request("xpathSame", deadline=60.0, pairs=pairs)["results"]
            assert [row["same"] for row in parsed] == [True, True], (stage, pairs, parsed)
        else:
            [datum] = datums
            assert datum.get("id") == "case_id_destination"
        assert datum.get("nodeset") == "instance('casedb')/casedb/case[@case_type='visit'][@status='open']"
        requests = suite.findall("remote-request")
        if mode in SEARCH:
            [request] = requests
            assert request.xpath("./session/query/data[@key='case_type']/@ref") == ["'visit'", "'clinic'"]
            types = "@case_type='visit'" + (" or @case_type='clinic'" if mode == "search-all" else "")
            assert request.find("session/datum").get("nodeset") == (
                f"instance('results')/results/case[{types}][not(commcare_is_related_case=true())]"
            )
        else:
            assert not requests
        with admitted(core_runner, arrange(built.files, tmp_path / stage)) as native:
            assert native["admitted"], native["problems"]
            walks = {name: _walk(state, app_id, core_runner, native["app"], xmlns, mode, hit)
                     for name, hit in (("hit", True), ("miss", False))}
            if mode == "calculated":
                walks["no-visit-link"] = _walk(state, app_id, core_runner, native["app"], xmlns, mode, True, linked=False)
            return walks

    # HQ's Case List editor keeps list-first on Android. With Web Apps on it saves Search First,
    # so Core would immediately leave the local list before a worker could choose a visit.
    _round_trip(editor_driver, mode, journey, worker, web_apps=mode not in SEARCH)


def test_shared_entry_search_rebuild(hq, editor_driver, formplayer_runner):
    """Keep the original Web Apps list-first control. Nova cannot publish it with that workflow."""
    with hq_check(_configuration("search-all")) as (state, _):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _author(author, "search-all")
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
        original = operations.held_app(state, app_id)
        assert original.cloudcare_enabled and not original.get_module(1).search_config.auto_launch
        _web_search(state, app_id, formplayer_runner, "shared-search", LABEL, search_first=False)
        capture = links._source_reader(author, app_id)
        [read] = retain.run_bundle([{"id": "web-list-first", "mode": "first-read", "input": capture()}])
        assert read["kind"] == "account", read
        write_evidence("shared-search-list-first", read["findings"])
        assert [finding["code"] for finding in read["findings"]] == [
            "case-search/workflow-legacy-classic-auto-launch-false-in-an-app-with",
        ], read["findings"]


def test_shared_entry_search_first_on_web_apps(hq, editor_driver, formplayer_runner):
    def worker(state, app_id, stage, label, _record, _xmlns):
        return _web_search(state, app_id, formplayer_runner, f"web-first-{stage}", label, search_first=True)

    _round_trip(editor_driver, "search-all", "web-shared-search", worker, web_apps=True)


def _check_web_cases(domain, changed=None):
    from corehq.form_processor.models import CommCareCase

    rows = {}
    for kind in ("household", "visit", "clinic"):
        key = f"selected-{kind}"
        case = CommCareCase.objects.get_case(key, domain)
        rows[key] = {"type": case.type, "properties": case.case_json, "links": links._server_links(case)}
        assert case.type == kind and not case.closed, rows
        if key == changed:
            assert case.case_json["age_at_visit"] == "42", rows
        else:
            assert "age_at_visit" not in case.case_json, rows
        target = "pet-1" if key == changed else "old-pet"
        assert rows[key]["links"] == [("companion", "pet", "child", target)], rows
    return rows


def _web_search(state, app_id, formplayer_runner, journey, label, *, search_first):
    from proof.formplayer import apps
    from proof.formplayer.hq import serve
    from proof.formplayer.test_advanced_index_unicode import _open_command
    from proof.formplayer.walk import questions, screen_kind

    outcomes = {}
    with serve(state, None, app_id, runner=formplayer_runner, database=_database(True)) as served:
        for selected in ("selected-clinic", "selected-visit"):
            with served.run(f"{journey}-{selected}"):
                web = apps.web(formplayer_runner, served)
                opening = web.navigate(["1"])
                if screen_kind(opening) == "commands":
                    opening = _open_command(web, opening, "Record visit age")
                if search_first:
                    query = opening
                    path = list(map(str, query["selections"]))
                else:
                    assert screen_kind(opening) == "entities", opening
                    assert [row["id"] for row in opening["entities"]] == ["selected-visit"]
                    assert len(opening["actions"]) == 1, opening
                    path = [*map(str, opening["selections"]), "action 0"]
                    query = web.navigate(path)
                assert screen_kind(query) == "query", query
                data = {query["queryKey"]: {"inputs": {"case_name": "Visit"}, "execute": True}}
                results = web.navigate(path, query_data=data)
                assert screen_kind(results) == "entities", results
                assert {row["id"] for row in results["entities"]} == {"selected-visit", "selected-clinic"}
                rebuilt = web.navigate([*map(str, results["selections"]), selected], query_data=data)
                write_evidence(f"{journey}-{selected}", {
                    "opening": opening, "query": query, "results": results, "selected": selected, "rebuilt": rebuilt,
                })
                if selected == "selected-clinic":
                    assert screen_kind(rebuilt) == "entities", rebuilt
                    assert rebuilt["selections"] == opening["selections"] and rebuilt["entities"] == [], rebuilt
                    reopened = web.navigate(list(map(str, rebuilt["selections"])))
                    if search_first:
                        # Both IDs are restored. HQ's auto-launch expression skips Search on replay,
                        # so EntityScreen.setSelectedEntity validates the ID against the local visit list.
                        notice = rebuilt["notification"]["message"]
                        assert f"Could not select case {selected} on this screen." in notice, rebuilt
                        assert screen_kind(reopened) == "query", reopened
                    else:
                        # MenuSessionFactory.rebuildSessionFromFrame only replays an ID in the local list.
                        # The unmatched step leaves a partially initialized list. A fresh visit shows its row.
                        assert [row["id"] for row in reopened["entities"]] == ["selected-visit"], reopened
                    assert not served.hq.submissions
                    outcomes[selected] = {"notification": rebuilt.get("notification"), "reopened": reopened,
                                          "cases": _check_web_cases(state.domain)}
                    continue
                opened = (_open_command(web, rebuilt, "Record visit age")
                          if screen_kind(rebuilt) == "commands" else rebuilt)
                assert screen_kind(opened) == "form", opened
                [age] = [node for node in questions(opened["tree"]) if node.get("binding") == "/data/age"]
                assert age["caption"] == label, age
                submitted = web.submit(opened["session_id"], {age["ix"]: 42})
                assert submitted["status"] == "success", submitted
                [receipt] = served.hq.submissions
                [block] = etree.fromstring(receipt.instance).iter(f"{CASE}case")
                assert block.get("case_id") == selected
                _assert_companion_write(block)
                outcomes[selected] = {"opened": opened, "submitted": submitted, "instance": receipt.instance.decode(),
                                      "cases": _check_web_cases(state.domain, selected)}
                write_evidence(f"{journey}-visit-submission", outcomes[selected])
    return outcomes
