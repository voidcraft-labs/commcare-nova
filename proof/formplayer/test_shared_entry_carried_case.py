"""A Basic form links automatically to a shared Advanced form.

HQ's workflow.py::_find_best_match matches the two declared visit types, even
when the worker chose a clinic. MenuSessionFactory.rebuildSessionFromFrame
checks that ID against the destination list. Two visits distinguish a carried
choice from a new one. Android runs the same app in its own reader.

The property write keeps the selected type. A second app saves an external
ID through Save to Case. Its text guard writes the parent form's household
type onto the very same record, including a visit or a carried clinic.
The third app replaces the selected case's companion without changing its type.
"""

import json
from dataclasses import replace

import pytest
from lxml import etree

from proof.editors import pages, test_retained_case_links as links, test_shared_entry_case_link as linked, vellum
from proof.editors.test_advanced_index_identifier import _worker_case, _worker_database
from proof.formplayer import apps
from proof.formplayer.hq import live_indices, serve
from proof.formplayer.test_advanced_index_unicode import _open_command
from proof.formplayer.test_form_link_unhanded_create import CASE_NS, SESSION, _frame
from proof.formplayer.walk import questions, screen_kind
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source, new_advanced_module
from proof.matrix.variants.questions import TRIM, _block, _with_blocks

VARIANTS = pytest.mark.parametrize("variant", ["properties", "text-guard", "companion"])
VISIT = "selected-visit"
OTHER = "other-visit"
CLINIC = "selected-clinic"
TYPES = {VISIT: "visit", OTHER: "visit", CLINIC: "clinic", "selected-household": "household"}
VISITS = {VISIT, OTHER}
MIXED = VISITS | {CLINIC}
START = "Begin visit"
FINISH = "Record visit age"
LABEL = "Age at visit"
EDITED = "How old were they at this visit?"
EXTERNAL_ID = "visit-42"


def _database(variant="properties"):
    if variant == "companion":
        database = linked._database(True)
        [visit] = [case for case in database.cases if case.case_id == VISIT]
        other = replace(visit, case_id=OTHER, name="Another visit")
        return replace(database, cases=(*database.cases, other))
    return _worker_database(*(_worker_case(key, kind, key) for key, kind in TYPES.items()))


def _guarded_write(_root, form):
    case = "current()/../../../save/case"
    blocks = [
        _block(
            "save", "household", "<update><age_at_visit/><external_id/></update>", SESSION + "case_id_destination",
            [("update/age_at_visit", 'calculate="/data/age" relevant="count(/data/age) > 0"'),
             ("update/external_id", f'calculate="replace(concat(&apos;visit-&apos;, /data/age), {TRIM})"')],
        ),
        _block(
            "nova_guard_save_text", "household", "<update><case_type/></update>",
            f"if(string-length({case}/update/external_id) &lt;= 255, {case}/@case_id, '')",
            [("update/case_type", 'calculate="&apos;household&apos;"')],
        ),
    ]
    return _with_blocks(form.source, blocks, data_before="<age />", binds_before="<itext>", group_after="<h:body>")


def _property_form(author, guarded):
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, LoadUpdateAction

    app_id = _pages.new_app(author)
    _pages.turn_web_apps_on(author, app_id)
    new_advanced_module(author, app_id, "Households")
    new_advanced_module(author, app_id, "Visits")
    parent = ops.upload_form_source(author, app_id, 0, 0, _source(("age", LABEL, "int")), "age")
    if guarded:
        ops.builder_save(author, app_id, 0, 0)
        ops.set_form_source(author, app_id, 0, 0, _guarded_write, what="save age and guarded external ID")
    _pages.new_form(author, app_id, 1, form_type="shadow")
    _pages.delete_form(author, app_id, 1, 0)
    _pages.save_form_attributes(author, app_id, 1, 0, [
        ("name", FINISH), ("shadow_parent", parent),
    ], "share the household form")

    def configure(app):
        # ShadowForm._merge_actions keeps the parent's writes on a repeated tag.
        # A Save to Case uses that same session ID directly from the shared form.
        households, visits = app.get_modules()
        households.case_type = "household"
        visits.case_type = "visit"
        households.get_form(0).actions.load_update_cases = [LoadUpdateAction(
            case_tag="destination", case_type="household", details_module=households.unique_id,
            case_properties={} if guarded else {"age_at_visit": ConditionalCaseUpdate(question_path="/data/age")},
        )]
        visits.get_form(0).extra_actions.load_update_cases = [LoadUpdateAction(
            case_tag="destination", case_type="visit", details_module=visits.unique_id,
        )]

    _pages.change_app_model(author, app_id, "shared visit selection", configure)
    return app_id


