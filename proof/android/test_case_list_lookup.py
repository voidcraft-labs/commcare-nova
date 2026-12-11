"""The installed case-list lookup receives a companion's Android activity result."""

from __future__ import annotations

from dataclasses import replace
from io import BytesIO
from uuid import uuid4
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.android import observe
from proof.editors.conftest import write_evidence
from proof.editors.test_case_list_lookup_page import ACTION, LOOKUP, _lookup_case_list
from proof.formplayer import hq as formplayer
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.observe import casedata
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

CONFIGURATION = Configuration(privileges={"CLOUDCARE"}, flags={"CASE_LIST_LOOKUP"})


def _case(key, name):
    return casedata.CaseRecord(
        case_id=key,
        case_type="visit",
        name=name,
        owner_id=casedata.USER_ID,
        opened_on="2025-12-01T08:00:00.000000Z",
        modified_on="2025-12-01T08:00:00.000000Z",
        external_id=None,
        properties=(),
        indices=(),
    )


def _view_texts(value):
    if isinstance(value, list):
        return [text for child in value for text in _view_texts(child)]
    if not isinstance(value, dict) or value.get("visibility") in ("gone", "invisible"):
        return []
    return ([value["text"]] if value.get("text") else []) + _view_texts(value.get("children", []))


@pytest.mark.parametrize("companion", [True, False], ids=["shared-entry", "opening-value-only"])
def test_computed_datum_precedes_companion_count_of_the_same_name(hq, editor_driver, companion):
    """A computed value keeps its predicates and can coexist with companion counts."""
    import json

    from proof.android.test_form_reads import _app, _child, _completed_walk
    from proof.editors import pages
    from proof.editors.test_advanced_label_write import _label_app_reader
    from proof.editors.test_case_list_lookup_page import LOOKUP
    from proof.editors.test_hq_own_registration_alert import _hq
    from proof.hq import operations
    from proof.hq.conftest import nova_shaped_upload
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import lookups

    base = registry.base("hq-advanced")

    household = replace(_case("collision-household", "Cedar"), case_type="household")
    member = replace(_case("collision-member", "Juniper"), case_type="member",
                     indices=(("parent", "household", household.case_id, "child"),))
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (household, member))
    configuration = replace(
        base.configuration, flags=base.configuration.flags | CONFIGURATION.flags,
        privileges=base.configuration.privileges | CONFIGURATION.privileges,
    )
    path = "instance('commcaresession')/session/data/fingerprintquery"

    def source(name):
        from corehq.apps.app_manager.xform_builder import XFormBuilder

        form = XFormBuilder(name)
        form.new_question("visited_on", "Visited on", "date")
        form.new_question("age_seen", "Age on record", "int")
        form.new_question("notes", "Visit notes", "string")
        form.new_question("observed", None, None, calculate=(
            f"concat(count({path}), ':', string({path}[1]), ':', string({path}[2]))"
        ))
        form.new_question("chosen_opening", None, None,
                          calculate=f"count({path}[. = 'Clinic A'][1])")
        lookups.declare_instance(form, "commcaresession", "jr://instance/session")
        return form.tostring(xml_declaration=True).decode()

    with hq_check(configuration) as (state, _):
        author = Authoring(
            state, {}, base.id, operation=state.operation, driver=editor_driver,
        )
        app_id = base.build(author)
        menu = operations.held_app(state, app_id).get_module(0)
        _hq(state, "edit_module_detail_screens", app_id, menu.unique_id, data=[
            ("type", json.dumps("case")),
            ("multi_select", json.dumps(False)),
            ("auto_select", json.dumps(False)),
            ("short", json.dumps([{
                "header": {"en": "Name"}, "model": "case", "field": "name", "format": "plain",
            }])),
            ("case_list_lookup", json.dumps(LOOKUP if companion else {})),
        ])
        ops.upload_form_source(author, app_id, 1, 0, source, "companion-count-named-datum")
        ops.set_json(author, app_id, "/modules/1/forms/0/arbitrary_datums", [{
            "doc_type": "ArbitraryDatum", "datum_id": "fingerprintquery", "datum_function": "'Clinic A'",
        }])
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused
        reopened = ops.builder_save(author, app_id, 1, 0)
        assert not reopened.question_errors(), reopened.question_errors()
        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(state, app_id).modules]

        original_ids = identities()
        route = "shared-entry" if companion else "opening-only"
        read_app = _label_app_reader(state, author, app_id, f"companion-values-with-computed-opening-{route}")
        doc, _ = read_app("source")
        [calculated] = [field for field in doc["fields"].values() if field["id"] == "observed"]
        if companion:
            assert '"includesOpeningValue": true' in json.dumps(calculated["calculate"]), calculated
        else:
            assert '"kind": "entry-value"' in json.dumps(calculated["calculate"]), calculated
            assert '"kind": "filtered-nodes"' in json.dumps(calculated["calculate"]), calculated
        [question] = [field for field in doc["fields"].values() if field["id"] == "notes"]
        _, edited = read_app("nova-edit", emitApplication={
            "appId": app_id, "domain": state.domain,
            "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": "Visit notes reviewed in Nova"}]}},
            }],
        })
        application = edited["application"]
        with author.step("nova-edits-companion-values-with-computed-opening"):
            result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused
        reopened = ops.builder_save(author, app_id, 1, 0)
        assert "Visit notes reviewed in Nova" in reopened.stored_source
        assert identities() == original_ids
        with formplayer.serve(state, None, app_id, database=database, label="computed-datum-count") as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                suite = etree.fromstring(files.read("suite.xml"))
            details = suite.xpath(".//detail[lookup]/@id")
            assert len(details) == int(companion), details
            assert suite.xpath(".//datum[@id='fingerprintquery']/@function") == ["'Clinic A'"]
            observed = {}
            scenarios = [("ordinary", {}, "1:Clinic A:")]
            if companion:
                scenarios.append(("companion", {details[0]: [
                    {"identifyKeys": [household.case_id, "other"]},
                ]}, "2:Clinic A:2"))
            for label, instructions, expected in scenarios:
                installed, sent = _app(
                    served, archive, f"named-datum-{label}", commands=["m1-f0"],
                    case_lookup_returns_by_detail=instructions, questions={"/data/notes": "Checked"},
                )
                assert installed["install"] == "Installed", installed
                _completed_walk(installed, "m1-f0")
                [submission] = sent
                submitted = etree.fromstring(submission)
                observed[label] = _child(submitted, "observed").text
                assert observed[label] == expected, installed["walks"]
                assert _child(submitted, "chosen_opening").text == "1", installed["walks"]
            write_evidence(f"computed-datum-and-companion-count-{route}", observed)


def test_opening_value_and_link_read_the_counts_on_the_entry_frame(hq, editor_driver):
    """An opening value and a form link read the companion counts their entry's frame holds, as the form's own
    questions do: Core computes the opening value on that frame (``CommCareSession.setComputedDatum``) and runs the
    link's stack operation on it after the form (``CommCareSession.finishExecuteAndPop``). The frame the link creates
    holds no companion result, so the same link is not taken from the form it opens. Held through HQ's saved
    source, Nova's first reading, a Nova edit and publish, and HQ's editors saving the app again."""
    import json

    from proof.android.test_form_reads import _app, _child, _forms
    from proof.editors import pages
    from proof.editors.test_advanced_label_write import _label_app_reader
    from proof.editors.test_case_list_lookup_page import LOOKUP
    from proof.editors.test_hq_own_registration_alert import _hq
    from proof.hq import operations
    from proof.hq.conftest import nova_shaped_upload
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import lookups

    base = registry.base("hq-advanced")
    household = replace(_case("frame-household", "Cedar"), case_type="household")
    member = replace(_case("frame-member", "Juniper"), case_type="member",
                     indices=(("parent", "household", household.case_id, "child"),))
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (household, member))
    configuration = replace(
        base.configuration, flags=base.configuration.flags | CONFIGURATION.flags,
        privileges=base.configuration.privileges | CONFIGURATION.privileges,
    )
    path = "instance('commcaresession')/session/data/fingerprintquery"
    present = f"count({path}) > 0"

    def source(name):
        from corehq.apps.app_manager.xform_builder import XFormBuilder

        # The questions the base form's case actions name (its household update and member preload and update).
        form = XFormBuilder(name)
        form.new_question("notes", "Visit notes", "string")
        form.new_question("visited_on", None, None, calculate="today()")
        form.new_question("age_seen", None, None)
        form.new_question("seen", None, None, calculate="instance('commcaresession')/session/data/lookup_results")
        form.new_question("counted", None, None, calculate=f"count({path})")
        lookups.declare_instance(form, "commcaresession", "jr://instance/session")
        return form.tostring(xml_declaration=True).decode()

    def held_reads(doc):
        [form] = [form for form in doc["forms"].values() if form.get("computedDatums")]
        [opening] = form["computedDatums"]
        assert opening["key"] == "lookup_results", opening
        assert opening["value"] == {"kind": "count", "via": {"kind": "case-list-lookup-counts"}}, opening
        [link] = form["formLinks"]
        assert link["condition"]["left"] == {"kind": "count", "via": {"kind": "case-list-lookup-counts"}}, link
        return form

    with hq_check(configuration) as (state, _):
        author = Authoring(state, {}, base.id, operation=state.operation, driver=editor_driver)
        app_id = base.build(author)
        menu = operations.held_app(state, app_id).get_module(0)
        _hq(state, "edit_module_detail_screens", app_id, menu.unique_id, data=[
            ("type", json.dumps("case")),
            ("multi_select", json.dumps(False)),
            ("auto_select", json.dumps(False)),
            ("short", json.dumps([{
                "header": {"en": "Name"}, "model": "case", "field": "name", "format": "plain",
            }])),
            ("case_list_lookup", json.dumps(LOOKUP)),
        ])
        ops.upload_form_source(author, app_id, 1, 0, source, "companion-counts-on-the-entry-frame")
        ops.set_json(author, app_id, "/modules/1/forms/0/arbitrary_datums", [{
            "doc_type": "ArbitraryDatum", "datum_id": "lookup_results", "datum_function": f"count({path})",
        }])
        ops.set_json(author, app_id, "/modules/1/forms/0/post_form_workflow", "form")
        ops.set_json(author, app_id, "/modules/1/forms/0/form_links", [{
            "doc_type": "FormLink", "xpath": present, "form_id": {"$form": [1, 0]},
            "form_module_id": {"$menu": 1}, "module_unique_id": None, "datums": [],
        }])
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused
        reopened = ops.builder_save(author, app_id, 1, 0)
        assert not reopened.question_errors(), reopened.question_errors()

        def identities():
            return [(each.unique_id, [(form.unique_id, form.xmlns) for form in each.forms])
                    for each in operations.held_app(state, app_id).modules]

        def stored():
            form = operations.held_app(state, app_id).get_module(1).get_form(0)
            return ([dict(datum) for datum in form.arbitrary_datums], [link.xpath for link in form.form_links])

        original_ids = identities()
        authored = stored()
        assert authored == ([{"doc_type": "ArbitraryDatum", "datum_id": "lookup_results",
                              "datum_function": f"count({path})"}], [present]), authored
        read_app = _label_app_reader(state, author, app_id, "companion-counts-on-the-entry-frame")
        doc, _ = read_app("source")
        form = held_reads(doc)
        [question] = [field for field in doc["fields"].values() if field["id"] == "notes"]
        edited_doc, edited = read_app("nova-edit", emitApplication={
            "appId": app_id, "domain": state.domain,
            "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": "Visit notes reviewed in Nova"}]}},
            }],
        })
        application = edited["application"]
        with author.step("nova-edits-companion-counts-on-the-entry-frame"):
            result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused
        reopened = ops.builder_save(author, app_id, 1, 0)
        assert "Visit notes reviewed in Nova" in reopened.stored_source
        assert not reopened.question_errors(), reopened.question_errors()
        assert identities() == original_ids
        assert stored() == authored
        held_reads(read_app("after-hq-saves")[0])

        observed = {}
        with formplayer.serve(state, None, app_id, database=database, label="counts-on-the-entry-frame") as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                suite = etree.fromstring(files.read("suite.xml"))
            [detail] = suite.xpath(".//detail[lookup]/@id")
            assert suite.xpath(".//datum[@id='lookup_results']/@function") == [f"count({path})"]
            assert suite.xpath(".//stack/create/@if") == [present]
            for label, instructions, expected, forms in (
                ("no-result", {}, "0", 1),
                ("companion", {detail: [{"identifyKeys": [household.case_id, "other"]}]}, "1", 2),
            ):
                installed, sent = _app(
                    served, archive, f"counts-on-the-entry-frame-{label}", commands=["m1-f0"],
                    case_lookup_returns_by_detail=instructions, questions={"/data/notes": "Checked"},
                )
                assert installed["install"] == "Installed", installed
                walk = installed["walks"]["m1-f0"]
                assert "raised" not in walk, json.dumps(walk.get("raised"), ensure_ascii=False)
                entered = _forms(walk)
                assert len(entered) == forms and len(sent) == forms, json.dumps(walk, ensure_ascii=False)
                submitted = [etree.fromstring(each) for each in sent]
                first = submitted[0]
                assert _child(first, "seen").text == expected, installed["walks"]
                assert _child(first, "counted").text == expected, installed["walks"]
                # The frame the link creates names the loads and no companion result: the form it opens counts
                # none, so its own link is not taken and the walk ends there.
                assert [_child(each, "counted").text for each in submitted[1:]] == ["0"] * (forms - 1)
                observed[label] = {
                    "forms": len(entered),
                    "seen": [_child(each, "seen").text for each in submitted],
                    "counted": [_child(each, "counted").text for each in submitted],
                }
        write_evidence("companion-counts-on-the-entry-frame", {"observed": observed, "held": form})


