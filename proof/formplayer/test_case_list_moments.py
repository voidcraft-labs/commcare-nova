"""The cases and values a worker sees before Nova brings in an HQ app and on two successive publishes.

Core orders numbers (XPathCmpExpr.evalRaw). A Date is a day count, but text with a time separator becomes NaN,
even when it names yesterday. Equality instead compares two strings as written, and a Date as its calendar date
(XPathEqExpr.testEquality, FunctionUtils.toString). Changing either to a comparison of instants changes the rows,
their order, a tab, the values shown and the actions offered. Both readers use these HQ saves and releases.
A separate comparison added in Nova must still order instants. Publishing again from HQ's new source catches a
reader that forgets the distinction once the two kinds of comparison coexist in the same app.
"""

import json
from dataclasses import dataclass, replace

import pytest

from proof.editors import pages
from proof.formplayer import apps
from proof.formplayer.walk import screen_kind
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.registry import base
from proof.observe import casedata
from proof.webapps import hq as webapps_hq


PAST = "2020-01-01T00:00:00.000Z"
FUTURE = "2999-01-01T00:00:00.000Z"
SAME_INSTANT = "2019-12-31T19:00:00.000-05:00"
TAB = "Since then"
ACTION = "Register patient"
LOOKUP = "org.nova.proof.CASE_LOOKUP"
PATIENTS = ("Ash", "Birch", "Cedar")
# The order by id differs from both the name and phone orders.
IDS = ["moment-patient-2", "moment-patient-0", "moment-patient-1"]
# The registration form saves notes from a Text question. XPathEqExpr.testEquality reads it numerically
# beside a number. Quoting the literals would send the first two patients to the fallback.
CONTACT = "if(notes = 1, 'Call', if(notes = 2, 'Write', 'Wait'))"
# No form writes visit_code. The first comparison needs the code's exact
# spelling, while the second reads a number from the very same property.
ROUTE = "if(visit_code = '01', 'North', if(visit_code = 2, 'South', 'Other'))"


@dataclass(frozen=True)
class Comparison:
    # The same operands in HQ and in a new, typed Nova filter. Expected results are independent of both printers.
    text: str
    core: bool
    nova: bool
    kind: str
    right: str

    def nova_filter(self):
        def moment(value):
            return {"kind": "term", "term": {"kind": "literal", "value": value, "data_type": "datetime"}}

        return {
            "kind": self.kind, "left": {"kind": "now"} if self.kind == "gt" else moment(PAST),
            "right": moment(self.right),
        }


COMPARISONS = {
    "2020": Comparison(f"now() > '{PAST}'", False, True, "gt", PAST),
    "2999": Comparison(f"now() > '{FUTURE}'", False, False, "gt", FUTURE),
    "equal": Comparison(f"'{PAST}' = '{SAME_INSTANT}'", False, True, "eq", SAME_INSTANT),
    "unequal": Comparison(f"'{PAST}' != '{SAME_INSTANT}'", True, False, "neq", SAME_INSTANT),
}


def _sorting(config):
    return replace(config, flags=config.flags | {"SORT_CALCULATION_IN_CASE_LIST"})


def _features(config):
    return replace(
        config,
        flags=_sorting(config).flags | {"FOLLOWUP_FORMS_AS_CASE_LIST_FORM", "CASE_LIST_LOOKUP"},
        privileges=config.privileges | {"CUSTOM_ICON_BADGES"},
    )


def _details(author, app_id, menu, **settings):
    """Post the Case List or Case Detail page's JSON fields to HQ's own save view."""
    pairs = [(key, json.dumps(value)) for key, value in {"type": "case", **settings}.items()]
    with author.step(f"build:moment-details:{menu}", json.dumps(pairs).encode()):
        module = operations.held_app(author.state, app_id).get_module(menu)
        body, content_type = ops.form_body(pairs)
        ops.post(author, "edit_module_detail_screens", [app_id, module.unique_id], body, content_type,
                 f"the case details of menu {menu}")


