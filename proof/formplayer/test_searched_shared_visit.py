"""Two child routes choose different people after a parent's genuine HQ Search."""

from __future__ import annotations

import copy
import json
from dataclasses import replace
from itertools import product

from lxml import etree
import pytest

from proof.checks import proof6, readerbundle
from proof.formplayer import apps
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.matrix import ops
from proof.observe import publish
from proof.observe.casedata import document_case_database

DOCUMENT = "targeted-searched-shared-visit"
SEARCH_INPUT = "cohort"
NEW_LABEL = "Household cohort"
ORIGINAL_SEARCH_LABELS = {"en": "Cohort", "fra": "Cohorte"}
EDITED_SEARCH_LABELS = {**ORIGINAL_SEARCH_LABELS, "en": NEW_LABEL}
CASE_NS = "{http://commcarehq.org/case/transaction/v2}"
DISTRICT_HEADERS = {"en": "District region", "fra": "Région du district"}
SEARCH_ROWS = [
    ("household-2", ["Pilot Aster", "West"]),
    ("household-1", ["Pilot Zinnia", "North"]),
]


def _database(document):
    base = document_case_database(document)
    by_id = {case.case_id: case for case in base.cases}
    return replace(base, cases=(
        replace(by_id["district-1"], properties=(("region", "North"),)),
        replace(by_id["district-2"], properties=(("region", "West"),)),
        replace(by_id["household-1"], name="Pilot Zinnia", properties=(("cohort", "Pilot"),)),
        replace(by_id["household-2"], name="Pilot Aster", properties=(("cohort", "Pilot"),)),
        replace(
            by_id["household-3"], name="Outside Willow", properties=(("cohort", "Outside"),),
            indices=by_id["household-1"].indices,
        ),
        replace(by_id["person-1"], name="Zinnia resident", properties=(("visit_note", "Original Zinnia"),)),
        replace(by_id["person-2"], name="Aster resident", properties=(("visit_note", "Original Aster"),)),
        replace(by_id["person-3"], name="Outside resident", properties=(("visit_note", "Original Outside"),)),
    ))


def _choose(screen, label):
    assert screen_kind(screen) == "commands", screen
    labels = [item["displayText"] for item in screen["commands"]]
    assert label in labels, (label, labels)
    return [*map(str, screen["selections"]), str(labels.index(label))]


def _worker_visits(published, runner, label, child_order, search_labels, *, question_label=None):
    from corehq.form_processor.models import CommCareCase

    records = {locale: {} for locale in DISTRICT_HEADERS}
    routes = (("Visits", "household-1", "person-1"), ("Clinic", "household-2", "person-2"))
    people = [person for _, _, person in routes] + ["person-3"]

    def notes(served):
        return {
            person: CommCareCase.objects.get_case(person, served.domain).get_case_property("visit_note")
            for person in people
        }

    with apps.served(published, runner, label=label, database=_database(published.document)) as served:
        for locale, (menu, household, person) in product(DISTRICT_HEADERS, routes):
            with served.run(f"{label}-{locale}-{menu}"):
                web = apps.web(runner, served, locale=locale)
                path = ["0"]  # The app has a single root menu, Households.
                query = web.navigate(path)
                assert screen_kind(query) == "query", query
                (prompt,) = query["displays"]
                search_label = search_labels[locale]
                assert prompt["id"] == SEARCH_INPUT and prompt["text"] == search_label, prompt
                query_data = {query["queryKey"]: {"inputs": {SEARCH_INPUT: "Pilot"}, "execute": True}}
                results = web.navigate(path, query_data=query_data)
                assert screen_kind(results) == "entities", results
                requests = [
                    request.params for request in served.hq.searches
                    if request.values(SEARCH_INPUT) == ("Pilot",)
                ]
                assert requests, served.hq.searches
                rows = [(row["id"], row["data"]) for row in results["entities"]]
                assert rows == SEARCH_ROWS, results
                headers = results["headers"]
                assert headers == ["Household", DISTRICT_HEADERS[locale]], results

                selected = web.navigate([*map(str, results["selections"]), household], query_data=query_data)
                visible_routes = [
                    command["displayText"] for command in selected["commands"] if command["displayText"] in child_order
                ]
                assert visible_routes == child_order, selected
                members = web.navigate(_choose(selected, menu), query_data=query_data)
                assert screen_kind(members) == "entities", members
                assert [row["id"] for row in members["entities"]] == [person], members
                form_or_menu = web.navigate([*map(str, members["selections"]), person], query_data=query_data)
                form = (
                    web.navigate(_choose(form_or_menu, "Record visit"), query_data=query_data)
                    if screen_kind(form_or_menu) == "commands" else form_or_menu
                )
                assert screen_kind(form) == "form" and form["title"] == "Record visit", form
                assert [value for value in form["selections"] if value in {household, person}] == [
                    household, person,
                ], form

                (question,) = [node for node in form["tree"] if node["type"] == "question"]
                if question_label is not None:
                    assert question["caption"] == question_label, question
                answer = f"Recorded in {menu} during {label} ({locale})"
                before = notes(served)
                received = len(served.hq.submissions)
                response = web.submit(form["session_id"], {question["ix"]: answer})
                assert response["status"] == "success", response
                (receipt,) = served.hq.submissions[received:]
                after = notes(served)
                assert after == {**before, person: answer}
                root = etree.fromstring(receipt.instance)
                (case,) = [block for block in root.iter(f"{CASE_NS}case")]
                assert case.get("case_id") == person and root.findtext("{*}note") == answer
                datums = {key: root.findtext(f"{{*}}{key}") for key in ("selected_household", "selected_person")}
                assert datums == {"selected_household": household, "selected_person": person}
                records[locale][menu] = {
                    "childMenuOrder": visible_routes,
                    "search": {
                        "label": search_label, "input": query_data, "requests": requests,
                        "headers": headers, "rows": rows,
                    },
                    "selections": form["selections"],
                    "datums": datums,
                    "case": case.get("case_id"),
                    "notes": {"before": before, "after": after},
                    "namespace": etree.QName(root).namespace,
                }
    return records