def test_case_list_lookup_reads_the_companions_native_result(hq, editor_driver):
    """HQ's Case List save sets up the action; only Android's own result branches may filter the list."""
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    commands = [
        {"missingHandler": True},
        {"primary": "  Cedar  "},
        {"primary": "Juniper", "cancel": True},
        {"named": {"first": "Juniper"}},
        {"primary": None, "named": {"second": "Cedar", "first": "Juniper"}},
        {"primary": None, "named": {"first": None, "second": "Cedar"}},
        {"primary": "unmatchable"},
        {"identify": "lookup-juniper", "inspectScores": True},
        {"identify": "not-in-restore"},
    ]
    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _lookup_case_list(state, editor_driver)
        with formplayer.serve(state, None, app_id, database=database, label="case-list-lookup") as served:
            blobs = Blobs()
            record = observe.app(
                served,
                blobs,
                label="case-list-lookup",
                archive=observe.release_archive(served),
                case_lookup_returns=commands,
            )
            installed = blobs.get_json(record["answer"])

    assert installed["install"] == "Installed", installed
    (observed,) = [
        step["list"]["lookupReturns"]
        for walk in installed["walks"].values()
        for step in walk.get("steps", [])
        if isinstance(step.get("list"), dict) and "lookupReturns" in step["list"]
    ]
    write_evidence("android-case-list-lookup", observed)
    missing, text, canceled, no_marker, named, fallback, no_match, identity, unknown_identity = observed
    assert sorted(missing["before"]) == sorted(missing["after"]) == ["Cedar", "Juniper"]
    assert ACTION in missing["toast"]
    for sample in observed[1:]:
        assert sample["action"] == ACTION
        assert sample["sent"] == {"visit_mode": "followup", "visit_limit": "3"}
    assert (text["after"], text["searchText"]) == (["Cedar"], "Cedar")
    assert (canceled["after"], canceled["searchText"]) == (["Cedar"], "Cedar")
    assert no_marker["toast"] and (no_marker["after"], no_marker["searchText"]) == (["Cedar"], "Cedar")
    assert (named["after"], named["searchText"]) == (["Juniper"], "Juniper")
    assert (fallback["after"], fallback["searchText"]) == (["Cedar"], "Cedar")
    assert (no_match["after"], no_match["searchText"]) == ([], "unmatchable")
    assert all(not reply["isIdentification"] for reply in observed[:7])
    assert identity["isIdentification"] and identity["after"] == ["Juniper"]
    assert "Match" in _view_texts(identity["scoreHeader"])
    assert _view_texts(identity["scoreRows"]) == ["Juniper", "★★★★★"]
    assert unknown_identity["isIdentification"] and unknown_identity["after"] == []


@pytest.mark.parametrize(
    ("name", "action"),
    [
        pytest.param(" Scan a card", ACTION, id="spaced-name"),
        pytest.param("Find a visit", f"{ACTION} ", id="spaced-action"),
    ],
)
def test_case_list_lookup_runs_a_name_and_action_with_stray_spaces(hq, editor_driver, name, action):
    """A lookup's name and action with a stray space, as HQ's Case List save stores them, run as written: HQ's
    build writes both verbatim (``suite_xml/sections/details.py::_get_lookup_element``), Android reads them
    untrimmed (``CalloutParser.parse``), draws no name on the case list (``EntitySelectSearchUI.setupActionImage``)
    and starts the companion under the action as written (``EntitySelectCalloutSetup.buildCalloutIntent``), whose
    answer filters the list. Nova holds both as stored (``hq-case-lists/fixed-text-callout-spaced-name`` and
    ``-spaced-action``)."""
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _lookup_case_list(state, editor_driver, name=name, action=action)
        with formplayer.serve(state, None, app_id, database=database, label="case-list-lookup-spaces") as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as released:
                suite = etree.fromstring(released.read("suite.xml"))
            (lookup,) = suite.findall(".//lookup")
            built = {"name": lookup.get("name"), "action": lookup.get("action")}
            blobs = Blobs()
            record = observe.app(
                served,
                blobs,
                label="case-list-lookup-spaces",
                archive=archive,
                case_lookup_returns=[{"primary": "Juniper"}, {"identify": "lookup-cedar"}],
            )
            installed = blobs.get_json(record["answer"])

    write_evidence(f"android-case-list-lookup-stray-spaces-{'name' if name != LOOKUP['lookup_name'] else 'action'}",
                   {"suite": built, "android": installed})
    assert built == {"name": name, "action": action}
    assert installed["install"] == "Installed", installed
    (observed,) = [
        step["list"]["lookupReturns"]
        for walk in installed["walks"].values()
        for step in walk.get("steps", [])
        if isinstance(step.get("list"), dict) and "lookupReturns" in step["list"]
    ]
    text, identity = observed
    assert [sample["action"] for sample in observed] == [action, action]
    assert sorted(text["before"]) == ["Cedar", "Juniper"]
    assert (text["after"], text["searchText"]) == (["Juniper"], "Juniper")
    assert identity["isIdentification"] and identity["after"] == ["Cedar"]


@pytest.mark.parametrize(
    ("heading", "template", "returned_key"),
    [
        pytest.param(None, "@case_id", "card-41", id="absent-heading-map"),
        pytest.param(None, "substring-after(scan_id, '-')", "41", id="computed-key-without-heading"),
        pytest.param("", "scan_id", "card-41", id="blank-heading-is-present"),
        pytest.param("Match", "scan_id", "card-41", id="alternate-result-key"),
        pytest.param("Match", "concat('Key: ', scan_id, '-v1')", "Key: card-41-v1", id="affixed-result-key"),
    ],
)
def test_case_list_lookup_uses_the_saved_result_field(hq, editor_driver, heading, template, returned_key):
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(
            replace(_case("lookup-cedar", "Cedar"), properties=(("scan_id", "card-22"),)),
            replace(_case("lookup-juniper", "Juniper"), properties=(("scan_id", "card-41"),)),
        ),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _lookup_case_list(state, editor_driver, result_heading=heading, result_template=template)
        with formplayer.serve(state, None, app_id, database=database, label="case-list-lookup-result") as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as released:
                suite = etree.fromstring(released.read("suite.xml"))
            (field,) = suite.findall(".//lookup/field")
            assert field.find("template/text/xpath").get("function") == template
            header = field.find("header")
            header_xml = etree.tostring(header, encoding="unicode")
            if heading is None:
                assert header.get("width") == "0" and len(header) == 0, header_xml
            else:
                assert header.find("text/locale") is not None, header_xml
            blobs = Blobs()
            record = observe.app(
                served,
                blobs,
                label="case-list-lookup-result",
                archive=archive,
                case_lookup_returns=[
                    {"identify": "lookup-juniper"},
                    {"identify": returned_key, "inspectScores": True},
                    *([{"identify": "card-41"}] if returned_key != "card-41" else []),
                ],
            )
            installed = blobs.get_json(record["answer"])

    if heading is None:
        variant = "absent-heading-map" if template == "@case_id" else "computed-key-without-heading"
    elif heading == "":
        variant = "blank-heading-is-present"
    else:
        variant = "alternate-result-key" if template == "scan_id" else "affixed-result-key"
    write_evidence(f"android-case-list-lookup-{variant}", {"header": header_xml, "android": installed})
    if heading is None:
        assert installed == {"install": "InvalidResource"}, installed
        return

    assert installed["install"] == "Installed", installed
    assert installed["signIn"].startswith("Success("), installed
    (observed,) = [
        step["list"]["lookupReturns"]
        for walk in installed["walks"].values()
        for step in walk.get("steps", [])
        if "lookupReturns" in (step.get("list") or {})
    ]
    case_id, alternate, *unadorned = observed
    if returned_key != "card-41":
        (unmatched,) = unadorned
        assert unmatched["isIdentification"] and unmatched["after"] == []
    assert sorted(case_id["before"]) == ["Cedar", "Juniper"] and case_id["after"] == []
    assert alternate["isIdentification"] and alternate["after"] == ["Juniper"]
    assert ("Match" in _view_texts(alternate["scoreHeader"])) is bool(heading)
    assert _view_texts(alternate["scoreRows"]) == ["Juniper", "★★★★★"]



@pytest.mark.parametrize("remote_only", [False, True], ids=["property", "remote-relative-and-restored"])
def test_android_lookup_matches_the_same_saved_property_on_both_search_result_types(hq, editor_driver, remote_only):
    """A Search match reads the result row separately from the worker's restored casedb."""
    import json

    from corehq import privileges
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty

    from proof.editors import pages
    from proof.editors.test_case_list_lookup_page import LOOKUP
    from proof.editors.test_hq_own_registration_alert import _hq
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.authoring import Authoring

    base = registry.base("hq-advanced")

    household = replace(_case("lookup-household", "Cedar"), case_type="household",
                        properties=(("scan_id", "007"),))
    member = replace(_case("lookup-member", "Juniper"), case_type="member",
                     properties=(("scan_id", "007"),),
                     indices=(("parent", "household", household.case_id, "child"),))
    other = replace(_case("lookup-other", "Maple"), case_type="household",
                    owner_id="lookup-another-worker" if remote_only else casedata.USER_ID,
                    properties=(("scan_id", "7"),))
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (household, member, other))
    config = replace(base.configuration,
                     flags=base.configuration.flags | CONFIGURATION.flags | {
                         "CASE_SEARCH_ADVANCED", "SYNC_SEARCH_CASE_CLAIM",
                     },
                     privileges=base.configuration.privileges | CONFIGURATION.privileges,
                     case_search_enabled=True)
    template = ("concat(scan_id, ':', count(instance('casedb')/casedb/case[@case_type = 'household']))"
                if remote_only else "scan_id")
    both_types, only_maple = ("007:1", "7:1") if remote_only else ("007", "7")
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, base.id, operation=state.operation, driver=editor_driver)
        app_id = base.build(author)
        app = operations.held_app(state, app_id)
        menu = app.get_module(0)
        menu_id = menu.unique_id
        _hq(state, "edit_module_detail_screens", app_id, menu_id, data=[
            ("type", json.dumps("case")),
            ("multi_select", json.dumps(False)),
            ("auto_select", json.dumps(False)),
            ("short", json.dumps([{"header": {"en": "Name"}, "model": "case", "field": "name", "format": "plain"}])),
            ("case_list_lookup", json.dumps({**LOOKUP, "lookup_field_template": template})),
        ])
        app = operations.held_app(state, app_id)
        menu = app.get_module(0)
        menu.search_config.auto_launch = True
        menu.search_config.default_search = True
        menu.search_config.additional_case_types = ["member"]
        menu.search_config.default_properties = [DefaultCaseSearchProperty(
            property="_xpath_query", defaultValue="'match-all()'",
        )]
        app.save()
        for page in (pages.CASE_SEARCH, pages.CASE_LIST):
            saved = pages.fresh_section_save(editor_driver, state, page, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
        menu = operations.held_app(state, app_id).get_module(0)
        assert menu.search_config.additional_case_types == ["member"]
        assert menu.case_details.short.lookup_field_template == template

        def observe_lookup(stage):
            with formplayer.serve(state, None, app_id, database=database, label=stage) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as built:
                    suite = etree.fromstring(built.read("suite.xml"))
                fields = suite.xpath(".//detail[lookup]/lookup/field/template/text/xpath/@function")
                assert fields == [template, template], fields
                command = "search_command.m0"
                [query] = suite.xpath(".//remote-request[command/@id=$command]/session/query", command=command)
                storage = query.get("storage-instance")
                [advanced_parent, advanced_child] = suite.xpath(
                    ".//entry[command/@id='m1-f0']/session/datum[@detail-select]/@nodeset"
                )
                assert "[@case_type='household']" in advanced_parent and "'member'" not in advanced_parent
                assert "[@case_type='member']" in advanced_child
                [search_detail] = suite.xpath(
                    ".//remote-request[command/@id=$command]/session/datum[@detail-select]/@detail-select",
                    command=command,
                )
                blobs = Blobs()
                answer = observe.app(
                    served, blobs, archive=archive, label=stage,
                    commands=[command], search_answers={storage: {}},
                    case_lookup_returns_by_detail={
                        search_detail: [{"identifyKeys": [both_types]}, {"identifyKeys": [only_maple]}],
                    },
                )
                installed = blobs.get_json(answer["answer"])
                searches = [exchange for exchange in blobs.get_json(answer["hq"]) if "/phone/search/" in exchange["url"]]
            walk = installed.get("walks", {}).get(command, {})
            findings = [step["list"]["lookupReturns"] for step in walk.get("steps", []) if "lookupReturns" in (step.get("list") or {})]
            write_evidence(stage, {"installed": installed, "findings": findings, "searches": searches})
            assert installed["install"] == "Installed", installed
            assert searches and all(exchange["status"] == 200 for exchange in searches), searches
            [(first, second)] = findings
            assert sorted(first["before"]) == ["Cedar", "Juniper", "Maple"]
            assert sorted(first["after"]) == ["Cedar", "Juniper"] and second["after"] == ["Maple"]

        def identities():
            saved = operations.held_app(state, app_id)
            return [(module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
                    for module in saved.modules]

        before = identities()
        observe_lookup("case-lookup-mixed-result-types-original")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("mixed-lookup-api"):
                credential = operations.seed_api_user(state, "mixed-lookup@example.invalid", mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, tables, media, base, claims="full")
            options = {"mode": "first-read", "input": source,
                       "holds": [{"key": "app", "pointer": "", "value": None}]}
            write_evidence("case-lookup-mixed-result-types-source", source)
            [read] = retain.run_bundle([{"id": "case-lookup-mixed-result-types-read", **options}])
            write_evidence("case-lookup-mixed-result-types-nova", read.get("findings", []))
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            menu_uuid = doc["moduleOrder"][0]
            lookup = doc["modules"][menu_uuid]["caseListConfig"]["deviceLookup"]
            if remote_only:
                formula = lookup["resultFormula"]
                assert formula["kind"] == "concat" and formula["parts"][-1]["kind"] == "count", lookup
            else:
                assert lookup["resultProperty"] == template, lookup
            label = "Match the household or member scan"
            [changed] = retain.run_bundle([{
                "id": "case-lookup-mixed-result-types-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "setCaseListMeta", "uuid": menu_uuid,
                    "patch": {"deviceLookup": {**lookup, "label": label}},
                }]},
            }])
            assert changed["kind"] == "read", changed.get("findings")
            application = changed["application"]
            with author.step("mixed-lookup-publish"):
                uploaded = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            reopened = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused
            current = operations.held_app(state, app_id).get_module_by_unique_id(menu_id)
            assert current.case_details.short.lookup_name == label
            assert identities() == before
        observe_lookup("case-lookup-mixed-result-types-republished")


