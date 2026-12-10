"""Stock worker meaning of the retained own-row inline Results column."""

import json
from dataclasses import replace

import pytest

from proof.formplayer import apps
from proof.formplayer.hq import serve
from proof.formplayer.test_search import _query_data
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.seams import flags
from proof.matrix.authoring import Authoring
from proof.matrix.registry import HQ_APPS, load_variants, named_change
from proof.observe import casedata
from proof.webapps.hq import ReleaseRefused

FORMULA = (
    "instance('results:inline')/results/case[not(commcare_is_related_case = true())]"
    "[@case_id = current()/@case_id]/village"
)


def _ordinary_column(field, title):
    return {
        "doc_type": "DetailColumn", "model": "case", "format": "plain", "field": field, "header": {"en": title},
    }


def _with_inline_columns(body):
    body["cloudcare_enabled"] = True
    menu = body["modules"][0]
    assert menu["search_config"]["inline_search"] is True
    for side in ("short", "long"):
        detail = menu["case_details"][side]
        # This emitted base's original sort refers to its eighth column.
        detail["sort_elements"] = []
        detail["columns"] = [
            _ordinary_column("name", "Name"),
            {**_ordinary_column(FORMULA, "Found in"), "useXpathExpression": True},
            _ordinary_column("village", "Recorded village"),
        ]
    return body


def test_inline_results_own_row_reads_on_the_signed_worker_route(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence,
):
    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (), tuple(
            casedata.CaseRecord(
                identity, "patient", identity, casedata.USER_ID, stamp, stamp, None, props,
            )
            for identity, props in (
                ("served", (("code", "keep"), ("village", "primary-value"))),
                ("missing", (("code", "without"),)),
                ("decoy", (("code", "unused"), ("village", "unsearched-value"))),
            )
        ),
    )
    taken = {}
    with apps.published(formplayer_documents["case-list-inline"], core_runner) as published:
        with apps.served(published, formplayer_runner, label="inline-results-column", change=_with_inline_columns,
                         database=database) as served:
            for code in ("keep", "without", "no-match"):
                with served.run(code):
                    web = apps.web(formplayer_runner, served)
                    opening = web.navigate(["0"])
                    assert screen_kind(opening) == "query", opening
                    query = _query_data(opening["queryKey"], {"code": code})
                    results = web.navigate(["0"], query_data=query)
                    row_ids = [row["id"] for row in results.get("entities") or []]
                    study = {"opening": opening, "results": results, "rows": row_ids}
                    if row_ids:
                        study["details"] = web.navigate(
                            [*results["selections"], row_ids[0]], query_data=query, route="get_details",
                        )
                    taken[code] = study
                    evidence("inline-result-columns", taken)
            assert not served.hq.failures(), served.hq.failures()
    assert taken["keep"]["rows"] == ["served"], taken
    assert taken["without"]["rows"] == ["missing"], taken
    assert taken["no-match"]["rows"] == [], taken
    shown = ["Name", "Found in", "Recorded village"]
    for state in taken.values():
        assert state["results"]["headers"] == shown, state
    keep = taken["keep"]
    assert keep["results"]["entities"][0]["data"] == ["served", "primary-value", "primary-value"], keep
    detail, = keep["details"]["details"]
    assert detail["headers"] == shown and detail["details"] == ["served", "primary-value", "primary-value"], detail
    without = taken["without"]
    assert without["results"]["entities"][0]["data"] == ["missing", "", ""], without
    detail, = without["details"]["details"]
    assert detail["headers"] == ["Name"] and detail["details"] == ["missing"], detail
    assert "details" not in taken["no-match"], taken["no-match"]