def _save_search_in_hq(published):
    authoring = Authoring(published.unit, {}, base=DOCUMENT, operation=published.unit.operation)
    config = operations.held_app(published.unit, published.app_id).get_module(0).search_config
    settings = config.to_json()
    (field,) = settings["properties"]
    assert field["name"] == SEARCH_INPUT, settings
    field.update(label=NEW_LABEL, hint=field.get("hint", {}).get("en", ""), appearance=field.get("appearance", ""))
    # The page displays scalar wording from the active language.
    for key in ("title_label", "description"):
        settings[key] = settings.get(key, {}).get("en", "")
    body, content_type = ops.form_body([
        ("type", json.dumps("case")), ("search_properties", json.dumps(settings)),
    ])
    with authoring.step("edit-parent-search", body):
        ops.post(
            authoring, "edit_module_detail_screens", [published.app_id, published.module_id(0)],
            body, content_type, "the parent menu's Search",
        )


def _read_back(published, evidence):
    from corehq import privileges
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits

    unit, app_id = published.unit, published.app_id
    with hq_redis.shared(None), unit.fork(), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, "combined-journey-reader@example.com")
        reads = {
            key: read(unit, app_id, credential).retained()
            for key, read in (
                ("application", operations.application_read),
                ("source", operations.source_read),
                ("currentVersion", operations.current_version_read),
            )
        }
    stored = published.document.edit_document
    expected = copy.deepcopy(stored["doc"])
    household, *_ = expected["moduleOrder"]
    expected["modules"][household]["caseListConfig"]["searchInputs"][0]["label"] = NEW_LABEL
    # The HQ edit changes the English source and leaves its French translation in place.
    translated, = (
        translation for translation in expected["localization"]["translations"]["fra"].values()
        if translation["value"] == ORIGINAL_SEARCH_LABELS["fra"]
    )
    assert translated["sourceFingerprint"] == 'source-v1:text:"Cohort"'
    translated["sourceFingerprint"] = f"source-v1:text:{json.dumps(NEW_LABEL)}"
    (answer,) = readerbundle.run_reader([{
        "id": DOCUMENT,
        "mode": "read-back",
        "input": proof6.read_back_input(published.document, reads, stored),
        "expected": expected,
        "canon": True,
    }])
    evidence("search-read-back", answer)
    assert answer["kind"] == "read" and answer["differences"] == [], json.dumps(
        answer.get("findings", answer.get("differences", answer)), indent=2
    )
    return answer