def test_case_list_lookup_matches_duplicate_and_missing_case_properties(hq, editor_driver):
    """Only list rows take part, and duplicate property values receive the same score."""
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(
            replace(_case("lookup-cedar", "Cedar"), properties=(("scan_id", "card-22"),)),
            replace(_case("lookup-juniper", "Juniper"), properties=(("scan_id", "card-41"),)),
            replace(_case("lookup-oak", "Oak"), properties=(("scan_id", "card-41"),)),
            _case("lookup-maple", "Maple"),
            replace(_case("lookup-birch", "Birch"), properties=(("scan_id", ""),)),
            replace(_case("lookup-elm", "Elm"), case_type="other", properties=(("scan_id", "card-41"),)),
        ),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _lookup_case_list(state, editor_driver, result_template="scan_id")
        with formplayer.serve(state, None, app_id, database=database, label="case-list-lookup-property") as served:
            blobs = Blobs()
            record = observe.app(
                served,
                blobs,
                label="case-list-lookup-property",
                archive=observe.release_archive(served),
                case_lookup_returns=[
                    {"identifyKeys": ["card-41"], "inspectScores": True},
                    {"identifyKeys": ["unknown"]},
                    {"identifyKeys": [""], "inspectScores": True},
                ],
            )
            installed = blobs.get_json(record["answer"])

    write_evidence("android-case-list-lookup-case-property", installed)
    assert installed["install"] == "Installed", installed
    assert installed["signIn"].startswith("Success("), installed
    (observed,) = [
        step["list"]["lookupReturns"]
        for walk in installed["walks"].values()
        for step in walk.get("steps", [])
        if "lookupReturns" in (step.get("list") or {})
    ]
    duplicate, unmatched, empty = observed
    assert all(reply["isIdentification"] for reply in observed)
    assert sorted(duplicate["before"]) == ["Birch", "Cedar", "Juniper", "Maple", "Oak"]
    assert sorted(duplicate["after"]) == ["Juniper", "Oak"]
    assert sorted(_view_texts(duplicate["scoreRows"])) == ["Juniper", "Oak", "★★★★★", "★★★★★"]
    assert unmatched["after"] == []
    assert sorted(empty["after"]) == ["Birch", "Maple"]
    assert sorted(_view_texts(empty["scoreRows"])) == ["Birch", "Maple", "★★★★★", "★★★★★"]


@pytest.mark.parametrize(("scenario", "extra"), [("relative", "scan"), ("text", "'scan'")], ids=["relative", "text"])
def test_case_list_lookup_evaluates_extras_before_a_case_is_selected(hq, editor_driver, scenario, extra):
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(
            replace(_case("lookup-cedar", "Cedar"), properties=(("scan", "first record"),)),
            replace(_case("lookup-juniper", "Juniper"), properties=(("scan", "second record"),)),
        ),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _lookup_case_list(state, editor_driver, extras=[{"key": "mode", "value": extra}])
        with formplayer.serve(state, None, app_id, database=database, label="case-list-lookup") as served:
            blobs = Blobs()
            record = observe.app(
                served,
                blobs,
                label="case-list-lookup-extra",
                archive=observe.release_archive(served),
                case_lookup_returns=[{"primary": "  Juniper  "}],
            )
            installed = blobs.get_json(record["answer"])

    write_evidence(f"android-case-list-lookup-extra-{scenario}", installed)
    assert installed["install"] == "Installed", installed
    assert installed["signIn"].startswith("Success("), installed
    walks = installed["walks"].values()
    if scenario == "relative":
        (failure,) = [walk["raised"] for walk in walks if "raised" in walk]
        assert "Cannot evaluate the reference [/scan]" in failure["stack"], failure
        assert "No default instance has been declared!" in failure["stack"], failure
        assert "EntitySelectCalloutSetup.buildCalloutIntent" in failure["stack"], failure
        assert "EntitySelectActivity.setUpCalloutClickListener" in failure["stack"], failure
        assert not any(
            "lookupReturns" in (step.get("list") or {})
            for walk in walks for step in walk.get("steps", [])
        ), installed["walks"]
    else:
        assert not any("raised" in walk for walk in walks), installed["walks"]
        (observed,) = [
            step["list"]["lookupReturns"]
            for walk in walks for step in walk.get("steps", [])
            if "lookupReturns" in (step.get("list") or {})
        ]
        (reply,) = observed
        assert set(reply["before"]) == {"Cedar", "Juniper"}
        assert reply["action"] == ACTION and reply["sent"] == {"mode": "scan"}
        assert (reply["searchText"], reply["after"]) == ("Juniper", ["Juniper"])


def test_retained_two_step_lookup_extra_depends_on_worker_mode(hq, editor_driver):
    """Drive the retained HQ setting through the stock save and installed companion."""
    import json
    from urllib.parse import parse_qsl

    from proof.editors import pages
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.registry import base
    from proof.matrix.variants import menus_and_case_lists

    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=tuple(
            replace(_case(f"lookup-{name.lower()}", name), case_type="patient",
                    properties=(("dob", "2010-01-01"), ("mode", value)))
            for name, value in (("Cedar", "first record"), ("Juniper", "second record"))
        ),
    )

    def save_and_observe(state, app_id, expression, modes):
        expected = [{"key": "mode", "value": expression}]
        module = operations.held_app(state, app_id).modules[0]
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        posted = dict(parse_qsl(saved.save.body.decode("utf-8"), keep_blank_values=True))
        lookup = json.loads(posted["case_list_lookup"])
        assert lookup["lookup_action"] == "org.example.SCAN"
        assert lookup["lookup_extras"] == expected
        assert lookup["lookup_responses"] == [{"key": "patient_id"}]
        assert operations.held_app(state, app_id).modules[0].case_details.short.lookup_extras == expected

        results = {}
        with formplayer.serve(state, None, app_id, database=database, label="retained-lookup-extra") as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as release:
                suite = etree.fromstring(release.read("suite.xml"))
                assert suite.xpath(".//lookup/extra[@key='mode']/@value") == [expression]
            for mode, legacy in modes:
                blobs = Blobs()
                record = observe.app(
                    served, blobs, label=mode, archive=archive, case_lookup_legacy_mode=legacy,
                    case_lookup_returns=[{"primary": " Juniper "}],
                )
                results[mode] = blobs.get_json(record["answer"])
        return results

    with hq_check(CONFIGURATION) as (state, _):
        authoring = Authoring(state, {}, "retained-case-list-lookup", editor_driver, operation=state.operation)
        app_id = base("hq-case-lists").build(authoring)
        menus_and_case_lists.callout_with_a_multi_step_field_argument(authoring, app_id)
        observations = save_and_observe(
            state, app_id, "properties/mode", (("ordinary", False), ("legacy", True)),
        )
        menus_and_case_lists.named_callout(authoring, app_id, value="'properties/mode'")
        observations.update(save_and_observe(state, app_id, "'properties/mode'", (("fixed-text", False),)))

    write_evidence("retained-two-step-lookup-extra", observations)
    for mode, installed in observations.items():
        assert installed["install"] == "Installed", installed
        assert installed["signIn"].startswith("Success("), installed
        walks = installed["walks"].values()
        failures = [walk["raised"] for walk in walks if "raised" in walk]
        replies = [
            reply
            for walk in walks if "raised" not in walk
            for step in walk.get("steps", [])
            for reply in (step.get("list") or {}).get("lookupReturns", [])
        ]
        if mode == "ordinary":
            assert failures and not replies, installed
            for failure in failures:
                assert "Cannot evaluate the reference [/properties/mode]" in failure["stack"], failure
                assert "No default instance has been declared!" in failure["stack"], failure
                assert "EntitySelectCalloutSetup.buildCalloutIntent" in failure["stack"], failure
        else:
            assert replies and not failures, installed
            for reply in replies:
                assert reply["action"] == "org.example.SCAN"
                assert reply["sent"] == {"mode": "properties/mode"}
                assert set(reply["before"]) == {"Cedar", "Juniper"}
                assert (reply["searchText"], reply["after"]) == ("Juniper", ["Juniper"])


@pytest.mark.parametrize("argument", ["properties/scan", "1+ 2"], ids=["relative-text", "partly-spaced-sum"])
def test_hq_legacy_project_can_republish_a_literal_lookup_argument(hq, editor_driver, argument):
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring

    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID, username=casedata.USERNAME, user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    extras = [{"key": "mode", "value": argument}]
    with hq_check(replace(CONFIGURATION, domain="icds-cas")) as (state, _):
        app_id, menu = _lookup_case_list(state, editor_driver, extras=extras)
        base = registry.base("hq-case-lists")
        author = Authoring(state, {}, base.id, operation=state.operation, driver=editor_driver)

        def identities():
            return [(module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
                    for module in operations.held_app(state, app_id).modules]

        def observe_saved(stage, expected_label):
            saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu)
            assert saved.save and saved.save.status == 200 and not saved.refused
            detail = operations.held_app(state, app_id).get_module_by_unique_id(menu).case_details.short
            assert detail.lookup_name == expected_label and detail.lookup_extras == extras
            with formplayer.serve(state, None, app_id, database=database, label=stage) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as built:
                    profile = etree.fromstring(built.read("profile.ccpr"))
                    assert profile.xpath(".//property[@key='cc_user_domain']/@value") == ["icds-cas.commcarehq.org"]
                modes = [(None, argument)]
                if argument == "1+ 2":
                    modes.append((False, "3"))
                for legacy, expected in modes:
                    label = f"{stage}-{legacy}"
                    blobs = Blobs()
                    options = {} if legacy is None else {"case_lookup_legacy_mode": legacy}
                    evidence = observe.app(
                        served, blobs, label=label, archive=archive,
                        case_lookup_returns=[{"primary": "Juniper"}], **options,
                    )
                    installed = blobs.get_json(evidence["answer"])
                    write_evidence(label, installed)
                    assert installed["install"] == "Installed", installed
                    assert installed["signIn"].startswith("Success("), installed
                    assert not any("raised" in walk for walk in installed["walks"].values()), installed
                    [reply] = [reply for walk in installed["walks"].values() for step in walk.get("steps", [])
                               for reply in (step.get("list") or {}).get("lookupReturns", [])]
                    assert reply["sent"] == {"mode": expected} and reply["after"] == ["Juniper"]

        original = identities()
        observe_saved("legacy-lookup-hq-source", "Find a visit")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("legacy-literal-lookup-reader"):
                credential = operations.seed_api_user(state, READER, mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, tables, media, base, claims="full")
            source["sourceDomain"] = state.domain
            options = {
                "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            [before] = retain.run_bundle([{"id": "legacy-lookup-read", **options}])
            assert before["kind"] == "read", before
            doc = before["held"][0]["found"]
            uuid = doc["moduleOrder"][0]
            lookup = doc["modules"][uuid]["caseListConfig"]["deviceLookup"]
            assert lookup["extras"] == [{"name": "mode", "legacyText": argument, "legacyLiteral": True}]
            new_label = "Scan a patient card"
            [after] = retain.run_bundle([{
                "id": "legacy-lookup-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "setCaseListMeta", "uuid": uuid,
                    "patch": {"deviceLookup": {**lookup, "label": new_label}},
                }]},
            }])
            assert after["kind"] == "read", after
            application = after["application"]
            with author.step("legacy-lookup-first-publish"):
                result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert result.status == 200 and result.response["success"], result
        assert identities() == original
        observe_saved("legacy-lookup-nova-republished", new_label)


@pytest.mark.parametrize(("mode", "value", "expected"), [
    ("ordinary", "1 + 2", "3"),
    ('ordinary', '2147483647 + 1', '2.147483648E9'),
    ('ordinary', '1.0 + 2', '3'),
    ('ordinary', '1+ 2', '3'),
    ('ordinary', "('scan')", 'scan'),
    ('ordinary', 'concat("Worker", "\'s ", \'"visit"\')', 'Worker\'s "visit"'),
    ('plain', 'concat("Worker", "\'s ", \'"visit"\')', 'concat("Worker", "\'s ", \'"visit"\')'),
    ("ordinary", "'3'", "3"),
    ("plain", "1 + 2", "1 + 2"),
    ("plain", "'3'", "'3'"),
    ("forced", "1 + 2", "3"),
    ("ordinary", "3 * 4", "12"),
    ("forced", "3 * 4", "12"),
    ("plain", "3 * 4", "3 * 4"),
    ("ordinary", "concat('visit-', substr('north', 0, 2))", "visit-no"),
    ("forced", "concat('visit-', substr('north', 0, 2))", "visit-no"),
    ("plain", "concat('visit-', substr('north', 0, 2))", "concat('visit-', substr('north', 0, 2))"),
    ("ordinary", "concat('visit-', substring('north', 1, 2))", None),
    ("forced", "concat('visit-', substring('north', 1, 2))", None),
    ("plain", "concat('visit-', substring('north', 1, 2))", "concat('visit-', substring('north', 1, 2))"),
], ids=["ordinary-calculation", "above-int-argument", "decimal-argument", "one-sided-spacing-argument",
        "parenthesized-argument", "fixed-concat-argument", "legacy-fixed-concat-argument", "ordinary-text", "plain-calculation", "plain-text", "plain-forced",
        "ordinary-product", "forced-product", "plain-product",
        "ordinary-text-calculation", "forced-text-calculation", "plain-text-calculation",
        "ordinary-unknown-function", "forced-unknown-function", "plain-unknown-function"])
def test_case_list_lookup_sends_saved_extra_under_the_worker_mode(hq, editor_driver, mode, value, expected):
    """The same saved lookup extra is evaluated or sent verbatim depending on the installed worker mode."""
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    extras = [{"key": "mode", "value": value}]
    if mode == "forced":
        extras.append({"key": "force_xpath_parsing", "value": "yes"})
    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _lookup_case_list(state, editor_driver, extras=extras)
        with formplayer.serve(state, None, app_id, database=database, label="case-list-lookup-mode") as served:
            blobs = Blobs()
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as build:
                suite = etree.fromstring(build.read("suite.xml"))
                assert suite.xpath(".//lookup/extra[@key='mode']/@value") == [value]
            result = observe.app(
                served, blobs, label="case-list-lookup-mode", archive=archive,
                case_lookup_legacy_mode=mode != "ordinary", case_lookup_returns=[{"primary": " Juniper "}],
            )
            installed = blobs.get_json(result["answer"])

    assert installed["install"] == "Installed", installed
    assert installed["signIn"].startswith("Success("), installed
    raised = {name: walk["raised"] for name, walk in installed["walks"].items() if "raised" in walk}
    write_evidence("lookup-mode-walks", installed["walks"])
    if expected is None:
        assert raised
        assert all(failure["class"] == "org.javarosa.xpath.XPathUnhandledException"
                   and "cannot handle function 'substring'" in failure["message"]
                   and "EntitySelectCalloutSetup.buildCalloutIntent" in failure["stack"]
                   for failure in raised.values()), raised
        return
    assert not raised, raised
    (observed,) = [
        step["list"]["lookupReturns"]
        for walk in installed["walks"].values()
        for step in walk.get("steps", [])
        if "lookupReturns" in (step.get("list") or {})
    ]
    (reply,) = observed
    write_evidence("lookup-extra-sent", reply)
    assert reply["action"] == ACTION and reply["sent"] == {"mode": expected}, reply
    assert set(reply["before"]) == {"Cedar", "Juniper"}
    assert (reply["searchText"], reply["after"]) == ("Juniper", ["Juniper"])


