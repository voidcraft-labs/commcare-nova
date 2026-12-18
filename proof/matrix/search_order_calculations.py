"""One HQ Search and independent Default order, visited on both workers.

The Search asks HQ to cap matches in descending code order. The short detail
then orders those cases. Keep both claims at their own source rows, including
after an edit in Nova and a fresh save of the published app in HQ.
"""

from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.checks.parity import records_of
from proof.editors import pages
from proof.hq import operations
from proof.matrix import registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists, search
from proof.matrix.search_address_publication import saved_receiver_source
from proof.matrix.search_worker_pattern import matched_search_read
from proof.observe import casedata


REQUEST_ORDER = "-client_code:exact"
LIMIT = 10
MATCHES = [f"result-{index:02}" for index in range(1, LIMIT + 1)]
NEGATIVE_WAIT = "sleep(-1, @case_id)"
# Every returned case has an ID. XpathCoalesceFunc enables XPathFuncExpr's
# eager argument pass, so the wait fails before selection can keep that ID.
COALESCE_WAIT = f"coalesce(@case_id, {NEGATIVE_WAIT})"
FAILING_WAITS = (NEGATIVE_WAIT, COALESCE_WAIT)
FILTER_ORDER = "sleep(0, case_name)"
FILTER_NAMES = ("Amina", "Mina", "Ben", "Zora", "Émile", "Dina", "Kora", "Nora", "Tara", "Yara", "Fran", "Uma")
FILTER_TERMS = ("emile", "code04", "Clinic", "Amina")
LOADING = ("ordinary", "cache", "lazy_load")
ORDERS = [
    pytest.param("@case_id", None, id="stable"),
    pytest.param("sleep(0, @case_id)", "sleep", id="returned-value"),
    pytest.param(NEGATIVE_WAIT, "sleep", id="negative-wait"),
    pytest.param("random()", "random", id="random"),
    pytest.param("uuid(12)", "uuid", id="uuid"),
]
SOURCE_LABEL = "Visit order"
EDITED_LABEL = "Follow-up order"


def search_order_project(config):
    return replace(
        config,
        privileges=config.privileges | {"CLOUDCARE"},
        flags=config.flags | {"SORT_CALCULATION_IN_CASE_LIST", "CASE_SEARCH_ADVANCED"},
    )


def search_order_cases(document, *, hidden_names=False, tie_names=False):
    """One matching case below the cap and a nonmatch with the highest code.

    The visible clinic names differ in order from the IDs, HQ's request
    and both readings of the hidden case names.
    """
    database = casedata.document_case_database(document)
    template = next(case for case in database.cases if case.case_type == "client")
    cases = []
    for index in range(LIMIT + 2):
        # Tying two returned names changes neither their codes nor HQ's cutoff.
        number = 1 if tie_names and index == 2 else index
        name = f"Clinic Visit {(number + 4) % (LIMIT + 2):02}"
        cases.append(replace(
            template, case_id=f"result-{index:02}", name=FILTER_NAMES[index] if hidden_names else name,
            indices=(), external_id=None,
            properties=(("client_name", name), ("client_code", f"code{index:02}"),
                        ("village", "north" if index <= LIMIT else "south")),
        ))
    return replace(database, cases=tuple(cases))


def case_name_order(*, normalized):
    """EntitySorter.getCmp compares lowercased text. AsyncEntity.evaluateSortData
    also folds accents, moving Émile from after Zora to between Dina and Fran.
    Neither order is the sequence of IDs or the order HQ sent.
    """
    indices = (2, 5, 4, 10, 6, 1, 7, 8, 9, 3) if normalized else (2, 5, 10, 6, 1, 7, 8, 9, 3, 4)
    return [f"result-{index:02}" for index in indices]


def returned_cases(searches):
    """The same nonempty HQ response must reach each worker, even when the sort fails."""
    return [
        {"params": request.params,
         "returned": etree.fromstring(request.fixture).xpath("//*[local-name()='case']/@case_id")}
        for request in searches
    ]