def _author(author, *, guarded, companion=False):
    app_id = linked._author(author, "unguarded") if companion else _property_form(author, guarded)
    _pages.new_case_module(author, app_id, name="Visits and clinics", case_type="visit")
    _pages.delete_form(author, app_id, 2, 0)
    ops.upload_form_source(author, app_id, 2, 0, _source(("note", "Opening note", "string")), "opening note")
    _pages.save_case_actions(author, app_id, 2, 0, updates={"opening_note": "/data/note"})
    _pages.save_module_attributes(author, app_id, 2, [("additional_case_types", "clinic")], "include clinics")
    target = operations.held_app(author.state, app_id).get_module(1)
    # Only the guarded variant stops after Begin for the marked visit.
    condition = f"{SESSION}case_id != '{OTHER}'" if guarded else "true()"
    _pages.save_form_attributes(author, app_id, 2, 0, [
        ("name", START), ("post_form_workflow", "form"), ("form_links_xpath_expressions", condition),
        ("form_links_form_ids", f"{target.unique_id}.{target.get_form(0).unique_id}"),
        ("datums_json", "[]"), ("post_form_workflow_fallback", "default"),
    ], "open the shared visit form with the selected case")
    return app_id


BASE = registry.Base(
    id="shared-entry-carried-case", build=_author, exhibits=(), declaration=registry.Declaration(None),
    configuration=Configuration(
        flags={"CASE_SEARCH_ADVANCED"}, privileges={"CLOUDCARE", "FORM_LINK_WORKFLOW", "VELLUM_SAVE_TO_CASE"},
    ),
)


def _check_doc(doc, variant):
    guarded = variant == "text-guard"
    household, visits, mixed = doc["moduleOrder"]
    [parent], [entry], [start] = (doc["formOrder"][menu] for menu in (household, visits, mixed))
    assert not doc["appSettings"].get("runsOnlyOn")
    assert doc["modules"][mixed]["caseListConfig"]["additionalCaseTypes"] == ["clinic"]
    assert not doc["modules"][visits].get("caseListConfig", {}).get("additionalCaseTypes")
    [destination] = doc["forms"][start]["formLinks"]
    assert destination["target"] == {"type": "form", "moduleUuid": visits, "formUuid": entry}
    assert "datums" not in destination, destination
    if guarded:
        condition = destination["condition"]
        assert condition["kind"] == "neq" and condition["right"]["term"]["value"] == OTHER, condition
        assert condition["left"]["term"] == {
            "kind": "form-case", "caseType": "visit", "property": "case_id",
        }, condition
    shadow = doc["forms"][entry]["shadowOf"]
    [choice] = shadow["selections"]
    assert shadow["form"] == parent and (choice["kind"], choice["caseType"]) == ("replace", "visit")
    expected = ["age_at_visit", "external_id"] if guarded else ["age_at_visit"]
    for form, properties in ((parent, expected), (start, ["opening_note"])):
        [operation] = doc["forms"][form]["caseOperations"]
        assert operation["action"] == "own" and [w["property"] for w in operation["writes"]] == properties
        if form == parent and variant != "properties":
            assert operation["placement"]["kind"] == "save-to-case", operation
        if form == parent and guarded:
            assert "nativeScalar" not in operation["writes"][1], operation
        if form == parent and variant == "companion":
            [link] = operation["links"]
            assert link["nativeIndex"] == "lookup" and link["target"] == {"kind": "expression", "expr": {
                "kind": "term", "term": {"kind": "literal", "value": "pet-1"},
            }}
            catalog = {row["name"]: row.get("relations", []) for row in doc["caseTypes"]}
            for kind in set(TYPES.values()):
                assert catalog[kind] == [linked.COMPANION], catalog
        else:
            assert not operation.get("links"), operation