#: The hidden column Nova writes where a list's lookup sends a session read nothing else on the list loads
#: (``lib/commcare/suite/case-list/lookupSessionColumn.ts``).
NOVA_SESSION_COLUMN = "substr(instance('commcaresession')/session/context/userid, 0, 0)"


@pytest.mark.parametrize(
    "shape", ["argument-only", "tile-argument-only", "list-and-argument", "nova-session-column"],
    ids=["argument-only", "tile-argument-only", "list-and-argument", "nova-session-column"],
)
def test_lookup_worker_argument_uses_the_opening_command_instances(hq, editor_driver, shape):
    """HQ's build declares no session for a lookup argument, so Android cannot open the list (``argument-only``);
    a list column that reads the worker makes HQ declare it (``list-and-argument``); and where Nova's edit of
    that app leaves the lookup the only reader, Nova's emission writes its hidden column, which HQ keeps through
    a Case List page save and builds into a list Android opens, and a later reading drops again
    (``nova-session-column``). A custom tile changes nothing HQ declares: with every column a placed cell and
    none reading the worker, Android cannot open the list either (``tile-argument-only``), which is the list
    Nova's gate refuses for an app that runs on Android."""
    from corehq import privileges

    from proof.editors import pages, vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.authoring import Authoring

    list_reads_worker = shape not in ("argument-only", "tile-argument-only")
    worker = "instance('commcaresession')/session/context/username"
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (), (_case("lookup-juniper", "Juniper"),),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, menu_id = _lookup_case_list(state, editor_driver, extras=[{"key": "worker", "value": worker}])
        if list_reads_worker:
            app = operations.held_app(state, app_id)
            column = app.get_module_by_unique_id(menu_id).case_details.short.columns[0]
            column.field = worker
            column.useXpathExpression = True
            app.save()
        if shape == "tile-argument-only":
            app = operations.held_app(state, app_id)
            short = app.get_module_by_unique_id(menu_id).case_details.short
            short.case_tile_template = "custom"
            for index, column in enumerate(short.columns):
                column.grid_x, column.grid_y, column.width, column.height = 0, index, 12, 1
            app.save()
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        if shape == "tile-argument-only":
            kept = operations.held_app(state, app_id).get_module_by_unique_id(menu_id).case_details.short
            assert kept.case_tile_template == "custom" and kept.lookup_enabled, kept.to_json()
        original = operations.held_app(state, app_id).modules[0].forms[0]
        author = Authoring(state, {}, "lookup-opening-session", operation=state.operation, driver=editor_driver)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "lookup-opener-reader@example.invalid")
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, tables, media, registry.base("hq-case-lists"), claims="full")
        request = {"id": "worker-lookup", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [read] = retain.run_bundle([request])
        write_evidence("lookup-worker-opening-reader", read)
        if list_reads_worker:
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            module_uuid = doc["moduleOrder"][0]
            form_uuid = doc["formOrder"][module_uuid][0]
            title = "Confirm the result"
            mutations = [{"kind": "renameForm", "uuid": form_uuid, "newId": title}]
            if shape == "nova-session-column":
                # The list shows the case's name again: the lookup alone reads the worker.
                config = doc["modules"][module_uuid]["caseListConfig"]
                [reads_worker] = [column["uuid"] for column in config["columns"] if column["kind"] == "calculated"]
                mutations += [
                    {"kind": "addColumn", "moduleUuid": module_uuid, "afterInList": None, "afterInDetail": None,
                     "column": {"uuid": str(uuid4()), "kind": "plain", "field": "case_name", "header": "Name"}},
                    {"kind": "removeColumn", "moduleUuid": module_uuid, "uuid": reads_worker},
                ]
            [edited] = retain.run_bundle([{**request, "emitApplication": {
                "appId": app_id, "domain": state.domain, "mutations": mutations,
            }}])
            assert edited["kind"] == "read", edited.get("findings")
            application = edited["application"]
            stored = [(column["field"], column["format"]) for column in
                      application["modules"][0]["case_details"]["short"]["columns"]]
            write_evidence("lookup-worker-opening-stored-columns", stored)
            if shape == "nova-session-column":
                assert stored == [("name", "plain"), (NOVA_SESSION_COLUMN, "invisible")], stored
            else:
                assert (NOVA_SESSION_COLUMN, "invisible") not in stored, stored
            result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert result.status == 200 and result.response["success"], result
            saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            reopened = vellum.fresh_open_and_save(editor_driver, state, app_id, original.unique_id)
            assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
            current = operations.held_app(state, app_id).modules[0].forms[0]
            assert (current.unique_id, current.xmlns, current.name["en"]) == (original.unique_id, original.xmlns, title)
            if shape == "nova-session-column":
                # HQ's Case List page kept the column, and a reading of the app gives the list Nova edited.
                kept = operations.held_app(state, app_id).modules[0].case_details.short.columns
                assert [(column.field, column.format) for column in kept] == stored
                with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                    again = retain.app_reads(author, app_id, credential)
                    tables, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(again, tables, media, registry.base("hq-case-lists"), claims="full")
                [reread] = retain.run_bundle([{**request, "input": source}])
                write_evidence("lookup-worker-opening-reread", reread)
                assert reread["kind"] == "read", reread.get("findings")
                found = reread["held"][0]["found"]
                listed = found["modules"][found["moduleOrder"][0]]["caseListConfig"]
                assert not [column for column in listed["columns"] if column["kind"] == "calculated"], listed
                on_list = [column for column in listed["columns"] if not column.get("notOnList")]
                assert [(column["kind"], column["field"]) for column in on_list] == [("plain", "case_name")], listed
        else:
            assert read["kind"] == "account", read
            assert [finding["code"] for finding in read["findings"]] == [
                "menus-and-case-lists/lookup-extra-reads-unloaded-session",
            ], read["findings"]
        with formplayer.serve(state, None, app_id, database=database, label="lookup-opening-session") as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as build:
                suite = etree.fromstring(build.read("suite.xml"))
                [detail] = suite.xpath(".//detail[lookup/extra[@key='worker']]")
                assert detail.xpath("./lookup/extra[@key='worker']/@value") == [worker]
                declarations = suite.xpath(
                    ".//entry[session/datum/@detail-select=$detail]/instance[@id='commcaresession']/@src",
                    detail=detail.get("id"),
                )
                write_evidence("lookup-worker-opening-instances", {"session": declarations})
            blobs = Blobs()
            result = observe.app(
                served, blobs, label="lookup-opening-session", archive=archive,
                case_lookup_returns=[{"primary": "Juniper"}],
            )
            installed = blobs.get_json(result["answer"])
    assert installed["install"] == "Installed", installed
    write_evidence("lookup-worker-opening-walks", installed["walks"])
    raised = [walk["raised"] for walk in installed["walks"].values() if "raised" in walk]
    if not list_reads_worker:
        assert not declarations
        assert raised and all("commcaresession" in error["message"] for error in raised), raised
        return
    assert declarations and set(declarations) == {"jr://instance/session"}
    assert not raised, raised
    [sent] = [
        reply["sent"]
        for walk in installed["walks"].values()
        for step in walk.get("steps", [])
        for reply in (step.get("list") or {}).get("lookupReturns", [])
    ]
    assert sent == {"worker": database.username}


@pytest.mark.parametrize("heading", ["ordinary", "generated", "session-column"])
def test_nova_archive_and_hq_release_send_extras_and_search_text(hq, android_documents, heading):
    """Both archives open the list, send the worker's values and search by the typed text. On
    ``session-column`` a registration is the menu's first form, so only the hidden column Nova writes loads
    the worker's session on the follow-up's route; its blank field matches no search text."""
    from proof.android.test_form_reads import _served
    from proof.observe.served import local_archive

    case = "targeted-case-list-device-lookup"
    document = android_documents[{
        "ordinary": case, "generated": f"{case}-wording", "session-column": f"{case}-session-column",
    }[heading]]
    expected_heading = "Match score" if heading == "generated" else "Confidence"
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    commands = [
        {"automatic": True, "primary": " Cedar ", "inspectIcon": True},
        {"primary": None, "named": {"first": "Juniper", "second": "Cedar"}},
        {"primary": "none-matches"},
        {"identify": "lookup-juniper", "inspectScores": True},
    ]
    with _served(document, database=database) as (served, released):
        blobs = Blobs()
        assert document.local_ccz is not None
        local = local_archive(document.local_ccz, served.app_id)
        for label, archive in (("hq", released), ("local", local)):
            with ZipFile(BytesIO(archive)) as build:
                suite = etree.fromstring(build.read("suite.xml"))
            [detail] = suite.xpath(".//detail[lookup/extra[@key='worker_name']]")
            generated = detail.xpath("./field/template/text/xpath/variable/xpath/@function")
            declarations = suite.xpath(
                ".//entry[session/datum/@detail-select=$detail]/instance[@id='commcaresession']/@src",
                detail=detail.get("id"),
            )
            write_evidence(f"nova-case-list-lookup-{heading}-{label}-session", {
                "fields": generated, "session": declarations,
            })
            assert (NOVA_SESSION_COLUMN in generated) == (heading == "session-column"), (label, generated)
            assert declarations and set(declarations) == {"jr://instance/session"}, (label, declarations)
            answer = observe.app(served, blobs, label=label, archive=archive, case_lookup_returns=commands)
            installed = blobs.get_json(answer["answer"])
            write_evidence(f"nova-case-list-lookup-{label}-walk", installed)
            assert installed["install"] == "Installed", installed
            observations = [
                step["list"]["lookupReturns"]
                for walk in installed["walks"].values()
                for step in walk.get("steps", [])
                if isinstance(step.get("list"), dict) and "lookupReturns" in step["list"]
            ]
            assert len(observations) == 1, (label, blobs.get_json(answer["hq"]), installed["walks"].keys())
            (results,) = observations
            assert results[0]["iconCenterARGB"] == "ff49a274"  # The uploaded PNG’s one pixel.
            assert results[0]["lookupName"] == "Find a visit"
            assert results[0]["toolbarTitle"] == "Scan Barcode"
            assert [result["after"] for result in results] == [["Cedar"], ["Juniper"], [], ["Juniper"]]
            assert [result["searchText"] for result in results[:3]] == ["Cedar", "Juniper", "none-matches"]
            assert results[3]["isIdentification"]
            assert expected_heading in _view_texts(results[3]["scoreHeader"])
            assert _view_texts(results[3]["scoreRows"]) == ["Juniper", "★★★★★"]
            assert all(result["action"] == ACTION for result in results)
            assert all(result["sent"] == {
                "visit_mode": "followup", "visit_limit": "3",
                "worker_name": database.username, "worker_id": database.user_id,
            } for result in results)
            write_evidence(f"nova-case-list-lookup-{heading}-{label}", results)


def test_nova_archives_keep_the_integer_sum_in_both_worker_modes(hq, android_documents):
    from proof.android.test_form_reads import _served
    from proof.observe.served import local_archive

    document = android_documents["targeted-case-list-device-lookup-sum"]
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    with _served(document, database=database) as (served, released):
        assert document.local_ccz is not None
        local = local_archive(document.local_ccz, served.app_id)
        for publisher, archive in (("hq", released), ("local", local)):
            with ZipFile(BytesIO(archive)) as product:
                suite = etree.fromstring(product.read("suite.xml"))
            assert suite.xpath(".//lookup/extra[@key='visit_limit']/@value") == ["1 + 2"]
            assert suite.xpath(".//lookup/extra[@key='compact_limit']/@value") == ["1+2"]
            for mode, legacy, expected in (("ordinary", False, "3"), ("legacy", True, "1 + 2")):
                label = f"nova-sum-{publisher}-{mode}"
                blobs = Blobs()
                record = observe.app(
                    served, blobs, label=label, archive=archive, case_lookup_legacy_mode=legacy,
                    case_lookup_returns=[{"primary": " Juniper "}],
                )
                installed = blobs.get_json(record["answer"])
                write_evidence(label, installed)
                assert installed["install"] == "Installed", installed
                assert installed["signIn"].startswith("Success("), installed
                assert not any("raised" in walk for walk in installed["walks"].values()), installed
                replies = [
                    reply for walk in installed["walks"].values() for step in walk.get("steps", [])
                    for reply in (step.get("list") or {}).get("lookupReturns", [])
                ]
                assert replies and all(reply["sent"]["visit_limit"] == expected for reply in replies), replies
                assert all(reply["sent"]["compact_limit"] == ("1+2" if legacy else "3")
                           for reply in replies), replies
                assert all(reply["after"] == ["Juniper"] for reply in replies), replies


def test_nova_lookup_result_filters_both_archives_by_the_same_case_property(hq, android_documents):
    from proof.android.test_form_reads import _served
    from proof.observe.served import local_archive

    document = android_documents["targeted-case-list-device-lookup-property"]
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(
            _case("lookup-cedar", "Cedar"),
            replace(_case("lookup-juniper", "Juniper"), properties=(("scan_id", "card-41"),)),
            replace(_case("lookup-oak", "Oak"), properties=(("scan_id", "card-41"),)),
            replace(_case("lookup-elm", "Elm"), case_type="other", properties=(("scan_id", "card-41"),)),
        ),
    )
    with _served(document, database=database) as (served, released):
        assert document.local_ccz is not None
        local = local_archive(document.local_ccz, served.app_id)
        for carrier, archive in (("hq", released), ("local", local)):
            blobs = Blobs()
            record = observe.app(
                served,
                blobs,
                label=carrier,
                archive=archive,
                case_lookup_returns=[
                    {"automatic": True, "identifyKeys": ["card-41"], "inspectScores": True},
                    {"identifyKeys": ["lookup-juniper"]},
                ],
            )
            installed = blobs.get_json(record["answer"])
            assert installed["install"] == "Installed", installed
            (observations,) = [
                step["list"]["lookupReturns"]
                for walk in installed["walks"].values()
                for step in walk.get("steps", [])
                if "lookupReturns" in (step.get("list") or {})
            ]
            write_evidence(f"nova-case-property-lookup-{carrier}", observations)
            property_reply, id_reply = observations
            assert sorted(property_reply["after"]) == ["Juniper", "Oak"]
            assert "Confidence" in _view_texts(property_reply["scoreHeader"])
            assert sorted(_view_texts(property_reply["scoreRows"])) == ["Juniper", "Oak", "★★★★★", "★★★★★"]
            assert id_reply["after"] == []


