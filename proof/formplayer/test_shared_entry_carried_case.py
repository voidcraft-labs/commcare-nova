"""An automatic form link matches the Basic and Advanced loads by their declared type.

HQ's workflow.py::_find_best_match hands on the Basic list's choice, including a clinic.
MenuSessionFactory.rebuildSessionFromFrame checks that ID against the destination list.
Two visits make it possible to tell a carried choice from a new one.
"""

from dataclasses import replace

from lxml import etree

from proof.editors import pages, test_shared_entry_case_link as shared, vellum
from proof.formplayer import apps
from proof.formplayer.hq import serve
from proof.formplayer.test_advanced_index_unicode import _open_command
from proof.formplayer.test_form_link_unhanded_create import SESSION, _frame
from proof.formplayer.walk import questions, screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.case_lists import one_question_source

VISIT = "selected-visit"
OTHER = "other-visit"
CLINIC = "selected-clinic"
TYPES = {VISIT: "visit", OTHER: "visit", CLINIC: "clinic", "selected-household": "household"}
START = "Begin visit"
FINISH = "Record visit age"
LIST_CONFIG = shared._configuration("list-only")
CONFIG = replace(LIST_CONFIG, privileges=LIST_CONFIG.privileges | {"FORM_LINK_WORKFLOW"})


def _database():
    database = shared._database(True)
    [visit] = [case for case in database.cases if case.case_id == VISIT]
    return replace(database, cases=(*database.cases, replace(visit, case_id=OTHER, name="Another visit")))


def _author(author):
    app_id = shared._author(author, "unguarded")
    _pages.new_case_module(author, app_id, name="Visits and clinics", case_type="visit")
    _pages.delete_form(author, app_id, 2, 0)
    ops.upload_form_source(author, app_id, 2, 0, one_question_source("note", "Opening note"), "opening note")
    _pages.save_case_actions(author, app_id, 2, 0, updates={"opening_note": "/data/note"})
    _pages.save_module_attributes(author, app_id, 2, [("additional_case_types", "clinic")], "include clinics")
    target = operations.held_app(author.state, app_id).get_module(1)
    _pages.save_form_attributes(author, app_id, 2, 0, [
        ("name", START), ("post_form_workflow", "form"), ("form_links_xpath_expressions", "true()"),
        ("form_links_form_ids", f"{target.unique_id}.{target.get_form(0).unique_id}"),
        ("datums_json", "[]"), ("post_form_workflow_fallback", "default"),
    ], "open the shared visit form with the selected case")
    return app_id


def _check_doc(doc):
    # One app runs on both platforms. A clinic can receive the index through Android's link.
    household, visits, mixed = doc["moduleOrder"]
    [parent], [entry], [start] = (doc["formOrder"][menu] for menu in (household, visits, mixed))
    assert doc["modules"][mixed]["caseListConfig"]["additionalCaseTypes"] == ["clinic"]
    assert not doc["modules"][visits].get("caseListConfig", {}).get("additionalCaseTypes")
    [destination] = doc["forms"][start]["formLinks"]
    assert destination["target"] == {"type": "form", "moduleUuid": visits, "formUuid": entry}
    assert "datums" not in destination, destination
    shadow = doc["forms"][entry]["shadowOf"]
    [choice] = shadow["selections"]
    assert shadow["form"] == parent and (choice["kind"], choice["caseType"]) == ("replace", "visit")
    [operation] = doc["forms"][parent]["caseOperations"]
    assert operation["action"] == "own" and [w["property"] for w in operation["writes"]] == ["age_at_visit"]
    [link] = operation["links"]
    assert link["nativeIndex"] == "lookup" and link["target"] == {"kind": "expression", "expr": {
        "kind": "term", "term": {"kind": "literal", "value": "pet-1"},
    }}
    catalog = {row["name"]: row.get("relations", []) for row in doc["caseTypes"]}
    for kind in ("household", "visit", "clinic"):
        assert catalog[kind] == [shared.COMPANION], catalog