def test_inline_results_read_the_profile_selected_case_tree(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence,
):
    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        casedata.CaseRecord("home", "household", "Ada's home", casedata.USER_ID, stamp, stamp, None, ()),
        casedata.CaseRecord(
            "served", "patient", "Ada", casedata.USER_ID, stamp, stamp, "ext-007",
            (("code", "keep"), ("village", "  north  ")),
            (("parent", "household", "home", "child"),),
        ),
        casedata.CaseRecord(
            "control", "patient", "Unlinked control", casedata.USER_ID, stamp, stamp, None, (("code", "keep"),),
        ),
    ))
    current = "instance('results:inline')/results/case[@case_id = current()/@case_id]"
    formulas = {
        "Village": f"concat('[', {current}/village, ']')",
        "Connection": f"concat('[', {current}/index/parent/@relationship, ']')",
        "External id attribute": f"concat('[', {current}/@external_id, ']')",
        "External id element": f"concat('[', {current}/external_id, ']')",
        "Last modified": f"concat('[', {current}/last_modified, ']')",
    }
    observations = {}
    with apps.published(formplayer_documents["case-list-inline"], core_runner) as published, flags(
        replace(published.unit.configuration, flags=published.unit.configuration.flags | {"CUSTOM_PROPERTIES"}),
        published.unit.record,
    ):
        for indexed in (False, True):
            def configure(body):
                _with_inline_columns(body)
                properties = body.setdefault("profile", {}).setdefault("custom_properties", {})
                if indexed:
                    properties["cc-index-case-search-results"] = "yes"
                else:
                    properties.pop("cc-index-case-search-results", None)
                short = body["modules"][0]["case_details"]["short"]
                short["columns"] = [_ordinary_column("name", "Name")] + [
                    {**_ordinary_column(formula, label), "useXpathExpression": True}
                    for label, formula in formulas.items()
                ]

            label = "indexed" if indexed else "raw"
            with apps.served(published, formplayer_runner, label=label, change=configure,
                             database=database) as served, served.run(label):
                served.hq.capture_search_fixtures = True
                web = apps.web(formplayer_runner, served)
                opening = web.navigate(["0"])
                assert screen_kind(opening) == "query", opening
                results = web.navigate(["0"], query_data=_query_data(opening["queryKey"], {"code": "keep"}))
                evidence(f"inline-result-case-tree-{label}", {
                    "opening": opening, "results": results,
                    "searches": [{"params": search.params, "fixture": search.fixture.decode() if search.fixture else None}
                                 for search in served.hq.searches],
                })
                assert {entity["id"] for entity in results["entities"]} == {"served", "control"}, results
                entity = next(entity for entity in results["entities"] if entity["id"] == "served")
                observations[label] = dict(zip(results["headers"], entity["data"], strict=True))
    assert observations["indexed"]["Connection"] == "[child]", observations
    assert observations["raw"]["Connection"] == "[]", observations
    assert all(side["Village"] == "[north]" for side in observations.values()), observations
    assert observations["indexed"]["External id attribute"] == "[ext-007]", observations
    assert observations["raw"]["External id attribute"] == "[]", observations
    assert observations["indexed"]["Last modified"] == "[2025-12-01]", observations
    assert observations["raw"]["Last modified"] == "[2025-12-01T08:00:00.000000Z]", observations