def test_lookup_count_comes_from_the_selected_native_frame(hq, android_documents):
    """A completed form receives the selection step's unique response keys, including keys absent from restore."""
    from lxml import etree

    from proof.android.test_form_reads import _app, _child, _completed_walk, _served
    from proof.observe.served import local_archive

    document = android_documents["targeted-case-list-device-lookup-count"]
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    controls = [
        ("ordinary", [], "lookup-cedar", None),
        ("missing-handler", [{"missingHandler": True}], "lookup-cedar", None),
        ("cancelled", [{"primary": "Juniper", "cancel": True}], "lookup-cedar", None),
        ("text-only", [{"primary": "Cedar"}], "lookup-cedar", None),
        ("empty-identification", [{"identifyKeys": []}, {"primary": "Cedar"}], "lookup-cedar", "0"),
        ("one-key", [{"identifyKeys": ["lookup-juniper"]}], "lookup-juniper", "1"),
        ("one-match-two-keys", [{"identifyKeys": ["lookup-juniper", "outside", "lookup-juniper"]}],
         "lookup-juniper", "2"),
    ]
    with _served(document, database=database) as (served, released):
        assert document.local_ccz is not None
        local = local_archive(document.local_ccz, served.app_id)
        for carrier, archive in (("hq", released), ("local", local)):
            seen = {}
            for label, commands, chosen, count in controls:
                answer, sent = _app(
                    served, archive, f"{carrier}-{label}", commands=["m0-f0"],
                    case_lookup_returns=commands, questions={"/data/note": "checked"},
                )
                assert answer["install"] == "Installed", answer
                _completed_walk(answer, "m0-f0")
                (instance,) = sent
                root = etree.fromstring(instance, etree.XMLParser(resolve_entities=False, no_network=True))
                native_list, = [step["list"] for step in answer["walks"]["m0-f0"]["steps"] if "lookupReturns" in step.get("list", {})]
                assert native_list["chose"] == chosen, (carrier, label, native_list)
                value = _child(root, "lookup_count").text
                assert value == count, (carrier, label, value, native_list)
                seen[label] = {"chosen": chosen, "count": value, "results": native_list["lookupReturns"]}
            write_evidence(f"native-companion-lookup-count-{carrier}", seen)


@pytest.mark.parametrize(("headings", "visible"), [
    pytest.param({"en": "Match"}, {"en": "Match"}, id="named-heading"),
    pytest.param({"en": ""}, {"en": None}, id="blank-heading"),
    pytest.param(
        {"en": " ", "fr": "Confiance", "es": ""},
        {"en": None, "fr": "Confiance", "es": "Confiance"},
        id="explicit-blank-beside-localized-fallback",
    ),
])
def test_hq_lookup_matches_a_computed_case_key(hq, editor_driver, headings, visible):
    """The same app evaluates an editable calculation on every eligible Android row."""
    from copy import deepcopy

    from corehq import privileges
    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_installation_profiles import profile_payload
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.variants.questions import _edit

    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(
            _case("lookup-cedar", "Cedar"),
            replace(_case("lookup-juniper", "Juniper"), properties=(("scan_id", "card-41"),)),
            replace(_case("lookup-oak", "Oak"), properties=(("scan_id", "probe-41"),)),
            replace(_case("lookup-elm", "Elm"), case_type="other", properties=(("scan_id", "card-41"),)),
        ),
    )
    expression = "concat('id:', substring-after(scan_id, '-'))"
    extras = [
        {"key": "force_xpath_parsing", "value": "'yes'"},
        {"key": "mode", "value": "properties/mode"},
        {"key": "force_xpath_parsing", "value": "yes"},
        {"key": "mode", "value": "3  *  4"},
        {"key": "tag", "value": "concat( 'visit-', substr('north', 0, 2) )"},
        {"key": "region", "value": "North district"},
    ]
    profiled = len(headings) > 1
    configuration = replace(CONFIGURATION, privileges=CONFIGURATION.privileges | {"BUILD_PROFILES"})
    with hq_check(configuration) as (state, _):
        app_id, menu_id = _lookup_case_list(
            state, editor_driver, extras=extras, result_heading=headings["en"], result_template=expression,
        )
        author = Authoring(state, {}, "hq-case-lists", operation=state.operation)
        if profiled:
            ops.set_json(author, app_id, "/langs", list(headings))
            ops.set_json(author, app_id, "/build_langs", list(headings))
            ops.set_json(author, app_id, "/modules/0/case_details/short/lookup_field_header", headings)

            def add_spanish(source):
                root = etree.fromstring(source.encode())
                [english] = root.xpath("//*[local-name()='translation' and @lang='en']")
                spanish = deepcopy(english)
                spanish.set("lang", "es")
                spanish.attrib.pop("default", None)
                english.getparent().append(spanish)
                return etree.tostring(root, encoding="unicode")

            for mi, module in enumerate(operations.held_app(state, app_id).modules):
                for fi, _ in enumerate(module.forms):
                    _edit(author, app_id, "add a Spanish form translation", add_spanish, menu=mi, form=fi)
            ops.set_json(author, app_id, "/build_profiles", {
                "spanish": profile_payload("Spanish installation", ["es"]),
            })

        def save():
            saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused
            return operations.held_app(state, app_id).get_module_by_unique_id(menu_id).case_details.short

        def observe_matches(tag, formula, matching_key, nonmatching_key, *, spanish=False):
            expected = {"es": None} if spanish else visible
            default = "es" if spanish else "en"
            if spanish:
                tag += "-spanish-profile"
            with formplayer.serve(state, None, app_id, database=database, label=tag) as served:
                archive = observe.release_archive(served, profile_key="spanish" if spanish else None)
                with ZipFile(BytesIO(archive)) as build:
                    suite = etree.fromstring(build.read("suite.xml"))
                    assert suite.xpath(".//lookup/field/template/text/xpath/@function") == [formula]
                    assert [dict(row.attrib) for row in suite.findall(".//lookup/extra")] == extras
                blobs = Blobs()
                record = observe.app(
                    served, blobs, archive=archive, label=tag, case_lookup_legacy_mode=True,
                    installation_languages=("es",) if spanish else None,
                    case_lookup_for_every_language=True,
                    case_lookup_returns=[
                        {"identifyKeys": [matching_key], "inspectScores": True},
                        {"identifyKeys": [nonmatching_key]},
                    ],
                )
                installed = blobs.get_json(record["answer"])
            write_evidence(tag, installed)
            assert installed["install"] == "Installed", installed
            assert installed["signIn"].startswith("Success("), installed
            assert not any("raised" in walk for walk in installed["walks"].values()), installed
            by_language = {}
            for walk_id, walk in installed["walks"].items():
                language = walk_id.split("/", 1)[0].removeprefix("@language:") if walk_id.startswith(
                    "@language:",
                ) else default
                for step in walk.get("steps", []):
                    if "lookupReturns" in (step.get("list") or {}):
                        by_language.setdefault(language, []).append(step["list"]["lookupReturns"])
            assert by_language.keys() == expected.keys()
            for language, heading in expected.items():
                [observations] = by_language[language]
                computed, original = observations
                assert computed["sent"] == {"mode": "12", "tag": "visit-no"}
                assert sorted(computed["after"]) == ["Juniper", "Oak"]
                shown = [text for text in _view_texts(computed["scoreHeader"]) if text.strip()]
                assert ("Match" in shown) == (heading == "Match"), shown
                assert ("Confiance" in shown) == (heading == "Confiance"), shown
                assert sorted(_view_texts(computed["scoreRows"])) == ["Juniper", "Oak", "★★★★★", "★★★★★"]
                assert original["after"] == []

        stored = save()
        assert stored.lookup_field_template == expression and stored.lookup_extras == extras
        assert stored.lookup_field_header == headings
        observe_matches("computed-lookup-key-hq-authored", expression, "id:41", "card-41")
        if profiled:
            observe_matches("computed-lookup-key-hq-authored", expression, "id:41", "card-41", spanish=True)
        original_identities = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                               for menu in operations.held_app(state, app_id).modules]
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("computed-lookup-key-api"):
                credential = operations.seed_api_user(state, READER, mobile_access=True)

            def read(tag, **options):
                answers = retain.app_reads(author, app_id, credential)
                tables, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, tables, media, registry.base("hq-case-lists"), claims="full")
                (read,) = retain.run_bundle([{
                    "id": tag, "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}],
                    **options,
                }])
                assert read["kind"] == "read", read.get("findings")
                doc = read["held"][0]["found"]
                return {key: value for key, value in doc.items() if key not in {"fieldParent", "refIndex"}}, read

            doc, _ = read("computed-lookup-key-source")
            module_uuid = doc["moduleOrder"][0]
            lookup = doc["modules"][module_uuid]["caseListConfig"]["deviceLookup"]
            assert lookup["resultHeading"] == headings["en"]
            formula = lookup["resultFormula"]
            first, *rest = formula["parts"]
            assert first == {"kind": "term", "term": {"kind": "literal", "value": "id:"}}
            edited = {**formula, "parts": [{**first, "term": {**first["term"], "value": "visit:"}}, *rest]}
            _, published = read("computed-lookup-key-edit", emitApplication={
                "appId": app_id, "domain": state.domain,
                "mutations": [{
                    "kind": "setCaseListMeta", "uuid": module_uuid,
                    "patch": {"deviceLookup": {**lookup, "resultFormula": edited}},
                }],
            })
            application = published["application"]
            with author.step("computed-lookup-key-publish"):
                received = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert received.status == 200 and received.response["success"], received
            assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(state, app_id).modules] == original_identities
            stored = save()
            assert stored.lookup_extras == extras, stored.lookup_extras
            assert stored.lookup_field_header == headings
            emitted = stored.lookup_field_template
            assert "visit:" in emitted and "scan_id" in emitted
            observe_matches("computed-lookup-key-nova-republished", emitted, "visit:41", "id:41")
            if profiled:
                observe_matches("computed-lookup-key-nova-republished", emitted, "visit:41", "id:41", spanish=True)
            baseline, _ = read("computed-lookup-key-published")
            updated_headings = {**stored.lookup_field_header, "en": "Score"}
            ops.set_json(author, app_id, "/modules/0/case_details/short/lookup_field_header", updated_headings)
            assert save().lookup_field_header == updated_headings
            _, changed = read("computed-lookup-key-later-edit", expected=baseline, reviewChanges=True)
            assert changed["review"]["kind"] == "changes", changed["review"]
            target = changed["review"]["target"]
            reviewed = target["modules"][target["moduleOrder"][0]]["caseListConfig"]["deviceLookup"]
            assert reviewed["resultHeading"] == "Score"
            assert reviewed["resultFormula"] == edited


@pytest.mark.parametrize(("extras", "expected"), [
    (
        [{"key": "region", "value": "North district"}, {"key": "mode", "value": "'visit'"}],
        {"region": "North district", "mode": "'visit'"},
    ),
    (
        [{"key": "mode", "value": "'first'"}, {"key": "mode", "value": "'last'"}],
        {"mode": "'last'"},
    ),
    (
        [{"key": "force_xpath_parsing", "value": "yes"}, {"key": "mode", "value": "3 * 4"}],
        {"mode": "12"},
    ),
    (
        [{"key": "force_xpath_parsing", "value": "yes"}, {"key": "mode", "value": "3 * 4"},
         {"key": "force_xpath_parsing", "value": "'yes'"}],
        {"mode": "3 * 4"},
    ),
    (
        [{"key": "", "value": "'unnamed'"}, {"key": "mode", "value": "'named'"}],
        {"": "'unnamed'", "mode": "'named'"},
    ),
], ids=["active-legacy-text", "duplicate-extra", "leading-control", "duplicate-control", "empty-key"])
def test_case_list_lookup_keeps_physical_rows_and_uses_the_last_value_by_key(
    hq, editor_driver, extras, expected,
):
    from proof.editors import pages
    from proof.hq import operations

    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, menu = _lookup_case_list(state, editor_driver, extras=extras)
        reopened = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused
        detail = operations.held_app(state, app_id).modules[0].case_details.short
        assert detail.lookup_extras == extras
        with formplayer.serve(state, None, app_id, database=database, label="lookup-ordered-extras") as served:
            blobs = Blobs()
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as build:
                suite = etree.fromstring(build.read("suite.xml"))
                assert [dict(row.attrib) for row in suite.findall(".//lookup/extra")] == extras
            result = observe.app(
                served, blobs, archive=archive, label="lookup-ordered-extras",
                case_lookup_legacy_mode=True, case_lookup_returns=[{"primary": "Juniper"}],
            )
            installed = blobs.get_json(result["answer"])
    assert installed["install"] == "Installed", installed
    assert installed["signIn"].startswith("Success("), installed
    assert not any("raised" in walk for walk in installed["walks"].values()), installed
    (reply,) = [
        reply for walk in installed["walks"].values() for step in walk.get("steps", [])
        for reply in (step.get("list") or {}).get("lookupReturns", [])
    ]
    write_evidence("lookup-ordered-extras", {"extras": extras, "worker": reply})
    assert reply["action"] == ACTION and reply["sent"] == expected, reply
    assert reply["after"] == ["Juniper"]