def _journey(editor_driver, platform, walk):
    """Save both forms and the automatic link in HQ before each release, including the label edit."""
    with hq_check(CONFIG) as (state, _):
        author = Authoring(state, {}, shared.links.BASE.id, editor_driver, state.operation)
        app_id = _author(author)
        original = shared._identities(state, app_id)
        (_, parent, xmlns), (visits, entry, namespace), (_, start, _) = original
        assert namespace == xmlns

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
            assert shared._identities(state, app_id) == original
            held = operations.held_app(state, app_id)
            assert held.cloudcare_enabled and held.get_form(entry).shadow_parent_form_id == parent
            assert held.get_module(2).additional_case_types == ["clinic"]
            source = held.get_form(start)
            [link] = source.form_links
            assert source.post_form_workflow == "form" and not link.datums
            assert (link.form_module_id, link.form_id) == (visits, entry)
            assert _frame(state, app_id, "m2-f0") == [("case_id_destination", SESSION + "case_id")]
            walk(state, app_id, stage, label)

        shared._publish_twice(author, app_id, f"carried-{platform}", observe, _check_doc)


def _choose(web, screen, offered, selected, title):
    if screen_kind(screen) == "commands":
        screen = _open_command(web, screen, title)
    assert screen_kind(screen) == "entities", screen
    assert {row["id"] for row in screen["entities"]} == offered, screen
    form = web.navigate([*map(str, screen["selections"]), selected])
    return _open_command(web, form, title) if screen_kind(form) == "commands" else form


def _submit(web, form, binding, value, caption):
    assert screen_kind(form) == "form", form
    [question] = [node for node in questions(form["tree"]) if node.get("binding") == binding]
    assert question["caption"] == caption, question
    reply = web.submit(form["session_id"], {question["ix"]: value})
    assert reply["status"] == "success", reply
    return reply


def _block(xml):
    [block] = etree.fromstring(xml).iter(f"{shared.CASE}case")
    assert block.find(f"{shared.CASE}update/{shared.CASE}case_type") is None
    return block


def _assert_finish(block):
    assert block.findtext(f"{shared.CASE}update/{shared.CASE}age_at_visit") == "42"
    assert shared.links._xml_links(block.find(f"{shared.CASE}index")) == [("companion", "pet", "child", "pet-1")]


def test_formplayer_rechecks_the_automatic_link_against_the_visit_list(hq, editor_driver, formplayer_runner, evidence):
    from corehq.form_processor.models import CommCareCase

    def walk(state, app_id, stage, label):
        with serve(state, None, app_id, runner=formplayer_runner, database=_database(), label=stage) as served:
            for started, finished in ((None, VISIT), (VISIT, VISIT), (CLINIC, OTHER)):
                name = f"carried-{stage}-{started or 'direct'}"
                with served.run(name):
                    web = apps.web(formplayer_runner, served)
                    if started:
                        source = _choose(web, web.navigate(["2"]), {VISIT, OTHER, CLINIC}, started, START)
                        before = len(served.hq.submissions)
                        initial = _submit(web, source, "/data/note", "Ready", "Opening note")
                        evidence(name + "-landing", initial)
                        [receipt] = served.hq.submissions[before:]
                        assert _block(receipt.instance).get("case_id") == started
                        form = initial["nextScreen"]
                        if started == CLINIC:
                            assert screen_kind(form) == "entities", form
                            # The response identifies the list. Its next navigation loads the rows.
                            listing = web.navigate(list(map(str, form["selections"])))
                            form = _choose(web, listing, {VISIT, OTHER}, OTHER, FINISH)
                    else:
                        form = _choose(web, web.navigate(["1"]), {VISIT, OTHER}, VISIT, FINISH)
                    before = len(served.hq.submissions)
                    result = _submit(web, form, "/data/age", 42, label)
                    [final] = served.hq.submissions[before:]
                    block = _block(final.instance)
                    assert block.get("case_id") == finished
                    _assert_finish(block)
                    rows = {}
                    for key, kind in TYPES.items():
                        case = CommCareCase.objects.get_case(key, state.domain)
                        indices = shared.links._server_links(case)
                        rows[key] = (case.type, case.case_json, indices)
                        assert case.type == kind, rows
                        assert case.case_json.get("opening_note") == ("Ready" if key == started else None), rows
                        assert case.case_json.get("age_at_visit") == ("42" if key == finished else None), rows
                        target = "pet-1" if key == finished else "old-pet"
                        assert indices == [("companion", "pet", "child", target)], rows
                    evidence(name, {"response": result, "instance": final.instance.decode(), "cases": rows})

    _journey(editor_driver, "formplayer", walk)