def check_searches(searches, *, limit=LIMIT):
    assert searches
    for search in searches:
        params = dict(search["params"])
        assert params["village"] == ("north",) and params["commcare_sort"] == (REQUEST_ORDER,), params
        assert search["returned"] == MATCHES[::-1][:limit], search


def _save_list(author, app_id, calculation, label, loading=None, *, name_first=False):
    columns = [case_lists._column("client_name" if loading else "name", "Name")]
    if loading:
        columns.append(case_lists._column(
            "client_code", "Code", useXpathExpression=True, optimization=None if loading == "ordinary" else loading,
        ))
    sorts = [case_lists._sort("client_name", "plain", "ascending", "first")] if name_first else []
    sorts.append({
        **case_lists._sort("", "plain", "ascending", "first", label),
        "sort_calculation": calculation,
    })
    case_lists.save_list(author, app_id, 0, columns=columns, filter="", sort_elements=sorts)


def _save_pages(project, driver, inline, calculation, label, blanks, *, loading=None, default_search=False,
                name_first=False, descending=False):
    """Both editor sections must save, with the independent row still named."""
    menu_id = project.module_id(0)
    for section in (pages.CASE_SEARCH, pages.CASE_LIST):
        saved = pages.fresh_section_save(driver, project.unit, section, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
    return _held_order(project, inline, calculation, label, blanks, loading=loading, default_search=default_search,
                       name_first=name_first, descending=descending)


def _held_order(project, inline, calculation, label, blanks, *, loading, default_search, name_first, descending):
    """Read HQ's stored app before and after its editors can regenerate the order."""
    app = operations.held_app(project.unit, project.app_id)
    menu = app.get_module(0)
    assert not menu.case_details.short.filter, menu.case_details.short.filter
    *prior, rule = menu.case_details.short.sort_elements
    assert [(row.field, row.direction) for row in prior] == ([("client_name", "ascending")] if name_first else [])
    assert rule.field == "" and rule.sort_calculation == calculation, rule.to_json()
    direction = "descending" if descending else "ascending"
    assert (rule.type, rule.direction, rule.blanks, rule.display["en"]) == ("plain", direction, blanks, label)
    assert menu.search_config.auto_launch and menu.search_config.inline_search is inline
    defaults = [("commcare_sort", f"'{REQUEST_ORDER}'")]
    if default_search:
        assert menu.search_config.default_search and not menu.search_config.properties
        defaults.append(("village", "'north'"))
    assert [(item.property, item.defaultValue) for item in menu.search_config.default_properties] == defaults
    if loading:
        assert menu.show_case_list_optimization_options and not menu.lazy_load_case_list_fields
        name, code = menu.case_details.short.columns
        assert name.field == "client_name" and not name.optimization
        assert code.useXpathExpression and code.field == "client_code", code.to_json()
        assert (code.optimization or "ordinary") == loading, code.to_json()
    return [(item.unique_id, [(form.unique_id, form.xmlns) for form in item.forms]) for item in app.modules]


def save_search_order(project, driver, inline, calculation, *, web, loading=None, name_first=False):
    author = Authoring(project.unit, {}, project.document.id, driver, operation=project.unit.operation)
    with author.step("search-order:web" if web else "search-order:android"):
        app = operations.held_app(project.unit, project.app_id)
        if not web:
            # The other menus exercise Web Apps features outside this installed journey.
            app.modules = app.modules[:1]
        app.cloudcare_enabled = web
        app.save()
    if loading:
        _pages.save_module_attributes(
            author, project.app_id, 0, [("show_case_list_optimization_options", "true")], "loading",
        )
    # Web Apps replaces the list search box with a sidebar when a prompt is present
    # (menus/utils.js::isSidebarEnabled). Ask the same question through a default.
    default_search = web and loading is not None
    filters = [("commcare_sort", f"'{REQUEST_ORDER}'")]
    if default_search:
        filters.append(("village", "'north'"))
    search.save_search(
        author, project.app_id, 0, fields=[] if default_search else [search.field("village", "Village")],
        filters=filters, auto_launch=True, inline_search=inline, default_search=default_search,
    )
    _save_list(author, project.app_id, calculation, SOURCE_LABEL, loading, name_first=name_first)
    return _save_pages(project, driver, inline, calculation, SOURCE_LABEL, "first",
                       loading=loading, default_search=default_search, name_first=name_first)


def _check_claims(answer, stage, *, name_first):
    assert answer["kind"] == "read", answer.get("findings", answer)
    records = records_of(answer["claims"])
    for owner, schema, keys, entry in (
        (f"case_details/short/sort_elements/{int(name_first)}", "SortElement", ("field", "sort_calculation"),
         "menus-and-case-lists/sort-calculation-authored-calculation-row-field"),
        ("search_config/default_properties/0", "DefaultCaseSearchProperty", ("property", "defaultValue"),
         "case-search/default-filter-orders-the-records-the-search-sends"),
    ):
        for key in keys:
            path = f"/modules/0/{owner}/{key}"
            matching = [
                (record.entry, record.standing) for record in records
                if record.artifact == "app.json" and record.where == path and record.key == f"schema:{schema}.{key}"
            ]
            assert matching == [(entry, "held")], (stage, path, matching)


def _review(source, stage, target, evidence, *, name_first, web):
    """What a new builder can adopt from the HQ save, including the actual first-publish disclosures."""
    [answer] = retain.run_bundle([{
        "id": f"search-order-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
        "holds": [{"key": "app", "pointer": "", "value": None}],
    }])
    _check_claims(answer, stage, name_first=name_first)
    doc = answer["document"]["doc"]
    assert doc == {key: value for key, value in answer["held"][0]["found"].items() if key != "fieldParent"}
    assert answer["declaration"] == source["declaration"]
    declarations = answer["firstPublishPlaces"]
    evidence(f"reading-{stage}", {
        "rule": _rule(doc, doc["moduleOrder"][0]), "firstPublish": answer["firstPublish"], "places": declarations,
    })
    # A separate Web Apps menu has two disclosed changes to its request
    # order on first publish. Neither row on Clients may have a change.
    order_changes = [(change["id"], change["places"]) for change in declarations
                     if change["id"].startswith("search-order-")]
    assert sorted(order_changes) == ([
        ("search-order-direction-signs-respelled", ["/menu/2/search_config/default_properties/0/defaultValue"]),
        ("search-order-unused-suffix-removed", ["/menu/2/search_config/default_properties/1/defaultValue"]),
    ] if web and stage == "source" else []), declarations
    assert not any(
        place.startswith(("/menu/0/case_details/short/sort_elements", "/menu/0/search_config/default_properties"))
        for change in declarations for place in change["places"]
    ), declarations
    return answer


def _rule(doc, menu):
    [rule] = doc["modules"][menu]["caseListConfig"]["calculatedSorts"]
    return rule


def _check_source(rule, calculation, fn, *, name_first):
    assert rule["direction"] == "asc" and rule["priority"] == int(name_first) and rule["label"] == SOURCE_LABEL, rule
    assert "blanks" not in rule, rule
    # random() produces a number. Only its explicit text comparison differs
    # from the default comparison of the value the expression gives.
    assert rule.get("comparator") == ("text" if fn == "random" else None), rule
    expression = rule["expression"]
    if calculation == COALESCE_WAIT:
        assert expression["kind"] == "coalesce", expression
        first, expression = expression["values"]
        # Both branches must still reference the same case ID after bring-in.
        assert first == expression["args"][1], rule
    if fn is not None:
        assert expression["kind"] == "call" and expression["fn"] == fn, expression
        if fn == "random":
            assert expression["args"] == []
            return
        if fn == "uuid":
            [length] = expression["args"]
            assert length["term"]["value"] == 12, length
            return
        wait, expression = expression["args"]
        assert wait["term"]["value"] == (-1 if calculation in FAILING_WAITS else 0), wait
    assert expression["kind"] == "term", expression
    prop = "case_name" if calculation == FILTER_ORDER else "case_id"
    assert expression["term"]["kind"] == "prop" and expression["term"]["property"] == prop, expression


def publish_search_order(project, driver, inline, calculation, fn, identities, evidence, *, web, visit,
                         loading=None, name_first=False):
    """Visit the original, its untouched publish, the Nova edit and a subsequent HQ edit."""
    from proof.hq.conftest import nova_shaped_upload

    unit, app_id = project.unit, project.app_id
    visit("source", SOURCE_LABEL)
    with saved_receiver_source(project) as (author, credential, source):
        source["declaration"] = {"runsOnlyOn": "web-apps" if web else "android", "splitDatetime": False}
        target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
        outgoing = _review(source, "source", target, evidence, name_first=name_first, web=web)
        original = outgoing["document"]["doc"]
        menu = original["moduleOrder"][0]
        rule = _rule(original, menu)
        _check_source(rule, calculation, fn, name_first=name_first)

        def fresh_input():
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
            current = retain.reading_input(answers, data, media, registry.base(project.document.id), claims="full")
            current["declaration"] = source["declaration"]
            return current

        def check_loading(doc):
            if loading:
                config = doc["modules"][doc["moduleOrder"][0]]["caseListConfig"]
                assert config["optimizations"] is True
                [code] = [col for col in config["columns"] if col["header"] == "Code"]
                assert code["kind"] == "calculated"
                assert code.get("loadBehavior") == {"ordinary": None, "cache": "cache", "lazy_load": "defer"}[loading]

        check_loading(original)
        # Reverse a deterministic result so the edit changes what workers
        # actually see. The builder omits ordinary placement (descending
        # already puts blanks last). Check the explicit HQ spelling below.
        patch = {"label": EDITED_LABEL}
        if calculation == "sleep(0, @case_id)":
            patch["direction"] = "desc"
        else:
            patch["blanks"] = "last"
        mutation = {"kind": "updateCalculatedSort", "moduleUuid": menu, "uuid": rule["uuid"], "patch": patch}
        for stage, label, blanks in (("first", SOURCE_LABEL, "first"), ("published", EDITED_LABEL, "last")):
            adopted = outgoing["document"]
            expected = rule if stage == "first" else {**rule, **patch}
            assert _rule(adopted["doc"], menu) == expected
            payload = outgoing["application"]
            with author.step("search-order:publish" if stage == "first" else "search-order:republish"):
                result = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
            assert result.status == 200 and result.response["success"] and result.response["app_id"] == app_id, result
            order = dict(loading=loading, default_search=web and loading is not None,
                         name_first=name_first, descending=expected["direction"] == "desc")
            assert _held_order(project, inline, calculation, label, blanks, **order) == identities
            assert _save_pages(project, driver, inline, calculation, label, blanks, **order) == identities

            # A new import mints its own IDs. The actual edit must run against
            # the adopted document after matching that same save to its IDs.
            current = fresh_input()
            current["appId"] = f"{source['appId']}-order-{stage}"
            fresh = _review(current, stage, target, evidence, name_first=name_first, web=web)["document"]["doc"]
            assert fresh["appId"] == current["appId"] != original["appId"]
            fresh_menu = fresh["moduleOrder"][0]
            fresh_rule = _rule(fresh, fresh_menu)
            assert fresh_menu != menu and fresh_rule["uuid"] != rule["uuid"]
            assert fresh_rule == {**expected, "uuid": fresh_rule["uuid"]}, (stage, fresh_rule, expected)
            check_loading(fresh)
            outgoing = matched_search_read(
                f"search-order-{stage}-matched", current, adopted,
                publish={**target, "mutations": [mutation]} if stage == "first" else None,
            )
            _check_claims(outgoing, stage, name_first=name_first)
            evidence(f"matched-{stage}", {
                "menu": menu, "rule": _rule(adopted["doc"], menu), "differences": outgoing["differences"],
            })
            visit(stage, label)

        # Review a subsequent HQ edit against the actual publish.
        with unit.fork():
            _save_list(author, app_id, calculation, "Next visit", loading, name_first=name_first)
            assert _save_pages(project, driver, inline, calculation, "Next visit", "first", loading=loading,
                               default_search=web and loading is not None, name_first=name_first) == identities
            [changed] = retain.run_bundle([{
                "id": "search-order-later", "mode": "read-back", "expected": adopted["doc"], "reviewChanges": True,
                "input": {**fresh_input(), "identity": "match", "document": adopted},
            }])
            _check_claims(changed, "later", name_first=name_first)
            review = changed["review"]
            assert review["kind"] == "changes", review
            assert _rule(review["target"], menu) == {**rule, "label": "Next visit"}
            evidence("reading-later", {"kind": review["kind"], "rule": _rule(review["target"], menu)})
            visit("later", "Next visit")


def visit_quick_filter(document, driver, runner, evidence, loading, visit, *, web):
    """Only the Code column's loading choice changes. Name and Code have no sort.
    The sole sort contains the case name, which neither visible column displays.
    """
    visit_loaded_order(document, driver, runner, evidence, loading, visit, web=web,
                       database=search_order_cases(document, hidden_names=True), calculation=FILTER_ORDER)


def visit_loaded_order(document, driver, runner, evidence, loading, visit, *, web, database, calculation,
                       name_first=False):
    """Check the exact short detail that the worker opens, including its hidden sort."""
    from proof.webapps import hq as webapps_hq

    def configure(config):
        settings = search_order_project(config)
        return replace(settings, flags=settings.flags | {"CASE_LIST_OPTIMIZATIONS"})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        identities = save_search_order(project, driver, False, calculation, web=web, loading=loading,
                                       name_first=name_first)

        def visit_stage(stage, label):
            with project.released(runner, database=database, label=stage) as release:
                with ZipFile(BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                    profile = etree.fromstring(archive.read("profile.ccpr"))
                [detail] = suite.xpath("//detail[@id='m0_search_short']")
                fuzzy = profile.xpath("//property[@key='cc-fuzzy-search-enabled']/@value")
                evidence(f"detail-{stage}", {
                    "loading": loading, "fuzzy": fuzzy, "detail": etree.tostring(detail, encoding="unicode"),
                })
                assert fuzzy in ([], ["no"]), fuzzy
                name, code, order = detail.findall("field")
                for flag, choice in (("lazy_loading", "lazy_load"), ("cache_enabled", "cache")):
                    assert [node.get(flag) == "true" for node in (detail, name, code, order)] == [
                        loading == choice, False, loading == choice, False,
                    ]
                if name_first:
                    assert name.xpath("sort[@order='1' and @type='string' and @direction='ascending']"
                                      "/text/xpath/@function") == ["client_name"]
                else:
                    assert name.find("sort") is None
                assert code.find("sort") is None
                assert order.xpath("template/@width") == ["0"] and not order.xpath("template/text/*")
                position = "2" if name_first else "1"
                assert order.xpath("sort[@order=$position and @type='string' and @direction='ascending']",
                                   position=position)
                assert order.xpath("sort/text/xpath/@function") == [calculation]
                visit(release, database, stage, label)

        publish_search_order(project, driver, False, calculation, "sleep", identities, evidence,
                             web=web, loading=loading, visit=visit_stage, name_first=name_first)
