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
from proof.observe import casedata


REQUEST_ORDER = "-client_code:exact"
LIMIT = 10
MATCHES = [f"result-{index:02}" for index in range(1, LIMIT + 1)]
NEGATIVE_WAIT = "sleep(-1, @case_id)"
FILTER_ORDER = "sleep(0, @case_id)"
FILTER_TERMS = ("result-04", "code04", "Clinic", "result-00")
LOADING = ("ordinary", "cache", "lazy_load")
ORDERS = [
    pytest.param("@case_id", None, id="stable"),
    pytest.param(FILTER_ORDER, "sleep", id="returned-value"),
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


def search_order_cases(document):
    """One matching case below the cap and a nonmatch with the highest code.

    The order of the displayed names differs from both ID and request order.
    """
    database = casedata.document_case_database(document)
    template = next(case for case in database.cases if case.case_type == "client")
    cases = []
    for index in range(LIMIT + 2):
        name = f"Clinic Visit {(index + 4) % (LIMIT + 2):02}"
        cases.append(replace(
            template, case_id=f"result-{index:02}", name=name, indices=(), external_id=None,
            properties=(("client_name", name), ("client_code", f"code{index:02}"),
                        ("village", "north" if index <= LIMIT else "south")),
        ))
    return replace(database, cases=tuple(cases))


def returned_cases(searches):
    """The same nonempty HQ response must reach each worker, even when the sort fails."""
    return [
        {"params": request.params,
         "returned": etree.fromstring(request.fixture).xpath("//*[local-name()='case']/@case_id")}
        for request in searches
    ]


def check_searches(searches):
    assert searches
    for search in searches:
        params = dict(search["params"])
        assert params["village"] == ("north",) and params["commcare_sort"] == (REQUEST_ORDER,), params
        assert search["returned"] == MATCHES[::-1], search


def _save_list(author, app_id, calculation, label, loading=None):
    columns = [case_lists._column("name", "Name")]
    if loading:
        columns.append(case_lists._column(
            "client_code", "Code", useXpathExpression=True, optimization=None if loading == "ordinary" else loading,
        ))
    case_lists.save_list(
        author, app_id, 0, columns=columns, filter="",
        sort_elements=[{
            **case_lists._sort("", "plain", "ascending", "first", label),
            "sort_calculation": calculation,
        }],
    )


def _save_pages(project, driver, inline, calculation, label, blanks, *, loading=None, default_search=False):
    """Both editor sections must save, with the independent row still named."""
    menu_id = project.module_id(0)
    for section in (pages.CASE_SEARCH, pages.CASE_LIST):
        saved = pages.fresh_section_save(driver, project.unit, section, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
    menu = operations.held_app(project.unit, project.app_id).get_module(0)
    assert not menu.case_details.short.filter, menu.case_details.short.filter
    [rule] = menu.case_details.short.sort_elements
    assert rule.field == "" and rule.sort_calculation == calculation, rule.to_json()
    assert (rule.type, rule.direction, rule.blanks, rule.display["en"]) == ("plain", "ascending", blanks, label)
    assert menu.search_config.auto_launch and menu.search_config.inline_search is inline
    defaults = [("commcare_sort", f"'{REQUEST_ORDER}'")]
    if default_search:
        assert menu.search_config.default_search and not menu.search_config.properties
        defaults.append(("village", "'north'"))
    assert [(item.property, item.defaultValue) for item in menu.search_config.default_properties] == defaults
    if loading:
        assert menu.show_case_list_optimization_options and not menu.lazy_load_case_list_fields
        name, code = menu.case_details.short.columns
        assert name.field == "name" and not name.optimization
        assert code.useXpathExpression and code.field == "client_code", code.to_json()
        assert (code.optimization or "ordinary") == loading, code.to_json()
    return menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]


def save_search_order(project, driver, inline, calculation, *, web, loading=None):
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
    _save_list(author, project.app_id, calculation, SOURCE_LABEL, loading)
    return _save_pages(project, driver, inline, calculation, SOURCE_LABEL, "first",
                       loading=loading, default_search=default_search)


def _read(source, stage, evidence, **options):
    [answer] = retain.run_bundle([{
        "id": f"search-order-{stage}", "mode": "first-read", "input": source,
        "holds": [{"key": "app", "pointer": "", "value": None}], **options,
    }])
    evidence(f"reading-{stage}", {
        "kind": answer["kind"], "findings": answer.get("findings", []),
        "firstPublish": answer.get("firstPublish"), "places": answer.get("firstPublishPlaces"),
    })
    assert answer["kind"] == "read", answer.get("findings", answer)
    records = records_of(answer["claims"])
    for owner, schema, keys, entry in (
        ("case_details/short/sort_elements/0", "SortElement", ("field", "sort_calculation"),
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
    raw = answer["held"][0]["found"]
    return {key: value for key, value in raw.items() if key not in {"fieldParent", "refIndex"}}, answer


def _rule(doc, menu):
    [rule] = doc["modules"][menu]["caseListConfig"]["calculatedSorts"]
    return rule


def _check_source(rule, calculation, fn):
    assert rule["direction"] == "asc" and rule["priority"] == 0 and rule["label"] == SOURCE_LABEL, rule
    assert "blanks" not in rule, rule
    # random() produces a number. Only its explicit text comparison differs
    # from the default comparison of the value the expression gives.
    assert rule.get("comparator") == ("text" if fn == "random" else None), rule
    expression = rule["expression"]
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
        assert wait["term"]["value"] == (-1 if calculation == NEGATIVE_WAIT else 0), wait
    assert expression["kind"] == "term", expression
    assert expression["term"]["kind"] == "prop" and expression["term"]["property"] == "case_id", expression


def publish_search_order(project, driver, inline, calculation, fn, identities, evidence, *, web, loading=None):
    """Edit the independent rule in Nova, update the original app and reopen it in HQ."""
    from proof.hq.conftest import nova_shaped_upload

    unit, app_id = project.unit, project.app_id
    with saved_receiver_source(project) as (author, credential, source):
        source["declaration"] = {"runsOnlyOn": "web-apps" if web else "android", "splitDatetime": False}
        original, _ = _read(source, "source", evidence)
        menu = original["moduleOrder"][0]
        rule = _rule(original, menu)
        _check_source(rule, calculation, fn)
        patch = {"label": EDITED_LABEL, "blanks": "last"}
        _, edited = _read(source, "edit", evidence, emitApplication={
            "appId": app_id, "domain": unit.domain,
            "mutations": [{"kind": "updateCalculatedSort", "moduleUuid": menu, "uuid": rule["uuid"], "patch": patch}],
        })
        # A separate Web Apps menu has two disclosed changes to its request
        # order. The calculation on Clients must add no change to either row.
        declarations = edited["firstPublishPlaces"]
        order_changes = {change["id"] for change in declarations if change["id"].startswith("search-order-")}
        assert order_changes == ({
            "search-order-direction-signs-respelled", "search-order-unused-suffix-removed",
        } if web else set()), declarations
        assert not any(
            place.startswith(("/menu/0/case_details/short/sort_elements", "/menu/0/search_config/default_properties"))
            for change in declarations for place in change["places"]
        ), declarations
        payload = edited["application"]
        with author.step("search-order:publish"):
            result = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
        assert result.status == 200 and result.response["success"] and result.response["app_id"] == app_id, result
        assert _save_pages(project, driver, inline, calculation, EDITED_LABEL, "last",
                           loading=loading, default_search=web and loading is not None) == identities

        def fresh(stage, **options):
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
            current = retain.reading_input(answers, data, media, registry.base(project.document.id), claims="full")
            current["declaration"] = source["declaration"]
            return _read(current, stage, evidence, **options)

        published, _ = fresh("published")
        assert _rule(published, menu) == {**rule, **patch}
        if loading:
            for doc in (original, published):
                config = doc["modules"][menu]["caseListConfig"]
                assert config["optimizations"] is True
                [code] = [col for col in config["columns"] if col["header"] == "Code"]
                assert code["kind"] == "calculated"
                assert code.get("loadBehavior") == {"ordinary": None, "cache": "cache", "lazy_load": "defer"}[loading]

        # Review a subsequent HQ edit against the actual publish. The worker
        # below still opens that publish when this fork closes.
        with unit.fork():
            _save_list(author, app_id, calculation, "Next visit", loading)
            _, changed = fresh("later", expected=published, reviewChanges=True)
            review = changed["review"]
            assert review["kind"] == "changes", review
            assert _rule(review["target"], menu) == {**rule, "label": "Next visit"}


def visit_quick_filter(document, driver, runner, evidence, loading, visit, *, web):
    """Only the Code column's loading choice changes. Name and Code have no sort.
    The sole sort contains the case ID, which neither visible column displays.
    """
    from proof.webapps import hq as webapps_hq

    def configure(config):
        settings = search_order_project(config)
        return replace(settings, flags=settings.flags | {"CASE_LIST_OPTIMIZATIONS"})

    database = search_order_cases(document)
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        identities = save_search_order(project, driver, False, FILTER_ORDER, web=web, loading=loading)
        for stage in ("source", "published"):
            if stage == "published":
                publish_search_order(project, driver, False, FILTER_ORDER, "sleep", identities, evidence,
                                     web=web, loading=loading)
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
                assert name.find("sort") is None and code.find("sort") is None
                assert order.xpath("template/@width") == ["0"] and not order.xpath("template/text/*")
                assert order.xpath("sort/text/xpath/@function") == [FILTER_ORDER]
                visit(release, database, stage)