@pytest.mark.parametrize("template", ["", " "], ids=["empty", "whitespace"])
@pytest.mark.parametrize("heading", ["Match", ""], ids=["named-heading", "blank-heading"])
def test_hq_preserves_or_replaces_a_cleared_lookup_mapping(hq, editor_driver, template, heading):
    """Observe the saved blank lookup mapping separately from HQ’s reopened default."""
    import json
    from dataclasses import replace
    from urllib.parse import parse_qsl

    from django.urls import reverse

    from proof.editors import pages, vellum
    from proof.editors.hq import HQAnswers, editor_build
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import case_lists

    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (),
        (_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, menu = _lookup_case_list(state, editor_driver, result_heading=heading)
        base = replace(case_lists.BASE, configuration=CONFIGURATION)
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        ops.set_json(author, app_id, "/modules/0/case_details/short/sort_elements", [{
            "doc_type": "SortElement", "field": "name", "type": "plain", "direction": "descending",
            "blanks": "first", "display": {"en": ""}, "sort_calculation": "",
        }])
        page = pages.CASE_LIST
        path = reverse(page.view, args=[state.domain, app_id, menu])
        save_path = reverse(page.save, args=[state.domain, app_id, menu])
        action, selector = page.arm
        editor_build()

        def clear_mapping():
            answers = HQAnswers(state)
            run = editor_driver.run([
                {"goto": path},
                {"until": "pages/ready", "arg": {"bar": page.bar}},
                {"settle": True},
                {"eval": """value => {
                    const input = document.querySelector('input[data-bind="value: lookup_field_template"]');
                    const before = input.value;
                    input.value = value;
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                    return before;
                }""", "arg": template},
                {"until": "pages/armed", "arg": {"action": action, "selector": selector, "bar": page.bar}},
                {"click": f"{page.bar} > .btn:not(.disabled)"},
                {"awaitRequest": {"method": "POST", "pathname": save_path}},
                {"until": "pages/saved", "arg": page.bar},
                {"settle": True},
            ], answer=answers)
            answers.check()
            assert not run["pageErrors"] and run["outcomes"][3]["value"] == "@case_id", run
            (posted,) = [ex for ex in answers.exchanges if ex.method == "POST" and ex.path == save_path]
            assert posted.status == 200
            fields = dict(parse_qsl(posted.body.decode("utf-8"), keep_blank_values=True))
            assert json.loads(fields["case_list_lookup"])["lookup_field_template"] == template

        def observe_mapping(stage, expected):
            detail = operations.held_app(state, app_id).modules[0].case_details.short
            raw = detail.lookup_field_template
            assert raw == expected
            assert detail.lookup_field_header == {"en": heading}
            with formplayer.serve(state, None, app_id, database=database, label=stage) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as build:
                    suite = etree.fromstring(build.read("suite.xml"))
                    [field] = suite.findall(".//lookup/field")
                blobs = Blobs()
                record = observe.app(
                    served, blobs, archive=archive, label=stage,
                    case_lookup_returns=[{"identify": "lookup-juniper"}, {"identify": ""}],
                )
                installed = blobs.get_json(record["answer"])
            write_evidence(f"lookup-mapping-{'empty' if template == '' else 'whitespace'}-{stage}", {
                "stored_template": raw, "built_field": etree.tostring(field, encoding="unicode"),
                "android": installed,
            })
            if raw == " ":
                assert installed["install"] == "InvalidResource", installed
            else:
                assert installed["install"] == "Installed", installed
                assert installed["signIn"].startswith("Success("), installed
                assert not any("raised" in walk for walk in installed["walks"].values()), installed
                (replies,) = [
                    step["list"]["lookupReturns"] for walk in installed["walks"].values()
                    for step in walk.get("steps", []) if "lookupReturns" in step.get("list", {})
                ]
                assert len(replies) == 2
                if raw == "@case_id":
                    assert [reply["after"] for reply in replies] == [["Juniper"], []]
                else:
                    xpath = field.find("template/text/xpath")
                    if raw is None:
                        assert xpath is None
                    else:
                        assert xpath.get("function") == "''"
                    assert replies[0]["before"] == ["Juniper", "Cedar"]
                    assert replies[0]["after"] == []
                    assert replies[1]["after"] == replies[0]["before"]

        def save_case_list():
            saved = pages.fresh_section_save(editor_driver, state, page, app_id, menu)
            assert saved.save and saved.save.status == 200 and not saved.refused

        clear_mapping()
        observe_mapping("cleared", template or None)
        save_case_list()
        observe_mapping("reopened", template or "@case_id")
        if template == "":
            clear_mapping()
            form = operations.held_app(state, app_id).modules[0].forms[0]
            edited = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id, edit={
                "way": "add-questions", "questions": [{"type": "Text", "id": "visit_note", "label": "Visit note"}],
            })
            assert edited.loaded and edited.saved and not edited.page_errors, edited
            review_hq = republish_linked_form(
                author, base, app_id, 0, 0, "/data/visit_note", "empty-lookup-mapping",
                capture_source=lambda source: write_evidence(
                    "empty-lookup-reader-source" if heading else "empty-lookup-blank-heading-reader-source", source,
                ),
            )
            save_case_list()
            observe_mapping("nova-published-and-reopened", "''")
            review_hq()


def test_android_uses_the_first_present_response_key_verbatim(hq, editor_driver):
    from proof.editors import pages
    from proof.hq import operations

    repeated = " first key "
    names = [repeated, "other", repeated, "final"]
    responses = [{"key": name} for name in names]
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(_case("lookup-cedar", "Cedar"), _case("lookup-juniper", "Juniper")),
    )
    with hq_check(CONFIGURATION) as (state, _):
        app_id, menu = _lookup_case_list(state, editor_driver, responses=responses)
        reopened = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused
        detail = operations.held_app(state, app_id).modules[0].case_details.short
        assert detail.lookup_responses == responses
        with formplayer.serve(state, None, app_id, database=database, label="lookup-raw-response-keys") as served:
            blobs = Blobs()
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as build:
                suite = etree.fromstring(build.read("suite.xml"))
                assert suite.xpath(".//lookup/response/@key") == names
            result = observe.app(
                served, blobs, archive=archive, label="lookup-raw-response-keys",
                case_lookup_returns=[
                    {"primary": None, "named": {repeated: "Juniper", "other": "Cedar"}},
                    {"primary": None, "named": {repeated.strip(): "Juniper", "other": "Cedar"}},
                ],
            )
            installed = blobs.get_json(result["answer"])
    assert installed["install"] == "Installed", installed
    assert installed["signIn"].startswith("Success("), installed
    assert not any("raised" in walk for walk in installed["walks"].values()), installed
    direct, fallback = [
        reply for walk in installed["walks"].values() for step in walk.get("steps", [])
        for reply in (step.get("list") or {}).get("lookupReturns", [])
    ]
    write_evidence("lookup-raw-response-keys", {"names": names, "direct": direct, "fallback": fallback})
    assert (direct["searchText"], direct["after"]) == ("Juniper", ["Juniper"])
    assert (fallback["searchText"], fallback["after"]) == ("Cedar", ["Cedar"])