def test_a_visit_after_a_parent_search_keeps_both_listed_visit_routes(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    document = formplayer_documents[DOCUMENT]
    with apps.published(document, core_runner) as published:
        before = _worker_visits(published, formplayer_runner, "original", ["Visits", "Clinic"], ORIGINAL_SEARCH_LABELS)
        with published.unit.operation("reorder-child-menus", DOCUMENT.encode()):
            refusal, lookups = publish.update(
                published.unit, published.app_id, document.edit.exports["minimum"].update, "B-edit"
            )
            assert refusal is None and (lookups is None or lookups["errors"] == []), (refusal, lookups)
        reordered = _worker_visits(published, formplayer_runner, "reordered", ["Clinic", "Visits"], ORIGINAL_SEARCH_LABELS)
        _save_search_in_hq(published)
        after = _worker_visits(published, formplayer_runner, "edited", ["Clinic", "Visits"], EDITED_SEARCH_LABELS)
        evidence("searched-shared-visit", {"before": before, "reordered": reordered, "after": after})
        _read_back(published, evidence)
    namespaces = {
        route["namespace"]
        for stage in (before, reordered, after)
        for locale in stage.values()
        for route in locale.values()
    }
    assert len(namespaces) == 1 and all(namespaces), (before, reordered, after)


def test_an_hq_authored_search_and_shared_child_form_keep_their_routes_after_publish(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from corehq.apps.app_manager.models import (
        ConditionalCaseUpdate, DetailColumn, FormActionCondition, OpenSubCaseAction, ParentSelect, ShadowModule,
    )
    from corehq.apps.app_manager.suite_xml.sections.entries import EntriesHelper
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq.check import hq_check
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_case_management import BASE as BASIC
    from proof.matrix.bases.search import BASE as SEARCH

    config = replace(SEARCH.configuration, privileges=SEARCH.configuration.privileges | {"CLOUDCARE", "CHILD_CASES"},
                     flags=SEARCH.configuration.flags | {"APP_BUILDER_SHADOW_MODULES"})
    base = replace(BASIC, configuration=config)
    document = formplayer_documents[DOCUMENT]

    def source(*fields):
        def write(name):
            form = XFormBuilder(name)
            for key, label in fields:
                form.new_question(key, label, "string")
            return form.tostring(xml_declaration=True).decode()
        return write

    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Household visits")
        _pages.set_languages(author, app_id, ("en", "fra"))
        _pages.turn_web_apps_on(author, app_id)
        for index, (name, case_type) in enumerate((("Households", "household"), ("Visits", "person"), ("Districts", "district"))):
            _pages.new_case_module(author, app_id, name=name, case_type=case_type)
            _pages.delete_form(author, app_id, index, 1 if case_type == "district" else 0)
        for index, (name, questions) in enumerate((
            ("Review household", (("review", "Review"),)),
            ("Record visit", (("note", "Visit note"),)),
            ("Register district", (("name", "District name"), ("region", "Region"), ("household", "Household name"))),
        )):
            _pages.save_form_attributes(author, app_id, index, 0, [("name", name)], "form title")
            ops.upload_form_source(author, app_id, index, 0, source(*questions), f"route form {name}")
        _pages.save_case_actions(author, app_id, 1, 0, updates={"visit_note": "/data/note"})
        _pages.save_case_actions(author, app_id, 2, 0, name_path="/data/name", updates={"region": "/data/region"})
        _pages.save_search_fields(author, app_id, 0, [(SEARCH_INPUT, ORIGINAL_SEARCH_LABELS["en"])])

        column = DetailColumn(model="case", field="parent/region", format="plain", header=DISTRICT_HEADERS).to_json()
        columns = [_pages.column("name", "Household"), column]
        _pages.save_case_list(author, app_id, 0, columns=columns, sort_elements=[
            {"field": "name", "type": "plain", "direction": "ascending", "blanks": "last", "display": "", "sort_calculation": ""},
        ])
        _pages.save_case_detail(author, app_id, 0, columns=columns[:1])
        _pages.save_case_list(author, app_id, 1, columns=[_pages.column("name", "Name")])
        _pages.save_case_detail(author, app_id, 1, columns=[_pages.column("name", "Name")])

        def configure(app):
            household, visits, districts = app.modules
            districts.forms[0].actions.subcases = [OpenSubCaseAction(
                case_type="household", name_update=ConditionalCaseUpdate(question_path="/data/household"),
                condition=FormActionCondition(type="always"), relationship="child",
            )]
            household.search_config.properties[0].label["fra"] = ORIGINAL_SEARCH_LABELS["fra"]
            household.search_config.auto_launch = True
            clinic = app.add_module(ShadowModule.new_module("Clinic", "en"))
            clinic.source_module_id = visits.unique_id
            clinic.shadow_module_version = 2
            clinic.case_details = copy.deepcopy(visits.case_details)
            for child in (visits, clinic):
                child.root_module_id = household.unique_id
                child.parent_select = ParentSelect(active=True, module_id=household.unique_id, relationship="parent")

        _pages.change_app_model(author, app_id, "set the related case and shared menu", configure)

        # HQ’s current sidebar puts both children beside the parent when
        # saving its order. The original roadmap excludes the deprecated
        # LEGACY_CHILD_MODULES arrangement.
        with author.step("save the current HQ sidebar order"):
            body, content_type = ops.form_body([("from", "3"), ("to", "2"), ("ajax", "true")])
            ops.post(author, "rearrange", [app_id, "modules"], body, content_type, "move Clinic beside its parent")
        routed = operations.held_app(unit, app_id)
        source_form = routed.modules[1].forms[0]
        helper = EntriesHelper(routed)
        routes = [
            {datum.case_type: datum.id for datum in helper.get_datums_meta_for_form_generic(source_form, menu)
             if datum.requires_selection}
            for menu in (routed.modules[1], routed.modules[2])
        ]
        assert routes[0] == routes[1] and routes[0].keys() == {"household", "person"}, routes
        evidence("hq-authored-shared-entry-datums", routes)
        bindings = (("selected_household", routes[0]["household"]), ("selected_person", routes[0]["person"]))

        def hold_entry_values(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance' and not(@id)]/*")
            node_ns, model_ns = etree.QName(data).namespace, etree.QName(model).namespace
            model.insert(1, etree.Element(f"{{{model_ns}}}instance", id="commcaresession", src="jr://instance/session"))
            for key, datum in bindings:
                etree.SubElement(data, f"{{{node_ns}}}{key}")
                etree.SubElement(model, f"{{{model_ns}}}bind", nodeset=f"/data/{key}", type="xsd:string",
                                 calculate=f"instance('commcaresession')/session/data/{datum}")

        ops.set_form_source(author, app_id, 1, 0, hold_entry_values, what="keep the case selections in the form")
        ops.builder_save(author, app_id, 1, 0)
        app = operations.held_app(unit, app_id)
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, app.modules[0].unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        published = apps.Published(document, None, unit, app_id, None)
        before = _worker_visits(published, formplayer_runner, "hq-source", ["Visits", "Clinic"], ORIGINAL_SEARCH_LABELS)

        def reorder(doc):
            by_name = {menu["name"]: uuid for uuid, menu in doc["modules"].items()}
            root, clinic = by_name["Households"], by_name["Clinic"]
            return [{"kind": "moveModule", "uuid": clinic, "parentModuleUuid": root, "after": None}]

        later = republish_linked_form(
            author, base, app_id, 1, 0, "/data/note", "authored-searched-shared-visit", extra_mutations=reorder,
            module_order=(0, 2, 1, 3), capture_source=lambda body: evidence("searched-shared-visit-hq-source", body),
        )
        after = _worker_visits(published, formplayer_runner, "nova-publish", ["Clinic", "Visits"], ORIGINAL_SEARCH_LABELS,
                               question_label="Record the visit for the linked case")
        reviewed = later(lambda: _save_search_in_hq(published))
        root = reviewed["moduleOrder"][0]
        assert reviewed["modules"][root]["caseListConfig"]["searchInputs"][0]["label"] == NEW_LABEL
        evidence("authored-searched-shared-worker-effects", {"before": before, "after": after})


@pytest.mark.parametrize("previous_query", ["standalone-unloaded-name", "standalone", "named-inline"])
def test_a_child_search_choice_reads_only_parent_answers_loaded_by_the_entry(
    hq, core_runner, formplayer_runner, formplayer_documents, editor_driver, evidence, previous_query,
):
    from corehq.apps.app_manager.const import WORKFLOW_DEFAULT
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty

    from proof.editors import pages
    from proof.formplayer.test_parent_path_search import _districts

    document = formplayer_documents[DOCUMENT]
    parent_storage = "parent_results"
    child_storage = "visit_results"
    inline = previous_query == "named-inline"
    parent_answers = "search-input:results" if previous_query == "standalone" else f"search-input:results:{parent_storage}"
    itemset = {
        "doc_type": "Itemset",
        "instance_id": "item-list:districts",
        "nodeset": f"instance('{parent_answers}')/input/field[@name = '{SEARCH_INPUT}']",
        "label": "@name",
        "value": ".",
        "sort": ".",
    }
    # Keep the cohort choice keyed by its value. A second choice lists
    # submitted prompts by name, so an explicit blank has a selectable key.
    answer_names = {
        **itemset, "nodeset": f"instance('{parent_answers}')/input/field",
        "value": "@name", "sort": "@name",
    }
    database = _database(document)
    if inline:
        extra = {"household-1": ("visit_code", "Recorded"), "person-2": ("answer_source", "visit_code")}
        database = replace(database, cases=tuple(
            replace(case, properties=(*case.properties, extra[case.case_id])) if case.case_id in extra else case
            for case in database.cases
        ))

    def configure(config):
        return replace(
            config,
            flags=config.flags | {"CASE_SEARCH_ADVANCED"},
            privileges=config.privileges | {"LOOKUP_TABLES"},
        )

    with apps.published(document, core_runner, configure=configure) as published:
        unit, app_id = published.unit, published.app_id
        with unit.operation("configure-child-search-from-parent-answer", DOCUMENT.encode()):
            assert operations.upload_lookup_workbook(unit, _districts(), replace=False).errors == []
            app = operations.held_app(unit, app_id)
            parent, child = app.get_module(0), app.get_module(1)
            parent_config = parent.search_config
            starts = ("search-input:results:inline", "search-input:results")
            for row in parent_config.default_properties:
                for start in starts:
                    row.defaultValue = row.defaultValue.replace(f"instance('{start}')", f"instance('{parent_answers}')")
            parent_config.instance_name = parent_storage
            if inline:
                parent_config.inline_search = True
                parent_config.properties.append(CaseSearchProperty.wrap({
                    "name": "visit_code", "label": {"en": "Visit code"}, "allow_blank_value": True,
                }))
                parent.get_form(0).post_form_workflow = WORKFLOW_DEFAULT
            child_config = child.search_config
            child_config.properties = [CaseSearchProperty.wrap({
                "name": "parent_cohort",
                "label": {"en": "Cohort selected in the parent Search"},
                "exclude": True,
                "input_": "select1",
                "itemset": itemset,
            })]
            if inline:
                child_config.properties.append(CaseSearchProperty.wrap({
                    "name": "answer_source", "label": {"en": "Submitted household field"},
                    "input_": "select1", "itemset": answer_names,
                }))
            child_config.auto_launch = True
            child_config.default_search = False
            child_config.inline_search = True
            child_config.instance_name = child_storage
            invalid_return = [error["type"] for error in app.validate_app()]
            assert "workflow previous inline search" in invalid_return
            evidence("child-search-invalid-previous-screen", invalid_return)
            child.get_form(0).post_form_workflow = WORKFLOW_DEFAULT
            app.save()

        def save_parent_search():
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, parent.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            config = operations.held_app(unit, app_id).get_module(0).search_config
            assert config.inline_search and config.instance_name == parent_storage
            cohort, code = config.properties
            assert cohort.name == SEARCH_INPUT and code.name == "visit_code" and code.allow_blank_value

        if inline:
            save_parent_search()
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, child.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        kept = operations.held_app(unit, app_id).get_module(1)
        assert kept.search_config.properties[0].itemset.to_json() == itemset
        if inline:
            assert kept.search_config.properties[1].itemset.to_json() == answer_names

        def exercise(stage, child_menu):
            def visit(served, stage, *, blank):
                with served.run(stage):
                    web = apps.web(formplayer_runner, served, locale="en")
                    parent_query = web.navigate(["0"])
                    if screen_kind(parent_query) == "commands":
                        parent_query = web.navigate(_choose(parent_query, "Review household"))
                    assert screen_kind(parent_query) == "query", parent_query
                    if inline:
                        assert [field["id"] for field in parent_query["displays"]] == [SEARCH_INPUT, "visit_code"], parent_query
                    inputs = {SEARCH_INPUT: "Pilot"}
                    if blank:
                        inputs["visit_code"] = ""
                    parent_data = {parent_query["queryKey"]: {"inputs": inputs, "execute": True}}
                    before = len(served.hq.searches)
                    results = web.navigate(parent_query["selections"], query_data=parent_data)
                    assert screen_kind(results) == "entities", results
                    if inline:
                        [request] = [entry for entry in served.hq.searches[before:]
                                     if entry.values("case_type") == ("household",)]
                        evidence(f"{stage}-parent-search", {"inputs": inputs, "sent": request.params, "results": results})
                        assert request.values(SEARCH_INPUT) == ("Pilot",), request.params
                        assert request.values("visit_code") == (("",) if blank else ()), request.params
                        assert [row["id"] for row in results["entities"]] == (
                            ["household-2"] if blank else ["household-2", "household-1"]
                        ), results
                    selected = web.navigate([*results["selections"], "household-2"], query_data=parent_data)
                    search = web.navigate(_choose(selected, child_menu), query_data=parent_data)
                    if screen_kind(search) == "commands":
                        search = web.navigate(_choose(search, "Record visit"), query_data=parent_data)
                    evidence(stage, {"parent": parent_query, "results": results, "search": search})
                    if not inline:
                        assert screen_kind(search) == "notification", search
                        assert search.get("exception") == (
                            f"Instance referenced by instance({parent_answers})/input/field[@name = '{SEARCH_INPUT}'] "
                            "has not been loaded"
                        ), search
                        return
                    assert screen_kind(search) == "query", search
                    [prompt] = [entry for entry in search["displays"] if entry["id"] == "parent_cohort"]
                    assert prompt["itemsetChoices"] == [SEARCH_INPUT], prompt
                    assert prompt["itemsetChoicesKey"] == ["Pilot"], prompt
                    [names] = [entry for entry in search["displays"] if entry["id"] == "answer_source"]
                    expected = [SEARCH_INPUT, "visit_code"] if blank else [SEARCH_INPUT]
                    assert names["itemsetChoices"] == names["itemsetChoicesKey"] == expected, names
                    child_inputs = {"parent_cohort": "Pilot"}
                    if blank:
                        child_inputs["answer_source"] = "visit_code"
                    worker_data = {**parent_data, search["queryKey"]: {"inputs": child_inputs, "execute": True}}
                    before = len(served.hq.searches)
                    children = web.navigate(search["selections"], query_data=worker_data)
                    [sent] = [entry for entry in served.hq.searches[before:]
                              if entry.values("case_type") == ("person",)]
                    evidence(f"{stage}-results", {"sent": sent.params, "inputs": child_inputs, "children": children})
                    assert sent.values("answer_source") == (("visit_code",) if blank else ()), sent.params
                    assert not sent.values("parent_cohort"), sent.params
                    assert screen_kind(children) == "entities", children
                    assert [row["id"] for row in children["entities"]] == ["person-2"], children
                    form = web.navigate([*children["selections"], "person-2"], query_data=worker_data)
                    if screen_kind(form) == "commands":
                        form = web.navigate(_choose(form, "Record visit"), query_data=worker_data)
                    assert screen_kind(form) == "form", form
                    (question,) = [node for node in form["tree"] if node["type"] == "question"]
                    answer = f"Visit recorded after {stage}"
                    received = len(served.hq.submissions)
                    response = web.submit(form["session_id"], {question["ix"]: answer})
                    assert response["status"] == "success", response
                    from corehq.form_processor.models import CommCareCase
                    actual = {
                        person: CommCareCase.objects.get_case(person, served.domain).get_case_property("visit_note")
                        for person in ("person-1", "person-2", "person-3")
                    }
                    assert actual == {
                        "person-1": "Original Zinnia", "person-2": answer, "person-3": "Original Outside",
                    }, actual
                    (receipt,) = served.hq.submissions[received:]
                    form = etree.fromstring(receipt.instance)
                    (action,) = form.iter(f"{CASE_NS}case")
                    assert action.get("case_id") == "person-2", receipt.instance
                    evidence(f"{stage}-saved", actual)
                    return etree.QName(form).namespace

            with apps.served(published, formplayer_runner, database=database, label=stage) as served:
                namespace = visit(served, stage, blank=False)
                if inline:
                    assert visit(served, f"{stage}-blank", blank=True) == namespace
                return namespace

        original = exercise("child-search-parent-choice", "Visits")
        if inline:
            from proof.formplayer.test_restored_case_name_search import _republish_search

            renamed = "Household visits by cohort"
            _republish_search(unit, editor_driver, app_id, child, 1, renamed,
                              evidence=evidence, review_prompt="parent_cohort")
            save_parent_search()
            assert exercise("child-search-after-nova-and-hq-save", renamed) == original