@pytest.mark.parametrize("route", ["retained", "parent-first", "ordinary-casedb"])
def test_the_retained_visits_projection_needs_its_actual_inline_instance(
    hq, core_runner, formplayer_runner, evidence, route,
):
    row = next(row for row in load_variants() if row.id == "hq-search/visits-list-reads-the-inline-results")
    directory = HQ_APPS / row.base
    source = json.loads((directory / "app.json").read_bytes())
    menus = source["modules"]
    visits = menus[2]
    source["cloudcare_enabled"] = True
    if route == "parent-first":
        parents = menus[1]
        parents["case_type"] = "household"
        parents["case_details"]["short"]["filter"] = None
        parents["search_config"] = {}
        visits["parent_select"].update(active=True, module_id=parents["unique_id"])
    elif route == "ordinary-casedb":
        visits["search_config"] = {}

    stamp = "2025-12-01T08:00:00.000Z"

    def case(identity, kind, village, parent=None):
        return casedata.CaseRecord(
            identity, kind, identity, casedata.USER_ID, stamp, stamp, None,
            (("standing", "open"), ("village", village)),
            (("parent", "household", parent, "child"),) if parent else (),
        )

    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        case("first-home", "household", "wrong-parent-value"),
        case("second-home", "household", "another-parent-value"),
        case("served-client", "client", "north", "first-home"),
        case("other-client", "client", "north", "second-home"),
        case("outside-results", "client", "east", "first-home"),
    ))
    configuration = Configuration(
        flags={"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM",
               "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE", "LOOKUP_TABLES"},
        case_search_enabled=True,
    )
    def with_comparison_columns(body):
        details = body["modules"][2]["case_details"]
        projected = details["short"]["columns"][1]
        assert projected["field"] == FORMULA and projected["useXpathExpression"]
        details["short"]["columns"].append(_ordinary_column("village", "Recorded village"))
        details["long"]["columns"].extend([projected, _ordinary_column("village", "Recorded village")])

    with hq_check(configuration) as (unit, _):
        with unit.operation("inline-results:authored", row.id.encode()):
            operations.save_authored_tables(unit, json.loads((directory / "tables.json").read_bytes()))
            app_id = operations.save_authored_app(unit, source, ())
        assert row.change["op"] == "named"
        authoring = Authoring(unit, {}, base=row.base, operation=unit.operation)
        named_change(row.change["name"])(authoring, app_id)
        if route == "ordinary-casedb":
            with pytest.raises(ReleaseRefused, match="case search instance used in casedb case details") as refused:
                with serve(unit, None, app_id, runner=formplayer_runner, database=database):
                    pytest.fail("HQ released ordinary casedb details depending on unattached Search results")
            evidence("retained-inline-columns", {"refusal": str(refused.value)})
            return
        with serve(unit, None, app_id, runner=formplayer_runner, database=database,
                   change=with_comparison_columns) as served, served.run(route):
            web = apps.web(formplayer_runner, served)
            opening = web.navigate(["2"])
            screens = {"opening": opening}
            evidence("retained-inline-columns", screens)
            path = opening["selections"]
            if route == "parent-first":
                assert screen_kind(opening) == "entities", opening
                assert {item["id"] for item in opening["entities"]} == {"first-home", "second-home"}, opening
                assert not served.hq.searches
                path = [*path, "first-home"]
                opening = web.navigate(path)
                screens["afterParent"] = opening
                evidence("retained-inline-columns", screens)
            query = {}
            if screen_kind(opening) == "query":
                query = _query_data(opening["queryKey"], {})
                results = web.navigate(path, query_data=query)
            else:
                results = opening
            screens["results"] = results
            row_ids = [item["id"] for item in results.get("entities") or []]
            screens["rows"] = row_ids
            evidence("retained-inline-columns", screens)
            if "served-client" in row_ids:
                screens["details"] = web.navigate(
                    [*results["selections"], "served-client"], query_data=query, route="get_details",
                )
            screens["requested"] = [item.params for item in served.hq.searches]
            evidence("retained-inline-columns", screens)
            expected = {"served-client"} if route == "parent-first" else {"served-client", "other-client"}
            assert set(row_ids) == expected, screens
            assert results["headers"] == ["Name", "Found in", "Recorded village"], screens
            assert all(item["data"] == [item["id"], "north", "north"] for item in results["entities"]), screens
            detail, = screens["details"]["details"]
            assert detail["headers"] == results["headers"] and detail["details"] == ["served-client", "north", "north"]
            request, = served.hq.searches
            expected_filters = ("village = 'north'",)
            if route == "parent-first":
                expected_filters += ("ancestor-exists(parent, @case_type='household')",)
            assert request.values("_xpath_query") == expected_filters, screens
            assert not served.hq.failures(), served.hq.failures()