def test_hq_custom_tile_filters_by_the_saved_lookup_key(hq, editor_driver):
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring

    configuration = Configuration(
        privileges={"CLOUDCARE"},
        flags={"CASE_LIST_LOOKUP", "CASE_LIST_TILE", "CASE_LIST_TILE_CUSTOM"},
    )
    database = casedata.CaseDatabase(
        user_id=casedata.USER_ID,
        username=casedata.USERNAME,
        user_data=(),
        cases=(
            replace(_case("lookup-cedar", "Cedar"), properties=(("scan_id", "card-22"),)),
            replace(_case("lookup-juniper", "Juniper"), properties=(("scan_id", "card-41"),)),
        ),
    )
    with hq_check(configuration) as (state, _):
        app_id, menu = _lookup_case_list(state, editor_driver, result_template="scan_id")
        author = Authoring(state, {}, "case-list-tile-callout", operation=state.operation)
        ops.set_json(author, app_id, "/modules/0/case_details/short/case_tile_template", "custom")
        for key, value in (("grid_x", 0), ("grid_y", 0), ("width", 2), ("height", 1)):
            ops.set_json(author, app_id, f"/modules/0/case_details/short/columns/0/{key}", value)
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        held = operations.held_app(state, app_id).get_module_by_unique_id(menu).case_details.short
        assert held.case_tile_template == "custom"
        assert held.lookup_display_results and held.lookup_field_template == "scan_id"
        forms = [(form.unique_id, form.xmlns) for form in
                 operations.held_app(state, app_id).get_module_by_unique_id(menu).forms]
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("tile-lookup-api"):
                credential = operations.seed_api_user(state, "tile-lookup-reader", mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, tables, media, registry.base("hq-case-lists"), claims="full")
            (imported,) = retain.run_bundle([{
                "id": "tile-lookup-source", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert imported["kind"] == "read", imported.get("findings")
            doc = imported["held"][0]["found"]
            module_uuid = doc["moduleOrder"][0]
            config = doc["modules"][module_uuid]["caseListConfig"]
            assert "tile" in config and not config["tile"].get("namedSlots")
            lookup = config["deviceLookup"]
            assert lookup["resultProperty"] == "scan_id"
            (updated,) = retain.run_bundle([{
                "id": "tile-lookup-edit", "mode": "first-read", "input": source,
                "emitApplication": {
                    "appId": app_id, "domain": state.domain,
                    "mutations": [{
                        "kind": "setCaseListMeta", "uuid": module_uuid,
                        "patch": {"deviceLookup": {**lookup, "resultHeading": "Verification"}},
                    }],
                },
            }])
            assert updated["kind"] == "read", updated.get("findings")
            application = updated["application"]
            with author.step("tile-lookup-publish"):
                received = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert received.status == 200 and received.response["success"], received
            saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu)
            assert saved.save and saved.save.status == 200 and not saved.refused
            updated_menu = operations.held_app(state, app_id).get_module_by_unique_id(menu)
            assert [(form.unique_id, form.xmlns) for form in updated_menu.forms] == forms
            assert updated_menu.case_details.short.case_tile_template == "custom"
            assert updated_menu.case_details.short.lookup_field_header == {"en": "Verification"}
        with formplayer.serve(state, None, app_id, database=database, label="tile-lookup-result") as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as build:
                suite = etree.fromstring(build.read("suite.xml"))
                assert suite.xpath(".//lookup/field/template/text/xpath/@function") == ["scan_id"]
                assert suite.xpath(".//lookup/../field/style/grid/@grid-x"), "The build has no tile field"
            blobs = Blobs()
            record = observe.app(
                served, blobs, archive=archive, label="tile-lookup-result",
                case_lookup_returns=[
                    {"identifyKeys": ["card-41"], "inspectScores": True},
                    {"identifyKeys": ["lookup-juniper"]},
                ],
            )
            held = blobs.get_json(record["answer"])
    assert held["install"] == "Installed", held
    assert held["signIn"].startswith("Success("), held
    assert not any("raised" in walk for walk in held["walks"].values()), held
    matches, does_not_match = [
        reply for walk in held["walks"].values() for step in walk.get("steps", [])
        for reply in (step.get("list") or {}).get("lookupReturns", [])
    ]
    assert set(matches["before"]) == {"Cedar", "Juniper"}
    assert matches["after"] == ["Juniper"] and does_not_match["after"] == []
    assert "Verification" not in _view_texts(matches.get("scoreHeader") or {})
    write_evidence("hq-custom-tile-lookup-key", {"matching": matches, "nonmatching": does_not_match})


@pytest.mark.parametrize("advanced", [False, True], ids=["basic", "advanced"])
@pytest.mark.parametrize("lookup_reads_prior", [False, True], ids=["form", "child-lookup"])
def test_parent_and_child_companions_supply_an_ordered_sequence_of_counts(hq, editor_driver, advanced, lookup_reads_prior):
    """Each actual selector contributes only when it holds an identification result."""
    import json

    from corehq import privileges
    from corehq.apps.app_manager.models import CaseIndex, LoadUpdateAction
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.android.test_form_reads import _app, _child, _completed_walk
    from proof.editors import pages
    from proof.editors.test_case_list_lookup_page import LOOKUP
    from proof.editors.test_hq_own_registration_alert import _hq
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages, lookups
    from proof.matrix.bases.hq_advanced import new_advanced_module

    parent = _case("companion-parent", "Cedar")
    child = replace(_case("companion-child", "Juniper"), case_type="member",
                    indices=(("parent", parent.case_type, parent.case_id, "child"),))
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (parent, child))
    path = "instance('commcaresession')/session/data/fingerprintquery"
    expression = (
        f"concat(count({path}), ':', if(count({path}) >= 1, string({path}[1]), '-'),"
        f" ':', if(count({path}) >= 2, string({path}[2]), '-'))"
    )

    def source(name):
        form = XFormBuilder(name)
        form.new_question("report", None, None, calculate=expression)
        form.new_question("note", "Visit note", "string")
        form.new_question("unmatched_position", None, None, calculate=(
            f"if(count({path}) > 0, string({path}[2]), '-')"
        ))
        form.new_question("matching_results", None, None, calculate=f"count({path}[number(.) >= 2])")
        form.new_question("one_result", None, None, calculate=(
            f"if(count({path}) > 0 and count({path}) < 2, string({path}), '-')"
        ))
        lookups.declare_instance(form, "commcaresession", "jr://instance/session")
        return form.tostring(xml_declaration=True).decode()

    def observe_counts(state, app_id, tag, prefix=""):
        with formplayer.serve(state, None, app_id, database=database, label=tag) as served:
            archive = observe.release_archive(served)
            with ZipFile(BytesIO(archive)) as files:
                suite = etree.fromstring(files.read("suite.xml"))
            [parent_detail, child_detail] = suite.xpath(".//detail[lookup]/@id")
            results = {}
            for label, use_parent, use_child, expected in (
                ("neither", False, False, "0:-:-"),
                ("parent", True, False, "1:2:-"),
                ("child", False, True, "1:1:-"),
                ("both", True, True, "2:2:1"),
            ):
                instructions = {}
                if use_parent:
                    instructions[parent_detail] = [{"identifyKeys": [parent.case_id, "unlisted"]}]
                if use_child:
                    key = f"{child.case_id}-{int(use_parent)}" if lookup_reads_prior else child.case_id
                    instructions[child_detail] = [{"identifyKeys": [key]}]
                installed, sent = _app(
                    served, archive, f"{tag}-{label}", commands=["m1-f0"],
                    case_lookup_returns_by_detail=instructions, questions={"/data/note": "Checked"},
                )
                assert installed["install"] == "Installed", installed
                _completed_walk(installed, "m1-f0")
                [submission] = sent
                document = etree.fromstring(submission)
                report = _child(document, "report").text
                optional = _child(document, "unmatched_position").text
                matching = _child(document, "matching_results").text
                single = _child(document, "one_result").text
                assert report == prefix + expected, installed["walks"]
                assert optional == {"neither": "-", "parent": None, "child": None, "both": "1"}[label]
                assert matching == ("1" if use_parent else "0"), matching
                assert single == {"neither": "-", "parent": "2", "child": "1", "both": "-"}[label], single
                results[label] = {
                    "report": report, "unmatchedPosition": optional, "matching": matching, "single": single,
                }
                if use_child and lookup_reads_prior:
                    (reply,) = [
                        item for step in installed["walks"]["m1-f0"].get("steps", [])
                        for item in (step.get("list") or {}).get("lookupReturns", [])
                        if "prior_steps" in item.get("sent", {})
                    ]
                    assert reply["sent"]["prior_steps"] == str(int(use_parent))
                    assert reply["sent"]["prior_size"] == ("2" if use_parent else "0")
                    assert reply["after"] == ["Juniper"]
                    results[label]["childLookup"] = reply
        return results

    with hq_check(CONFIGURATION) as (state, _):
        app_id, parent_menu_id = _lookup_case_list(state, editor_driver)
        author = Authoring(state, {}, registry.base("hq-case-lists").id, operation=state.operation, driver=editor_driver)
        if advanced:
            def loads(app):
                menu = app.get_module(1)
                menu.case_type = "member"
                menu.get_form(0).actions.load_update_cases = [
                    LoadUpdateAction(case_type="visit", case_tag="load_visit0", details_module=parent_menu_id),
                    LoadUpdateAction(case_type="member", case_tag="load_member1", details_module=menu.unique_id,
                                     case_index=CaseIndex(tag="load_visit0", reference_id="parent", relationship="child")),
                ]
            new_advanced_module(author, app_id, "Visit members")
            _pages.change_app_model(author, app_id, "choose both records in an advanced form", loads)
        else:
            _pages.new_case_module(author, app_id, name="Visit members", case_type="member")
            _pages.delete_form(author, app_id, 1, 0)
        child_menu = operations.held_app(state, app_id).get_module(1)
        columns = [{"header": {"en": "Name"}, "model": "case", "field": "name", "format": "plain"}]
        child_lookup = {**LOOKUP, "lookup_name": "Find a member"}
        if lookup_reads_prior:
            child_lookup["lookup_extras"] = [
                {"key": "prior_steps", "value": f"count({path})"},
                {"key": "prior_size", "value": f"if(count({path}) > 0, number({path}[1]), 0)"},
            ]
            child_lookup["lookup_field_template"] = f"concat(@case_id, '-', count({path}))"
        _hq(state, "edit_module_detail_screens", app_id, child_menu.unique_id, data=[
            ("type", json.dumps("case")),
            ("multi_select", json.dumps(False)),
            ("auto_select", json.dumps(False)),
            ("short", json.dumps(columns)),
            ("case_list_lookup", json.dumps(child_lookup)),
        ])
        if not advanced:
            ops.set_json(author, app_id, "/modules/1/parent_select", {
                "active": True, "module_id": parent_menu_id, "relationship": "parent", "doc_type": "ParentSelect",
            })
        ops.upload_form_source(author, app_id, 1, 0, source, "companion-sequence-source")
        reopened = ops.builder_save(author, app_id, 1, 0)
        assert not reopened.question_errors(), reopened.question_errors()
        assert "fingerprintquery" in reopened.stored_source
        for module_id in (parent_menu_id, child_menu.unique_id):
            saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module_id)
            assert saved.save and saved.save.status == 200 and not saved.refused
        results = {"source": observe_counts(state, app_id, "lookup-counts-hq-authored")}
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("lookup-counts-api"):
                credential = operations.seed_api_user(state, "lookup-count-sequence@example.org", mobile_access=True)
            tables, media = retain.project_data_reads(author, app_id, credential)
            def read_source():
                answers = retain.app_reads(author, app_id, credential)
                return retain.reading_input(answers, tables, media, registry.base("hq-case-lists"), claims="full")

            reading = read_source()
            options = {
                "mode": "first-read", "input": reading,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            kind = "advanced" if advanced else "basic"
            write_evidence(f"child-lookup-reads-prior-{kind}-reader-source" if lookup_reads_prior else
                           "lookup-count-sequence-source", reading)
            [read] = retain.run_bundle([{"id": "lookup-count-sequence-source", **options}])
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            [report] = [field for field in doc["fields"].values() if field["id"] == "report"]
            assert report["kind"] == "hidden", report
            edit = {"kind": "concat", "parts": [
                {"kind": "term", "term": {"kind": "literal", "value": "Result "}},
                report["calculate"],
            ]}
            [updated] = retain.run_bundle([{
                "id": "lookup-count-sequence-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "updateField", "uuid": report["uuid"], "targetKind": "hidden",
                    "patch": {"calculate": edit},
                }]},
            }])
            assert updated["kind"] == "read", updated.get("findings")

            def identities():
                saved = operations.held_app(state, app_id)
                return [(module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
                        for module in saved.modules]

            before = identities()
            application = updated["application"]
            with author.step("lookup-count-sequence-publish"):
                saved = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert saved.status == 200 and saved.response["success"], saved
            reopened = ops.builder_save(author, app_id, 1, 0)
            assert not reopened.question_errors(), reopened.question_errors()
            assert identities() == before
            for module_id in (parent_menu_id, child_menu.unique_id):
                saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module_id)
                assert saved.save and saved.save.status == 200 and not saved.refused
            results["republished"] = observe_counts(state, app_id, "lookup-counts-nova-republished", "Result ")

            if lookup_reads_prior:
                from proof.editors import vellum

                def current(label, **extra):
                    (result,) = retain.run_bundle([{
                        **options, "id": label, "input": read_source(), **extra,
                    }])
                    assert result["kind"] == "read", result.get("findings")
                    return result

                saved = current("child-lookup-before-later-edit")["held"][0]["found"]
                expected = {key: value for key, value in saved.items() if key not in {"fieldParent", "refIndex"}}
                later_title = "Record the member visit"
                form_id = before[1][1][0][0]
                later = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id, edit={
                    "way": "builder-model", "path": "/data/note", "label": later_title,
                })
                assert later.loaded and later.saved and not later.page_errors, later
                review = current("child-lookup-later-edit", expected=expected, reviewChanges=True)["review"]
                assert review["kind"] == "changes", review
                target = review["target"]
                (note,) = [field for field in target["fields"].values() if field["id"] == "note"]
                assert note["label"] == {"parts": [{"kind": "text", "text": later_title}]}
                child_id = expected["moduleOrder"][1]
                assert (target["modules"][child_id]["caseListConfig"]["deviceLookup"]
                        == expected["modules"][child_id]["caseListConfig"]["deviceLookup"])
                assert identities() == before
                write_evidence(f"child-lookup-reads-prior-{kind}", {**results, "laterHqWording": later_title})
                return

            def one_source(name):
                form = XFormBuilder(name)
                form.new_question("report", None, None, calculate=f"if(count({path}) = 1, number({path}[1]), '')")
                form.new_question("note", "Visit note", "string")
                lookups.declare_instance(form, "commcaresession", "jr://instance/session")
                return form.tostring(xml_declaration=True).decode()

            for supplier, supplier_index, key in (
                ("parent", 0, parent.case_id), ("child", 1, child.case_id),
            ):
                def choose_lookup(app):
                    app.get_module_by_unique_id(parent_menu_id).case_details.short.lookup_enabled = supplier == "parent"
                    app.get_module_by_unique_id(child_menu.unique_id).case_details.short.lookup_enabled = supplier == "child"

                _pages.change_app_model(author, app_id, f"enable the {supplier} lookup alone", choose_lookup)
                ops.upload_form_source(author, app_id, 1, 0, one_source, f"companion-count-{supplier}-supplier")
                reopened = ops.builder_save(author, app_id, 1, 0)
                assert not reopened.question_errors()
                source = retain.reading_input(
                    retain.app_reads(author, app_id, credential), tables, media,
                    registry.base("hq-case-lists"), claims="full",
                )
                [singleton] = retain.run_bundle([{
                    "id": f"lookup-count-sequence-{supplier}-supplier", **options, "input": source,
                }])
                assert singleton["kind"] == "read", singleton.get("findings")
                single_doc = singleton["held"][0]["found"]
                [held_count] = [field["calculate"] for field in single_doc["fields"].values() if field["id"] == "report"]
                assert held_count == {
                    "kind": "case-list-lookup-count", "module": single_doc["moduleOrder"][supplier_index],
                }
                with formplayer.serve(state, None, app_id, database=database, label=f"lookup-count-sole-{supplier}") as served:
                    archive = observe.release_archive(served)
                    with ZipFile(BytesIO(archive)) as files:
                        suite = etree.fromstring(files.read("suite.xml"))
                    [detail] = suite.xpath(".//detail[lookup]/@id")
                    installed, sent = _app(
                        served, archive, f"lookup-count-{supplier}-supplier", commands=["m1-f0"],
                        case_lookup_returns_by_detail={detail: [{"identifyKeys": [key]}]},
                        questions={"/data/note": "Checked"},
                    )
                    _completed_walk(installed, "m1-f0")
                    [submission] = sent
                    assert _child(etree.fromstring(submission), "report").text == "1"
                    results[f"soleSupplier-{supplier}"] = "1"
    write_evidence(f"android-companion-counts-{'advanced' if advanced else 'basic'}-frames", results)


def test_android_companion_argument_reads_explicit_case_instance_before_selection(hq, editor_driver):
    """An explicit instance read can have data before the selector supplies a relative case context."""
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.authoring import Authoring

    source = "count(instance('casedb')/casedb/case[@case_type = 'visit'])"
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (),
        tuple(_case(key, name) for key, name in (("cedar", "Cedar"), ("juniper", "Juniper")))
        + (replace(_case("oak", "Oak"), case_type="member"),),
    )
    evidence = {}
    with hq_check(CONFIGURATION) as (state, _):
        app_id, menu_id = _lookup_case_list(state, editor_driver, extras=[{"key": "visits", "value": source}])

        def observe_result(tag, expected):
            with formplayer.serve(state, None, app_id, database=database, label=tag) as served:
                archive = observe.release_archive(served)
                blobs = Blobs()
                result = observe.app(
                    served, blobs, archive=archive, label=tag,
                    case_lookup_returns=[{"primary": "Juniper"}],
                )
                installed = blobs.get_json(result["answer"])
            assert installed["install"] == "Installed", installed
            assert installed["signIn"].startswith("Success("), installed
            assert not any("raised" in walk for walk in installed["walks"].values()), installed
            [reply] = [reply for walk in installed["walks"].values() for step in walk.get("steps", [])
                       for reply in (step.get("list") or {}).get("lookupReturns", [])]
            assert reply["sent"] == {"visits": expected} and reply["after"] == ["Juniper"], reply
            evidence[tag] = reply

        observe_result("lookup-explicit-case-instance-hq-authored", "2")
        author = Authoring(state, {}, "lookup-case-instance", operation=state.operation, driver=editor_driver)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("lookup-case-instance-api"):
                credential = operations.seed_api_user(state, "lookup-case-instance@example.org", mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            reading = retain.reading_input(answers, tables, media, registry.base("hq-case-lists"), claims="full")
            options = {
                "mode": "first-read", "input": reading,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            [read] = retain.run_bundle([{"id": "lookup-case-instance-source", **options}])
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            [menu_uuid] = doc["moduleOrder"]
            lookup = doc["modules"][menu_uuid]["caseListConfig"]["deviceLookup"]
            [extra] = lookup["extras"]
            assert extra["formula"]["kind"] == "count", extra
            formula = {"kind": "arith", "op": "+", "left": extra["formula"],
                       "right": {"kind": "term", "term": {"kind": "literal", "value": 1}}}
            [updated] = retain.run_bundle([{
                "id": "lookup-case-instance-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "setCaseListMeta", "uuid": menu_uuid,
                    "patch": {"deviceLookup": {**lookup, "extras": [{**extra, "formula": formula}]}},
                }]},
            }])
            assert updated["kind"] == "read", updated.get("findings")
            application = updated["application"]
            original = [(form.unique_id, form.xmlns) for form in
                        operations.held_app(state, app_id).get_module_by_unique_id(menu_id).forms]
            with author.step("lookup-case-instance-publish"):
                saved = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert saved.status == 200 and saved.response["success"], saved
            reopened = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused
            assert original == [(form.unique_id, form.xmlns) for form in
                                operations.held_app(state, app_id).get_module_by_unique_id(menu_id).forms]
            observe_result("lookup-explicit-case-instance-nova-republished", "3")
    write_evidence("companion-argument-casedb-before-case", evidence)