def _identities(state, app_id):
    return [(menu.unique_id, form.unique_id, form.xmlns)
            for menu in operations.held_app(state, app_id).get_modules() for form in menu.get_forms()]


def _wire_identity(doc, original):
    # A shared entry has its own form ID. Only the parent owns the submission namespace.
    wire = []
    for menu, (menu_id, form_id, namespace) in zip(doc["moduleOrder"], original, strict=True):
        [form] = doc["formOrder"][menu]
        wire.append({"entityKind": "module", "novaEntityUuid": menu, "uniqueId": menu_id, "xmlns": None})
        wire.append({"entityKind": "form", "novaEntityUuid": form, "uniqueId": form_id,
                     "xmlns": None if doc["forms"][form].get("shadowOf") else namespace})
    return wire


def _check_changes(source, reading, source_menu, *, new_case_name=None):
    changes = set(reading["firstPublish"])
    assert "forms-and-settings-rewritten" in changes
    assert changes == {row["id"] for row in reading["firstPublishPlaces"]}
    if new_case_name is not None:
        places = {row["id"]: row["places"] for row in reading["firstPublishPlaces"]}
        path = f"/form/{source_menu}.0/xform/data"
        trimmed = f"{path}/nova_trimmed_{new_case_name}"
        assert places["hidden-values-added"] == [trimmed], places
        assert {trimmed, f"{path}/{new_case_name}"} <= set(places["case-names-checked"]), places
        changes -= {"hidden-values-added", "case-names-checked"}
    assert changes <= {"forms-and-settings-rewritten", "incomplete-forms-tile-hidden", "case-settings-respelled",
                       "list-settings-respelled", "form-titles-written", "media-maps-respelled"}, changes
    # Saving the Basic form's settings changes the spelling of its two empty icon maps.
    [media] = [row for row in reading["firstPublishPlaces"] if row["id"] == "media-maps-respelled"]
    assert sorted(media["places"]) == [f"/form/{source_menu}.0/media_{kind}" for kind in ("audio", "image")], media
    for app in (json.loads(source["source"]["body"]), reading["application"]):
        form = app["modules"][source_menu]["forms"][0]
        for key in ("media_image", "media_audio"):
            assert not any((form.get(key) or {}).values()), (key, form.get(key))