def test_retained_advanced_inline_search_uses_a_manual_entry_instead_of_a_query(hq):
    from lxml import etree

    from proof.matrix import ops
    from proof.matrix.registry import base

    variant = next(row for row in load_variants() if row.id == "hq-advanced/advanced-menu-whose-forms-read-the-search")
    with hq_check(Configuration(flags={"CASE_SEARCH_ADVANCED"}, case_search_enabled=True)) as (state, _):
        authoring = Authoring(state, {}, variant.base, operation=state.operation)
        app_id = base(variant.base).build(authoring)
        ops.set_json(authoring, app_id, variant.change["pointer"], variant.change["value"])
        app = operations.held_app(state, app_id)
        menu = app.modules[1]
        assert not menu.root_module_id
        assert menu.search_config.inline_search and menu.search_config.auto_launch
        assert menu.forms[0].requires_case()
        suite = etree.fromstring(app.create_suite())
        entry, = suite.xpath("./entry[form=$xmlns]", xmlns=menu.forms[0].xmlns)
        assert entry.xpath("./session/datum[@nodeset]")
        assert not entry.xpath("./session/query")
        assert entry.xpath("./post")


def test_retained_advanced_manual_loads_keep_their_selected_link_beside_a_second_writer(hq):
    from lxml import etree

    from proof.matrix.registry import base

    with hq_check(Configuration()) as (state, _):
        authoring = Authoring(state, {}, "hq-advanced", operation=state.operation)
        app_id = base("hq-advanced").build(authoring)
        named_change("open_member_with_hyphenated_parent_index")(authoring, app_id)
        app = operations.held_app(state, app_id)
        assert app.modules[1].forms[0].actions.open_cases[0].case_indices[0].reference_id == "my-parent"
        suite = etree.fromstring(app.create_suite())
        for module in app.modules[1:3]:
            form = module.forms[0]
            assert form.actions.load_update_cases[1].case_index.reference_id == "parent"
            entry, = suite.xpath("./entry[form=$xmlns]", xmlns=form.xmlns)
            nodeset, = entry.xpath("./session/datum[@id='case_id_load_member1']/@nodeset")
            assert "[index/parent=" in nodeset and "my-parent" not in nodeset


def test_inline_results_draw_a_random_list_filter_for_each_case_on_each_load(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence,
):
    """A searching menu's list filter of ``random() > 0.5`` over an inline Search's results: HQ's build puts the
    filter on the results nodeset (``entries.py::EntriesHelper.get_datum_meta_module``, the inline arm, which is not
    a case search endpoint's), never in the request (``remote_requests.py::_build_datum_nodeset``), and Formplayer
    tests each result with a fresh ``XPathRandomFunc`` draw as it builds the list. All 24 results found, the list
    keeps a strict, non-empty share on every request (a single draw for the list keeps all or none) and a different
    share across requests. Plausible failure: HQ's search reads the filter and refuses the call, or the list draws
    once."""
    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (), tuple(
            casedata.CaseRecord(
                f"drawn-{i}", "patient", f"drawn-{i}", casedata.USER_ID, stamp, stamp, None, (("code", "keep"),),
            )
            for i in range(24)
        ),
    )
    every = {case.case_id for case in database.cases}

    def with_random_filter(body):
        _with_inline_columns(body)
        body["modules"][0]["case_details"]["short"]["filter"] = "random() > 0.5"
        return body

    loads = []
    with apps.published(formplayer_documents["case-list-inline"], core_runner) as published:
        with apps.served(published, formplayer_runner, label="inline-random-filter", change=with_random_filter,
                         database=database) as served:
            with served.run("random-filter"):
                web = apps.web(formplayer_runner, served)
                for _ in range(8):
                    opening = web.navigate(["0"])
                    assert screen_kind(opening) == "query", opening
                    # One page holds every result the request keeps (Web Apps' own page size is ten).
                    results = web.navigate(
                        ["0"], query_data=_query_data(opening["queryKey"], {"code": "keep"}), cases_per_page=50,
                    )
                    assert screen_kind(results) == "entities", results
                    assert results["pageCount"] <= 1, results
                    loads.append(sorted(row["id"] for row in results.get("entities") or []))
            assert not served.hq.failures(), served.hq.failures()
    evidence("inline-random-filter-loads", {"every": sorted(every), "loads": loads})
    assert all(set(kept) <= every for kept in loads), loads
    assert all(0 < len(kept) < len(every) for kept in loads), loads
    assert len({tuple(kept) for kept in loads}) > 1, loads