@pytest.mark.parametrize(
    "fixture_source",
    ["argument-alone", "ordinary-column", "unreached-argument", "chosen-branch", "both-branches"],
)
def test_android_companion_argument_needs_a_fixture_declared_by_its_list(
    hq, editor_driver, fixture_source,
):
    """Lookup settings are kept by HQ, but do not themselves declare a fixture."""
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import lookups

    config = replace(CONFIGURATION, privileges=CONFIGURATION.privileges | {"LOOKUP_TABLES"})
    instance = "item-list:villages"
    count = f"count(instance('{instance}')/villages_list/villages)"
    expression = {
        "unreached-argument": f"if(1 = 1, 11, {count})",
        "chosen-branch": f"if(true(), {count}, 11)",
        "both-branches": f"if(1 = 1, {count}, {count} + 1)",
    }.get(fixture_source, count)
    column_declares_fixture = fixture_source == "ordinary-column"
    requires_missing_fixture = fixture_source in {"argument-alone", "chosen-branch", "both-branches"}
    value = 3 if column_declares_fixture else 11
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (), (_case("lookup-fixture-cedar", "Cedar"),),
    )
    tag = f"companion-fixture-{fixture_source}"
    with hq_check(config) as (state, _):
        app_id, menu_id = _lookup_case_list(
            state, editor_driver, extras=[{"key": "villages", "value": expression}],
        )
        author = Authoring(state, {}, registry.base("hq-lookups").id, operation=state.operation, driver=editor_driver)
        lookups.make_tables(author, [lookups.TABLES[1]])
        if column_declares_fixture:
            ops.set_json(author, app_id, "/modules/0/case_details/short/columns/-", {
                "doc_type": "DetailColumn", "model": "case", "format": "plain",
                "header": {"en": "All villages"}, "field": expression, "useXpathExpression": True,
            })
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        detail = operations.held_app(state, app_id).get_module_by_unique_id(menu_id).case_details.short
        assert detail.lookup_extras == [{"key": "villages", "value": expression}]

        def observe_installed(label, expected_expression):
            with formplayer.serve(state, None, app_id, database=database, label=label) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as files:
                    suite = etree.fromstring(files.read("suite.xml"))
                [detail_id] = suite.xpath("./detail[lookup]/@id")
                [entry] = suite.xpath("./entry[session/datum/@detail-select=$detail_id]", detail_id=detail_id)
                [command] = entry.xpath("./command/@id")
                declarations = entry.xpath("./instance[@id=$fixture]/@src", fixture=instance)
                assert declarations == ([f"jr://fixture/{instance}"] if column_declares_fixture else []), declarations
                assert suite.xpath("./detail/lookup/extra[@key='villages']/@value") == [expected_expression]
                blobs = Blobs()
                record = observe.app(
                    served, blobs, archive=archive, label=label, commands=[command],
                    case_lookup_returns=[{"primary": "Cedar"}],
                )
                installed = blobs.get_json(record["answer"])
            write_evidence(label, {"declarations": declarations, "installed": installed})
            return installed, installed["walks"][command]

        installed, walk = observe_installed(tag, expression)
        assert installed["install"] == "Installed", installed
        assert installed["signIn"].startswith("Success("), installed
        if not requires_missing_fixture:
            assert "raised" not in walk, walk
            [reply] = [reply for step in walk["steps"] for reply in (step.get("list") or {}).get("lookupReturns", [])]
            assert reply["sent"] == {"villages": str(value)} and reply["after"] == ["Cedar"], reply
        else:
            assert "EntitySelectCalloutSetup.buildCalloutIntent" in walk["raised"]["stack"], walk
            assert instance in walk["raised"]["stack"], walk

        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("lookup-declared-fixture-api"):
                credential = operations.seed_api_user(state, "lookup-fixture@example.org", mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            reading = retain.reading_input(answers, tables, media, registry.base("hq-case-lists"), claims="full")
            options = {
                "mode": "first-read", "input": reading,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            [read] = retain.run_bundle([{"id": tag, **options}])
            write_evidence(f"{tag}-nova-read", read.get("findings", []))
            if requires_missing_fixture:
                assert read["kind"] != "read", read
                assert any(
                    item["code"] == "expressions-and-data/lookup-table-instance-undiscovered-in-suite"
                    and item.get("detail", {}).get("name") == "villages"
                    for item in read["findings"]
                ), read
                return

            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            [menu_uuid] = doc["moduleOrder"]
            lookup = doc["modules"][menu_uuid]["caseListConfig"]["deviceLookup"]
            [extra] = lookup["extras"]
            assert extra["formula"]["kind"] == ("count" if column_declares_fixture else "if"), extra
            formula = {"kind": "arith", "op": "+", "left": extra["formula"],
                       "right": {"kind": "term", "term": {"kind": "literal", "value": 1}}}
            [updated] = retain.run_bundle([{
                "id": f"{tag}-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "setCaseListMeta", "uuid": menu_uuid,
                    "patch": {"deviceLookup": {**lookup, "extras": [{**extra, "formula": formula}]}},
                }]},
            }])
            assert updated["kind"] == "read", updated.get("findings")
            application = updated["application"]
            original = [(form.unique_id, form.xmlns) for form in
                        operations.held_app(state, app_id).get_module_by_unique_id(menu_id).forms]
            with author.step("lookup-declared-fixture-publish"):
                saved = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert saved.status == 200 and saved.response["success"], saved
            reopened = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused
            held = operations.held_app(state, app_id).get_module_by_unique_id(menu_id)
            assert original == [(form.unique_id, form.xmlns) for form in held.forms]
            [row] = held.case_details.short.lookup_extras
            _, round_trip = observe_installed(f"{tag}-republished", row["value"])
            assert "raised" not in round_trip, round_trip
            [reply] = [reply for step in round_trip["steps"]
                       for reply in (step.get("list") or {}).get("lookupReturns", [])]
            assert reply["sent"] == {"villages": str(value + 1)} and reply["after"] == ["Cedar"], reply


def test_android_lookup_uses_the_current_menu_declarations(hq, editor_driver):
    """The same list can open from a menu command or directly from a form command."""
    from corehq import privileges

    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import lookups

    config = replace(CONFIGURATION, privileges=CONFIGURATION.privileges | {"LOOKUP_TABLES"})
    instance = "item-list:villages"
    rows = f"instance('{instance}')/villages_list/villages"
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (), (_case("lookup-menu-cedar", "Cedar"),),
    )
    with hq_check(config) as (state, _):
        app_id, menu = _lookup_case_list(
            state, editor_driver, extras=[{"key": "villages", "value": f"count({rows})"}],
        )
        author = Authoring(state, {}, registry.base("hq-lookups").id, operation=state.operation, driver=editor_driver)
        lookups.make_tables(author, [lookups.TABLES[1]])
        ops.set_json(author, app_id, "/modules/0/module_filter", f"count({rows}) > 0")
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def verify(scope, expected):
            with formplayer.serve(state, None, app_id, database=database, label=scope) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as files:
                    suite = etree.fromstring(files.read("suite.xml"))
                [detail_id] = suite.xpath("./detail[lookup]/@id")
                [entry] = suite.xpath("./entry[session/datum/@detail-select=$detail_id]", detail_id=detail_id)
                [form_command] = entry.xpath("./command/@id")
                [menu_command] = suite.xpath("./menu[command/@id=$command]/@id", command=form_command)
                assert entry.xpath("./instance[@id=$fixture]/@src", fixture=instance) == []
                assert suite.xpath(
                    "./menu[@id=$menu]/instance[@id=$fixture]/@src", menu=menu_command, fixture=instance,
                ) == [f"jr://fixture/{instance}"]

                def walk(command):
                    blobs = Blobs()
                    record = observe.app(
                        served, blobs, archive=archive, label=f"{scope}-{command}",
                        commands=[command], case_lookup_returns=[{"primary": "Cedar"}],
                    )
                    evidence = blobs.get_json(record["answer"])
                    write_evidence(f"{scope}-{command}", evidence)
                    assert evidence["install"] == "Installed", evidence
                    assert evidence["signIn"].startswith("Success("), evidence
                    return evidence["walks"][command]

                via_menu = walk(menu_command)
                assert "raised" not in via_menu, via_menu
                [reply] = [reply for step in via_menu["steps"]
                           for reply in (step.get("list") or {}).get("lookupReturns", [])]
                assert reply["sent"] == {"villages": expected} and reply["after"] == ["Cedar"], reply
                direct = walk(form_command)
                assert "EntitySelectCalloutSetup.buildCalloutIntent" in direct["raised"]["stack"], direct
                assert instance in direct["raised"]["stack"], direct

        verify("lookup-menu-hq-authored", "3")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("lookup-menu-api"):
                credential = operations.seed_api_user(state, "lookup-menu@example.org", mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            options = {
                "mode": "first-read",
                "input": retain.reading_input(
                    answers, tables, media, registry.base("hq-case-lists"), claims="full",
                ),
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            [read] = retain.run_bundle([{"id": "lookup-menu-scope-source", **options}])
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            [module] = doc["moduleOrder"]
            lookup = doc["modules"][module]["caseListConfig"]["deviceLookup"]
            [extra] = lookup["extras"]
            [edit] = retain.run_bundle([{
                "id": "lookup-menu-scope-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "setCaseListMeta", "uuid": module,
                    "patch": {"deviceLookup": {**lookup, "extras": [{
                        **extra,
                        "formula": {
                            "kind": "arith", "op": "+", "left": extra["formula"],
                            "right": {"kind": "term", "term": {"kind": "literal", "value": 1}},
                        },
                    }]}},
                }]},
            }])
            assert edit["kind"] == "read", edit.get("findings")
            application = edit["application"]
            original = [(form.unique_id, form.xmlns) for form in
                        operations.held_app(state, app_id).get_module_by_unique_id(menu).forms]
            with author.step("lookup-menu-in-place-publish"):
                uploaded = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            reopened = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, menu)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused
            held = operations.held_app(state, app_id).get_module_by_unique_id(menu)
            assert original == [(form.unique_id, form.xmlns) for form in held.forms]
            verify("lookup-menu-nova-republished", "4")


@pytest.mark.parametrize("inline", [True, False], ids=["inline", "standalone"])
def test_inline_search_frame_supplies_android_lookup_arguments_and_match_keys(hq, editor_driver, inline):
    """The Android companion sees the actual query results before a row is selected."""
    from corehq import privileges
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty

    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.authoring import Authoring

    base = registry.base("hq-case-lists")
    config = replace(
        base.configuration,
        privileges=base.configuration.privileges | CONFIGURATION.privileges,
        flags=base.configuration.flags | CONFIGURATION.flags | {"CASE_SEARCH_ADVANCED", "SYNC_SEARCH_CASE_CLAIM"},
        case_search_enabled=True,
    )
    cases = (
        _case("case-cedar", "Cedar"),
        replace(_case("case-juniper", "Juniper"), owner_id="another-worker"),
    )
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), cases)
    storage = "results:inline" if inline else "results"
    result_count = f"count(instance('{storage}')/results/case)"
    key = f"concat(@case_id, ':', {result_count})"
    with hq_check(config) as (state, _):
        app_id, menu_id = _lookup_case_list(
            state, editor_driver, extras=[{"key": "visits", "value": result_count}],
            result_template=key,
        )
        app = operations.held_app(state, app_id)
        menu = app.get_module(0)
        menu.search_config.inline_search = inline
        menu.search_config.auto_launch = True
        menu.search_config.default_search = True
        menu.search_config.default_properties = [DefaultCaseSearchProperty(
            property="_xpath_query", defaultValue="'match-all()'",
        )]
        app.save()
        for page in (pages.CASE_SEARCH, pages.CASE_LIST):
            saved = pages.fresh_section_save(editor_driver, state, page, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def verify(stage, extra_expression, outgoing):
            with formplayer.serve(state, None, app_id, database=database, label=stage) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as built:
                    suite = etree.fromstring(built.read("suite.xml"))
                [entry] = suite.xpath(
                    "./entry[session/query/@storage-instance=$storage]" if inline else
                    "./remote-request[session/query/@storage-instance=$storage]", storage=storage,
                )
                [command] = entry.xpath("./command/@id")
                [detail] = entry.xpath("./session/datum/@detail-select")
                assert suite.xpath("./detail[@id=$detail]/lookup/extra/@value", detail=detail) == [extra_expression]
                assert suite.xpath("./detail[@id=$detail]/lookup/field/template/text/xpath/@function", detail=detail) == [key]
                candidates = ["case-juniper:2", "case-juniper:1", "case-juniper:0", "case-juniper:2.0", ":2", "case-juniper"]
                blobs = Blobs()
                record = observe.app(
                    served, blobs, archive=archive, label=stage, commands=[command],
                    search_answers={storage: {}},
                    case_lookup_returns_by_detail={detail: [{"identifyKeys": [candidate]} for candidate in candidates]},
                )
                installed = blobs.get_json(record["answer"])
            write_evidence(stage, installed)
            assert installed["install"] == "Installed", installed
            walk = installed["walks"][command]
            assert "raised" not in walk, walk
            replies = [reply for step in walk["steps"] for reply in (step.get("list") or {}).get("lookupReturns", [])]
            assert replies[0]["sent"] == {"visits": outgoing}, replies
            assert sorted(replies[0]["before"]) == ["Cedar", "Juniper"], replies
            matched = {candidate: reply["after"] for candidate, reply in zip(candidates, replies) if reply["after"]}
            write_evidence(f"{stage}-match-keys", matched)
            # Core anchors an unfiltered absolute path on its current row when
            # the path and the evaluating row belong to the same instance.
            assert matched == {"case-juniper:1": ["Juniper"]}, matched


        verify(f"companion-{storage.replace(':', '-')}-query-source", result_count, "2")
        if inline:
            # Keep the installed inline selector as a runtime control. Native
            # Android cannot open an inline case missing from the restore.
            return

        author = Authoring(state, {}, base.id, operation=state.operation, driver=editor_driver)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("companion-query-api"):
                credential = operations.seed_api_user(state, "companion-query@example.invalid", mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            options = {
                "mode": "first-read", "input": retain.reading_input(answers, tables, media, base, claims="full"),
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            [read] = retain.run_bundle([{"id": "companion-standalone-query-source", **options}])
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            [module] = doc["moduleOrder"]
            lookup = doc["modules"][module]["caseListConfig"]["deviceLookup"]
            [extra] = lookup["extras"]
            right = {"kind": "term", "term": {"kind": "literal", "value": 1}}
            [changed] = retain.run_bundle([{
                "id": "companion-standalone-query-nova-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "setCaseListMeta", "uuid": module, "patch": {"deviceLookup": {
                        **lookup, "extras": [{**extra, "formula": {
                            "kind": "arith", "op": "+", "left": extra["formula"], "right": right,
                        }}],
                    }},
                }]},
            }])
            assert changed["kind"] == "read", changed.get("findings")
            original = [(form.unique_id, form.xmlns) for form in
                        operations.held_app(state, app_id).get_module_by_unique_id(menu_id).forms]
            application = changed["application"]
            with author.step("companion-query-in-place-publish"):
                uploaded = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            for page in (pages.CASE_SEARCH, pages.CASE_LIST):
                saved = pages.fresh_section_save(editor_driver, state, page, app_id, menu_id)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
            assert original == [(form.unique_id, form.xmlns) for form in
                                operations.held_app(state, app_id).get_module_by_unique_id(menu_id).forms]
        verify("companion-standalone-query-republished", f"{result_count} + 1", "3")