def _publish_twice(author, app_id, original, observe, evidence, *, check_doc, question, label, edited, link=None,
                   new_case_name=None):
    """A Basic follow-up in the last menu leads to another form. Edit the destination after HQ saves both."""
    from corehq import privileges

    state = author.state
    with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        with author.step("shared-entry-reader"):
            credential = operations.seed_api_user(state, "shared-entry@example.invalid", edit_locations=True)

    def capture():
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            responses = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        return retain.reading_input(responses, data, media, BASE, claims="full" if link else "counts")

    def publish(stage, source, label, edit=None):
        target = {"appId": app_id, "domain": state.domain}
        if edit:
            target["mutations"] = [edit]
        [reading] = retain.run_bundle([{
            "id": f"carried-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
        doc = {k: v for k, v in reading["held"][0]["found"].items() if k not in {"fieldParent", "refIndex"}}
        check_doc(doc)
        if link:
            links._assert_link_claims(source, reading, *link)
        _check_changes(source, reading, len(original) - 1, new_case_name=None if edit else new_case_name)
        application = reading["application"]
        with author.step(f"publish-carried-{stage}"):
            reply = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert reply.status == 200 and reply.response["success"] and reply.response["app_id"] == app_id, reply
        observe(stage, label)
        if edit:
            doc["fields"][edit["uuid"]].update(edit["patch"])
        fresh = capture()
        wire = _wire_identity(doc, original)
        [read] = retain.run_bundle([{
            "id": f"carried-{stage}-read-back", "mode": "read-back", "canon": True, "expected": doc,
            "input": {**fresh, "identity": "match", "appId": doc["appId"],
                      "document": {"doc": doc, "identity": wire}},
        }])
        evidence(f"{stage}-reading", {"changes": reading["firstPublishPlaces"], "doc": doc, "identity": wire,
                                      "readBack": read})
        assert read["kind"] == "read" and read["differences"] == [], read
        if link:
            links._assert_link_claims(fresh, read, *link)
        return doc, fresh

    adopted, refreshed = publish("adopted", capture(), label)
    [key] = [uuid for uuid, field in adopted["fields"].items() if field["id"] == question]
    publish("edited", refreshed, edited, {
        "kind": "updateField", "uuid": key, "targetKind": adopted["fields"][key]["kind"],
        "patch": {"label": {"parts": [{"kind": "text", "text": edited}]}},
    })


def _journey(editor_driver, evidence, walk, variant):
    """Save the two forms and their navigation in HQ before each release, including after Nova's label edit."""
    guarded = variant == "text-guard"
    with hq_check(BASE.configuration) as (state, _):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author, guarded=guarded, companion=variant == "companion")
        original = _identities(state, app_id)
        (households, parent, age_xmlns), (visits, entry, shared), (_, start, note_xmlns) = original
        assert age_xmlns == shared and age_xmlns != note_xmlns and entry != parent

        def observe(stage, label):
            for page, form in (
                (pages.FORM_SETTINGS, start), (pages.CASE_MANAGEMENT, start),
                (pages.ADVANCED_CASE_MANAGEMENT, parent), (pages.ADVANCED_CASE_MANAGEMENT, entry),
            ):
                tab = pages.fresh_section_save(editor_driver, state, page, app_id, form)
                assert tab.save and tab.save.status == 200 and not tab.refused, (stage, page.name, tab)
            for form in (start, parent):
                saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form)
                assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
                if form == parent:
                    xml = etree.fromstring(saved.stored_source.encode())
                    assert label in xml.xpath("//*[local-name()='value']/text()")
                    blocks = xml.xpath("//*[@*[local-name()='role' and .='SaveToCase']]")
                    assert [etree.QName(row).localname for row in blocks] == {
                        "properties": [], "text-guard": ["save", "nova_guard_save_text"], "companion": ["save"],
                    }[variant]
            assert _identities(state, app_id) == original
            held = operations.held_app(state, app_id)
            assert held.cloudcare_enabled and held.get_form(entry).shadow_parent_form_id == parent
            for form, kind, menu in ((parent, "household", households), (entry, "visit", visits)):
                [load] = held.get_form(form).actions.load_update_cases
                assert (load.case_tag, load.case_type, load.details_module) == ("destination", kind, menu)
                if variant != "properties":
                    assert not load.case_properties
                else:
                    assert load.case_properties["age_at_visit"].question_path == "/data/age"
            assert held.get_module(2).additional_case_types == ["clinic"]
            source = held.get_form(start)
            [link] = source.form_links
            assert source.post_form_workflow == "form" and not link.datums
            assert (link.form_module_id, link.form_id) == (visits, entry)
            assert _frame(state, app_id, "m2-f0") == [("case_id_destination", SESSION + "case_id")]
            walk(state, app_id, stage, label, note_xmlns, age_xmlns)

        observe("original", LABEL)
        _publish_twice(
            author, app_id, original, observe, evidence, check_doc=lambda doc: _check_doc(doc, variant),
            question="age", label=LABEL, edited=EDITED,
            link=("nova_operations/save", "companion") if variant == "companion" else None,
        )


def _submission(xml, namespace, prop, value, *, variant="properties"):
    root = etree.fromstring(xml)
    assert etree.QName(root).namespace == namespace, xml
    blocks = list(root.iter(f"{CASE_NS}case"))
    [key] = {block.get("case_id") for block in blocks}
    assert key, xml
    expected = [[(prop, value)]]
    if variant == "text-guard":
        expected[0].append(("external_id", EXTERNAL_ID))
        expected.append([("case_type", "household")])
    for block, writes in zip(blocks, expected, strict=True):
        if variant == "companion":
            linked._assert_companion_write(block, writes=writes)
            continue
        [update] = block
        assert update.tag == f"{CASE_NS}update", xml
        assert [(node.tag, node.text) for node in update] == [
            (f"{CASE_NS}{name}", text) for name, text in writes
        ], xml
    return key, root.findtext("{*}meta/{*}instanceID")


def _check_case(key, case, *, started, finished, variant):
    changed = variant == "text-guard" and key == finished
    assert case["type"] == ("household" if changed else TYPES[key]) and not case["closed"], (key, case)
    assert (case["external_id"] or "") == (EXTERNAL_ID if changed else ""), (key, case)
    assert case["properties"].get("opening_note") == ("Ready" if key == started else None), (key, case)
    assert case["properties"].get("age_at_visit") == ("42" if key == finished else None), (key, case)
    if variant == "companion":
        target = "pet-1" if key == finished else "old-pet"
        assert case["indices"] == {"companion": {"type": "pet", "relationship": "child", "target": target}}, (key, case)


def _hq_cases(domain, started, finished, variant):
    from corehq.form_processor.models import CommCareCase

    rows = {}
    for key in TYPES:
        case = CommCareCase.objects.get_case(key, domain)
        rows[key] = {"type": case.type, "closed": case.closed, "external_id": case.external_id,
                     "properties": case.case_json}
        if variant == "companion":
            rows[key]["indices"] = live_indices(case)
        _check_case(key, rows[key], started=started, finished=finished, variant=variant)
    return rows


def _choose(web, screen, offered, selected, title):
    if screen_kind(screen) == "commands":
        screen = _open_command(web, screen, title)
    assert screen_kind(screen) == "entities", screen
    assert {row["id"] for row in screen["entities"]} == offered, screen
    form = web.navigate([*map(str, screen["selections"]), selected])
    return _open_command(web, form, title) if screen_kind(form) == "commands" else form


def _submit(served, web, form, binding, value, caption, *, namespace, prop, expected, variant="properties"):
    from corehq.form_processor.models import CaseTransaction, XFormInstance

    assert screen_kind(form) == "form", form
    [question] = [node for node in questions(form["tree"]) if node.get("binding") == binding]
    assert question["caption"] == caption, question
    before = len(served.hq.submissions)
    reply = web.submit(form["session_id"], {question["ix"]: value})
    assert reply["status"] == "success", reply
    [receipt] = served.hq.submissions[before:]
    key, instance_id = _submission(receipt.instance, namespace, prop, str(value), variant=variant)
    assert key == expected and instance_id, receipt.instance
    stored = XFormInstance.objects.get_form(instance_id, served.domain)
    assert stored.is_normal and stored.xmlns == namespace
    history = [row.form_id for row in CaseTransaction.objects.get_transactions(key)]
    assert history.count(instance_id) == 1, history
    return reply, receipt.instance.decode()


@VARIANTS
def test_formplayer_rechecks_the_automatic_link_against_the_visit_list(
    hq, editor_driver, formplayer_runner, evidence, variant,
):
    def walk(state, app_id, stage, label, note_xmlns, age_xmlns):
        with serve(state, None, app_id, runner=formplayer_runner, database=_database(variant), label=stage) as served:
            for started, finished in ((None, VISIT), (VISIT, VISIT), (CLINIC, OTHER)):
                name = f"carried-{stage}-{started or 'direct'}"
                with served.run(name):
                    web = apps.web(formplayer_runner, served)
                    if started:
                        source = _choose(web, web.navigate(["2"]), MIXED, started, START)
                        reply, xml = _submit(
                            served, web, source, "/data/note", "Ready", "Opening note",
                            namespace=note_xmlns, prop="opening_note", expected=started,
                        )
                        initial = _hq_cases(state.domain, started, None, variant)
                        evidence(name + "-landing", {"response": reply, "instance": xml, "cases": initial})
                        form = reply["nextScreen"]
                        if started == CLINIC:
                            assert screen_kind(form) == "entities", form
                            # The response identifies the list. Its next navigation loads the rows.
                            listing = web.navigate(list(map(str, form["selections"])))
                            form = _choose(web, listing, VISITS, OTHER, FINISH)
                    else:
                        form = _choose(web, web.navigate(["1"]), VISITS, VISIT, FINISH)
                    result, xml = _submit(
                        served, web, form, "/data/age", 42, label,
                        namespace=age_xmlns, prop="age_at_visit", expected=finished, variant=variant,
                    )
                    rows = _hq_cases(state.domain, started, finished, variant)
                    evidence(name, {"response": result, "instance": xml, "cases": rows})

    _journey(editor_driver, evidence, walk, variant)