def _patients(project, author, comparison):
    """The same test in independent slots. The filter can empty Follow-ups without hiding the other observations."""
    from corehq.apps.app_manager.models import MappingItem
    from proof.matrix.bases.case_lists import _column, save_list

    app_id = project.app_id
    module = operations.held_app(project.unit, app_id).get_module(0)
    registration = module.get_form(0).unique_id
    condition = comparison.text
    # Dates compare on the calendar day under both equality and ordering. A conversion to microseconds or a
    # hard-coded false answer would lose all the rows here or change every calculated cell.
    _details(
        author, app_id, 0,
        short=[
            _column("name", "Name"),
            _column("village", "Due", format="conditional-enum", enum=[
                MappingItem(key=condition, value={"en": "Late"}),
            ]),
            _column(f"if({condition}, 'After', 'Before')", "Period", useXpathExpression=True),
            _column("if(now() <= today(), 'Today', 'Later')", "Day", useXpathExpression=True),
            _column(CONTACT, "Contact", useXpathExpression=True),
            _column(ROUTE, "Route", useXpathExpression=True),
        ],
        multi_select=False, auto_select=False, filter="now() = today()",
        sort_elements=[{
            "field": "", "type": "plain", "direction": "ascending", "blanks": "first",
            "display": "Moment order", "sort_calculation": f"if({condition}, case_name, phone)",
        }],
        case_list_lookup={
            "lookup_enabled": True, "lookup_action": LOOKUP, "lookup_name": "Find a patient",
            "lookup_extras": [
                {"key": "mode", "value": f"if({condition}, 'after', 'before')"},
                {"key": "force_xpath_parsing", "value": "yes"},
            ],
            "lookup_responses": [{"key": "first"}],
        },
    )
    _details(
        author, app_id, 0, long=[column.to_json() for column in module.case_details.long.columns],
        tabs=[{"header": {"en": TAB}, "isTab": True, "starting_index": 0, "relevant": condition, "has_nodeset": False}],
    )
    _pages.save_module_attributes(author, app_id, 0, [
        ("custom_icon_type", "xpath"), ("custom_icon_xpath", f"if({condition}, 11, 12)"),
    ], "menu badge")
    _pages.save_form_attributes(author, app_id, 0, 1, [
        ("custom_icon_type", "xpath"), ("custom_icon_xpath", f"if({condition}, 21, 22)"),
    ], "form badge")
    save_list(author, app_id, 1, columns=[_column("name", "Name")], sort_elements=[], filter=condition)

    # One patient passes even when the new Nova comparison is false, so the action and form stay reachable.
    _details(
        author, app_id, 2, short=[_column("name", "Name")], multi_select=False, auto_select=False,
        sort_elements=[], filter=f"{CONTACT} = 'Call'", persistCaseContext=True,
        persistentCaseContextXML=f"if({condition}, 'Follow up', 'First visit')",
    )
    _pages.save_module_attributes(author, app_id, 2, [
        ("case_list_form_id", registration), ("case_list_form_label", ACTION),
        ("case_list_form_expression", condition), ("case_list_post_form_workflow", "case_list"),
    ], "conditional registration")

    database = casedata.document_case_database(project.document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    # The names sort in the opposite order from the phones.
    return replace(database, cases=tuple(
        replace(sample, case_id=case_id, name=name,
                properties=(("phone", phone), ("village", "north"), ("notes", notes), ("visit_code", code)))
        for case_id, name, phone, notes, code in zip(
            IDS, PATIENTS, ("3", "2", "1"), ("01", "02", ""), ("01", "02", "1"), strict=True,
        )
    ))


def _stages(project, author, label, comparison=None):
    """Re-read the actual HQ app before each upload. A renamed menu distinguishes the later release."""
    from corehq import privileges

    yield "source"
    unit, app_id = project.unit, project.app_id
    menu_ids = [module.unique_id for module in operations.held_app(unit, app_id).modules]
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, "moments@example.invalid", edit_locations=True)
    for stage in ("first", "later"):
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, data, media, base(project.document.id), claims="full")
        request = {"id": f"moments-{label}-{stage}", "mode": "first-read", "input": source}
        [read] = retain.run_bundle([{**request, "holds": [{"key": "app", "pointer": "", "value": None}]}])
        assert read["kind"] == "read", read.get("findings")
        assert "instant-comparison" not in read["firstPublish"], read["firstPublish"]
        doc = read["held"][0]["found"]
        if comparison is not None:
            [patient] = [case for case in doc["caseTypes"] if case["name"] == "patient"]
            for key in ("notes", "visit_code"):
                [prop] = [item for item in patient["properties"] if item["name"] == key]
                assert prop.get("data_type", "text") == "text" and not prop.get("options"), prop
        target = {"appId": app_id, "domain": unit.domain}
        if stage == "first" and comparison is not None:
            menu = doc["moduleOrder"][2]
            existing = doc["modules"][menu]["caseListConfig"]["filter"]
            target["mutations"] = [{
                "kind": "setCaseListMeta", "uuid": menu,
                "patch": {"filter": {"kind": "or", "clauses": [existing, comparison.nova_filter()]}},
            }]
        elif stage == "later":
            target["mutations"] = [{"kind": "renameModule", "uuid": doc["moduleOrder"][0], "newId": "Reviewed"}]
        [result] = retain.run_bundle([{**request, "emitApplication": target}])
        assert result["kind"] == "read", result.get("findings")
        app = result["application"]
        with author.step(f"publish-moments-{stage}"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        held = operations.held_app(unit, app_id)
        assert [module.unique_id for module in held.modules] == menu_ids
        if stage == "later":
            assert held.get_module(0).name["en"] == "Reviewed"
        yield stage


def _save_case_lists(project, driver, menus):
    # Project.released rolls its saves back. Save outside that fork so the next Nova read sees HQ's editor output.
    for menu in menus:
        saved = pages.fresh_section_save(
            driver, project.unit, pages.CASE_LIST, project.app_id, project.module_id(menu), unit=project.unit,
        )
        assert saved.save and saved.save.status == 200 and not saved.refused, (menu, saved.alerts, saved.unsent)


def _check_patients(stage, comparison, modules, *, badges, order, cells, filtered, due, actions, context):
    """The two presentations have different tab fallbacks, but the same case identities and values."""
    holds = comparison.core
    assert badges == (("11", "21") if holds else ("12", "22"))
    assert order == (IDS if holds else IDS[::-1])
    contact = dict(zip(IDS, ("Call", "Write", "Wait"), strict=True))
    route = dict(zip(IDS, ("North", "South", "Other"), strict=True))
    assert cells == [
        ("Late" if holds else "", "After" if holds else "Before", "Today", contact[case_id], route[case_id])
        for case_id in order
    ]
    assert sorted(filtered) == (sorted(IDS) if holds else [])
    assert sorted(due) == (sorted(IDS) if stage != "source" and comparison.nova else IDS[:1])
    assert actions == ([ACTION] if holds else [])
    assert context == ["Follow up" if holds else "First visit"]
    # In addition to the native observations, require that HQ still has each setting. A missing condition on
    # a hidden tab or an empty list cannot count as a false comparison.
    patients, follow_ups, visits = modules
    short = patients["case_details"]["short"]
    assert short["filter"] == "now() = today()"
    assert "now() <= today()" in short["columns"][3]["field"]
    for text in (
        short["columns"][1]["enum"][0]["key"], patients["case_details"]["long"]["tabs"][0]["relevant"],
        follow_ups["case_details"]["short"]["filter"], visits["case_list_form"]["relevancy_expression"],
    ):
        # The Case List editor may group a single predicate with one outer pair.
        assert text in (comparison.text, f"({comparison.text})"), text
    for text in (
        short["sort_elements"][0]["sort_calculation"], short["columns"][2]["field"],
        short["lookup_extras"][0]["value"], patients["custom_icons"][0]["xpath"],
        patients["forms"][1]["custom_icons"][0]["xpath"], visits["case_details"]["short"]["persistent_case_context_xml"],
    ):
        assert comparison.text in text, text
    if stage != "source" and comparison.kind == "gt":
        assert "substr(" in visits["case_details"]["short"]["filter"]


def _members(project, author):
    """Juniper passes by name and Willow by a property. A rewritten instant would include Cedar too."""
    from proof.matrix.bases.case_lists import _column, save_list

    save_list(author, project.app_id, 0, columns=[_column("name", "Name")], sort_elements=[])
    _details(
        author, project.app_id, 0, long=[_column("name", "Household"), _column("name", "Member")],
        tabs=[
            {"header": {"en": "Household"}, "isTab": True, "starting_index": 0, "has_nodeset": False},
            {"header": {"en": "Members"}, "isTab": True, "starting_index": 1, "has_nodeset": True,
             "nodeset_case_type": "member",
             "nodeset_filter": f"case_name = 'Juniper' or part.1 = concat('#', 'user') or {COMPARISONS['2020'].text}"},
        ],
    )
    database = casedata.document_case_database(project.document)
    sample = next(case for case in database.cases if case.case_type == "household")
    family = replace(sample, case_id="moment-family", name="Family")
    children = tuple(
        replace(sample, case_id=f"moment-member-{i}", case_type="member", name=name,
                properties=(("part.1", value),) if value else (),
                indices=(("parent", "household", family.case_id, "child"),))
        for i, (name, value) in enumerate((("Juniper", ""), ("Cedar", "other"), ("Willow", "#user")))
    )
    return replace(database, cases=(family, *children))


def _check_member_filter(project):
    tabs = operations.held_app(project.unit, project.app_id).get_module(0).case_details.long.tabs
    condition = tabs[1].nodeset_filter
    # Cedar must stay out because of this comparison, even after a save.
    assert COMPARISONS["2020"].text in condition, condition
    assert "part.1" in condition and "#user" not in condition, condition
    return condition


def _member_comparisons(condition):
    if condition["kind"] == "or":
        for clause in condition["clauses"]:
            yield from _member_comparisons(clause)
    elif condition["kind"] == "eq":
        yield condition["left"]


def _member_stages(project, author):
    """A fresh import observes each HQ save. Only the adopted document can supply the later edit."""
    from corehq import privileges

    from proof.checks import parity
    from proof.matrix.search_worker_pattern import matched_search_read

    unit, app_id = project.unit, project.app_id

    def identities():
        return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                for menu in operations.held_app(unit, app_id).modules]

    original = identities()
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, "members@example.invalid", edit_locations=True)
    target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
    adopted = None
    for stage in ("source", "first", "later"):
        _check_member_filter(project)
        # Save outside Project.released so its rollback cannot undo the next read's source.
        saved = pages.fresh_section_save(author.driver, unit, pages.CASE_DETAIL, app_id, original[0][0])
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        assert not saved.run["pageErrors"], saved.run["pageErrors"]
        assert identities() == original
        condition = _check_member_filter(project)
        if stage == "later":
            assert operations.held_app(unit, app_id).get_module(0).name["en"] == "Reviewed"
        yield stage
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, data, media, base(project.document.id), claims="full")
        name = f"moments-members-{stage}"
        source["appId"] = name
        request = {
            "id": name, "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        if adopted is None:
            request["emitApplication"] = target
        [read] = retain.run_bundle([request])
        assert read["kind"] == "read", read.get("findings")
        assert "instant-comparison" not in read["firstPublish"], read["firstPublish"]
        path = "/modules/0/case_details/long/tabs/1/nodeset_filter"
        key = "schema:DetailTab.nodeset_filter"
        uses = parity.source_uses(json.loads(source["source"]["body"]))
        assert [use.at.value for use in uses.uses if use.where == path and use.key == key] == [condition]
        assert [(claim.entry, claim.standing) for claim in parity.records_of(read["claims"])
                if claim.artifact == "app.json" and claim.key == key and claim.where == path] == [
            ("menus-and-case-lists/data-tab-over-child-cases-has-nodeset-nodeset-case-type-nodeset", "held"),
        ]
        fresh = read["held"][0]["found"]
        assert fresh["appId"] == name
        rows = fresh["modules"][fresh["moduleOrder"][0]]["caseListConfig"]["detailTabs"][1]["rowSource"]
        assert rows["kind"] == "children" and rows["caseType"] == "member"
        assert {"kind": "term", "term": {"kind": "prop", "caseType": "member", "property": "part.1"}} in (
            _member_comparisons(rows["condition"])
        ), rows
        if adopted is None:
            assert read["document"]["doc"] == {key: value for key, value in fresh.items() if key != "fieldParent"}
        else:
            menu = adopted["doc"]["moduleOrder"][0]
            assert menu != fresh["moduleOrder"][0]
            edit = {"kind": "renameModule", "uuid": menu, "newId": "Reviewed"}
            read = matched_search_read(
                f"{name}-matched", source, adopted,
                publish={**target, "mutations": [edit]} if stage == "first" else None,
            )
            if stage == "later":
                break
        adopted, app = read["document"], read["application"]
        with author.step(f"publish-{name}"):
            sent = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"] and sent.response["app_id"] == app_id, sent


def _list(web, home, title, form=0):
    titles = [command["displayText"] for command in home["commands"]]
    selected = web.navigate([str(titles.index(title))])
    if screen_kind(selected) == "commands":
        selected = web.navigate([*selected["selections"], str(form)])
    assert screen_kind(selected) == "entities", selected
    return selected


@pytest.mark.parametrize("scenario", tuple(COMPARISONS))
def test_web_apps_keeps_hq_comparisons_beside_a_new_instant_filter(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, scenario,
):
    document = formplayer_documents["hq-case-lists"]
    comparison = COMPARISONS[scenario]
    with webapps_hq.authored_project(document, "A", configure=_features) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        database = _patients(project, author, comparison)
        for stage in _stages(project, author, scenario, comparison):
            _save_case_lists(project, editor_driver, (0, 1, 2))
            with project.released(formplayer_runner, database=database) as release, release.run(
                f"moments-{scenario}:{stage}"
            ):
                web = apps.web(formplayer_runner, release)
                home = web.navigate()
                title = "Reviewed" if stage == "later" else "Patients"
                [menu] = [item for item in home["commands"] if item["displayText"] == title]
                forms = web.navigate([str(home["commands"].index(menu))])
                assert screen_kind(forms) == "commands", forms
                patients = web.navigate([*forms["selections"], "1"])
                assert screen_kind(patients) == "entities", patients
                # The Android lookup has no Web Apps action. The list and its values still run.
                assert not patients.get("actions"), patients
                rows = patients["entities"]
                assert rows, patients
                details = web.navigate([*patients["selections"], rows[0]["id"]], route="get_details")
                follow_ups = _list(web, home, "Follow-ups")
                visits = _list(web, home, "Visits due")
                assert IDS[0] in [row["id"] for row in visits["entities"]], visits
                form = web.navigate([*visits["selections"], IDS[0]])
                if screen_kind(form) == "commands":
                    assert len(form["commands"]) == 1, form
                    form = web.navigate([*form["selections"], "0"])
                evidence(stage, {
                    "home": home, "forms": forms, "patients": patients, "details": details,
                    "followUps": follow_ups, "visits": visits, "form": form,
                })
                assert screen_kind(form) == "form", form
                # EntityScreen.getLongDetailList falls back to the whole detail if no tab is visible.
                [shown] = [detail["title"] for detail in details["details"]]
                assert shown == (TAB if comparison.core else "Case"), details
                columns = [patients["headers"].index(header) for header in ("Due", "Period", "Day", "Contact", "Route")]
                _check_patients(
                    stage, comparison, release.doc["modules"],
                    badges=(menu["badgeText"], forms["commands"][1]["badgeText"]),
                    order=[row["id"] for row in rows],
                    cells=[tuple(row["data"][at] or "" for at in columns) for row in rows],
                    filtered=[row["id"] for row in follow_ups["entities"]],
                    due=[row["id"] for row in visits["entities"]],
                    actions=[action["text"] for action in visits.get("actions") or []],
                    context=form["persistentCaseTile"]["details"],
                )


def test_web_apps_keeps_a_child_row_filter_on_the_selected_household(
    hq, editor_driver, formplayer_runner, formplayer_documents, evidence,
):
    document = formplayer_documents["hq-case-management"]
    with webapps_hq.authored_project(document, "A") as project:
        author = Authoring(project.unit, {}, document.id, editor_driver, project.unit.operation)
        database = _members(project, author)
        for stage in _member_stages(project, author):
            with project.released(formplayer_runner, database=database) as release, release.run(f"members:{stage}"):
                web = apps.web(formplayer_runner, release)
                households = _list(web, web.navigate(), "Reviewed" if stage == "later" else "Households", form=1)
                assert [row["id"] for row in households["entities"]] == ["moment-family"]
                details = web.navigate([*households["selections"], "moment-family"], route="get_details")
                evidence(stage, details)
                [family, members] = details["details"]
                assert family["title"] == "Household" and members["title"] == "Members", details
                assert members["useNodeset"], members
                assert [row["data"] for row in members["entities"]] == [["Juniper"], ["Willow"]], members
