"""Android Search lists with a missing answer or a failed calculation, with and without optimized loading."""

from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.android import observe
from proof.android.test_case_list_moments import _texts
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.observe import casedata, services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq

COMMAND = "search_command.m0"
# Core's default ascending order puts blanks first. A digit precedes the '<' of an
# error and a letter follows it, so neither a blank nor a case name can stand in for the error.
STATUS_NAMES = ("Ada", "Zulu", "1 Oak")
PROMPT_ROWS = "instance('search-input:results')/input/field"
PROMPT = f"{PROMPT_ROWS}[@name = 'village']"
# Nova guards a value handed to concat by counting all rows. An explicit string(input)
# consumes the named node directly (fromExpression.ts::emitExpression).
GUARDED_PROMPT = f"if(count({PROMPT_ROWS}) > 0, {PROMPT}, '')"
# Text.evaluate sets the outer template as the source for both the load alert and AsyncEntity's cell.
ERROR_SOURCE = "The problem was located in $calculated_property:\n"
MISSING_INPUT = "Instance referenced by instance(search-input:results)/input/field"
MISSING_VILLAGE = MISSING_INPUT + "[@name = 'village'] has not been loaded"
MISSING_ROWS = MISSING_INPUT + " has not been loaded"
# Neither calculation reads the absent input. XPathChecksumFunc.verhoeffChecksum reads Zulu backwards.
OVERFLOW = (
    "selected-at(case_name, 1)",
    "Attempting to select element 1 of a list with only 1 elements.",
)
CHECKSUM = (
    "checksum('verhoeff', case_name)",
    "unsupported construct [Illegal character 'u' in input for Xpath function checksum()]",
)
UNASSIGNED = (
    "instance('commcaresession')/session/user/data/commcare_location_id",
    "Logic references instance(commcaresession)/session/user/data/commcare_location_id"
    " which is not a valid question or value.",
)
TWO_NAMES = (
    "string(instance('results')/results/case[true()]/case_name)",
    "XPath nodeset has more than one node [instance(results)/results/case[1]/case_name[1];"
    "instance(results)/results/case[2]/case_name[1]]; cannot convert multiple nodes to a raw value."
    " Refine path expression to match only one node.",
)


def _check_loading(element, mode):
    for flag, enabled_by in (("lazy_loading", "lazy_load"), ("cache_enabled", "cache")):
        expected = "true" if mode == enabled_by else "false"
        assert element.get(flag, "false").lower() == expected, etree.tostring(element)


def _check_search_detail(archive, formula, status_mode, village_mode, status_first):
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
    [session] = suite.xpath("./remote-request[command/@id=$command]/session", command=COMMAND)
    assert session.xpath("./query/@storage-instance") == ["results"]
    [detail_id] = session.xpath("./datum/@detail-select")
    [detail] = suite.xpath("./detail[@id=$key]", key=detail_id)
    first, second, *others = detail.findall("field")
    status, name = (first, second) if status_first else (second, first)
    _check_loading(detail, village_mode or status_mode)
    _check_loading(name, None)
    _check_loading(status, status_mode)
    if village_mode:
        [village] = others
        _check_loading(village, village_mode)
        assert not village.xpath("./sort|@sort")
    else:
        assert not others
    assert name.xpath("./template/text/xpath/@function") == ["case_name"]
    assert status.xpath("./template/text/xpath/@function") == ["$calculated_property"]
    calculation = "./text/xpath/variable[@name='calculated_property']/xpath/@function"
    assert status.find("template").xpath(calculation) == [formula]
    assert not second.xpath("./sort|@sort")
    [sort] = first.findall("sort")
    assert (sort.get("order"), sort.get("direction"), sort.get("type")) == ("1", "ascending", "string")
    if status_first:
        assert sort.xpath("./text/xpath/@function") == ["$calculated_property"]
        assert sort.xpath(calculation) == [formula]
    else:
        assert sort.xpath("./text/xpath/@function") == ["case_name"]


def _search_results(
    document, evidence, names, evaluate_on, *, expression, status_mode=None, village_mode=None, status_first=False,
):
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    cases = tuple(
        replace(client, case_id=f"result-{index:02d}", name=name, properties=(("village", "north"),), indices=())
        for index, name in enumerate(names)
    )
    otherwise = "case_name" if status_first else "'Ready'"
    formula = (
        "if(count(current()/../../results) > 0, "
        f"if(case_name = '{evaluate_on}', concat('ZZZ', {expression}), {otherwise}), case_name)"
    )
    optimized = bool(status_mode or village_mode)
    failed_sort = optimized and status_first and evaluate_on in names

    def configure(config):
        config = enable_address_search(config)
        return replace(config, flags=config.flags | {"CASE_LIST_OPTIMIZATIONS"}) if optimized else config

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        from proof.matrix.bases.case_lists import _column, save_list
        from proof.matrix.bases.search import field, save_search

        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        app = operations.held_app(project.unit, project.app_id)
        app.modules = app.modules[:1]
        app.cloudcare_enabled = False
        app.modules[0].show_case_list_optimization_options = optimized
        app.save()
        save_search(author, project.app_id, 0, fields=[field("village", "Village")], auto_launch=True)
        name = _column("name", "Name")
        status = _column(formula, "Status", useXpathExpression=True)
        if status_mode:
            status["optimization"] = status_mode
        columns = [status, name] if status_first else [name, status]
        if village_mode:
            columns.append(_column("village", "Village", useXpathExpression=True, optimization=village_mode))
        # Results calculations can supply the implicit first-column order. Nova forbids an
        # authored sort on them. Let HQ's details.py::get_default_sort_elements choose the key.
        save_list(author, project.app_id, 0, filter="", sort_elements=[], columns=columns)
        with project.released(services.formplayer(), database=replace(seed, cases=cases)) as release:
            archive = observe.release_archive(release)
            _check_search_detail(archive, formula, status_mode, village_mode, status_first)
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=f"search-status-{evaluate_on}", archive=archive, commands=[COMMAND],
                search_answers={"results": {"village": "north"}}, views=True,
                searches=["zulu", "ada", "invalid", "Ready"] if optimized and not failed_sort else None,
                synchronous_filter_terms=("zulu", "ada", "oak", "invalid") if failed_sort else None,
            )
            answer = blobs.get_json(record["answer"])
    walk = answer.get("walks", {}).get(COMMAND)
    evidence(
        {"walk": walk, "completed": answer.get("completedSearches"), "hq": blobs.get_json(record["hq"])}
    )
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    assert walk and "raised" not in walk, walk
    assert answer["completedSearches"] == [
        {"query": "results", "submitted": {"village": "north"},
         "sources": {"results": True, "search-input:results": False}},
    ]
    step = next(step for step in walk["steps"] if step["screen"] == "EntitySelectActivity")
    return cases, walk, step


@pytest.mark.reader("android")
@pytest.mark.parametrize(
    ("status_first", "evaluate_on", "expression", "diagnostic"),
    [
        pytest.param(True, "Absent", GUARDED_PROMPT, None, id="unreached-status-sort"),
        pytest.param(True, "Ada", GUARDED_PROMPT, MISSING_ROWS, id="first-row-status-sort"),
        pytest.param(False, "Absent", PROMPT, None, id="unreached"),
        pytest.param(False, "Ada", PROMPT, MISSING_VILLAGE, id="first-row"),
        pytest.param(False, "Zulu", PROMPT, MISSING_VILLAGE, id="past-first-page"),
        pytest.param(False, "Zulu", *OVERFLOW, id="past-first-page-selected-at"),
        pytest.param(False, "Zulu", *CHECKSUM, id="past-first-page-checksum"),
    ],
)
def test_android_loads_plain_search_cells_beyond_the_first_page(
    android_documents, hq, android_walk_evidence, status_first, evaluate_on, expression, diagnostic,
):
    """A failed loader never gives the reader an adapter to draw, even for a failure off screen."""
    # With a blank answer Ada's ZZZ would sort past the first page. With Name first,
    # Zulu is already there. Reuse the middle name to limit per-word search probes.
    names = ("Ada",) + ("Bea",) * 49 + ("Zulu",)
    cases, walk, step = _search_results(
        android_documents["hq-search"], android_walk_evidence, names, evaluate_on,
        expression=expression, status_first=status_first,
    )
    listing = step["list"]
    if diagnostic is None:
        assert [_texts(cell) for cell in listing["header"][0]["children"]] == (
            ["Status", "Name"] if status_first else ["Name", "Status"]
        )
        assert set(listing["order"]) == {case.case_id for case in cases}
        assert listing["order"][50] == cases[-1].case_id
        assert [[_texts(cell) for cell in row["children"]] for row in listing["rows"]] == [
            [name, name] if status_first else [name, "Ready"] for name in names
        ]
    else:
        assert listing is None and step["alert"]["title"] == "List failed to load", step
        assert step["alert"]["msg"].endswith(f"Error: {ERROR_SOURCE}{diagnostic}."), step
        assert not any(item.get("form", {}).get("loaded") for item in walk["steps"]), walk


def _check_name_filters(listing):
    for setting in ("fuzzyOn", "fuzzyOff"):
        matches = listing["searches"][setting]
        assert matches["zulu"] == ["Zulu"] and matches["ada"] == ["Ada"], matches


@pytest.mark.reader("android")
def test_android_filters_a_cached_status_sort_when_no_row_needs_the_answer(
    android_documents, hq, android_walk_evidence,
):
    """With no failed sort key the same reader can switch from Zulu to Ada even with fuzzy matching."""
    cases, _, step = _search_results(
        android_documents["hq-search"], android_walk_evidence, STATUS_NAMES, "Absent",
        status_mode="cache", status_first=True, expression=GUARDED_PROMPT,
    )
    listing = step["list"]
    assert listing and not listing["alert"], step
    ada, zulu, oak = cases
    assert listing["count"] == 3
    assert listing["order"] == [oak.case_id, ada.case_id, zulu.case_id]
    assert [[_texts(cell) for cell in row["children"]] for row in listing["rows"]] == [
        ["1 Oak", "1 Oak"], ["Ada", "Ada"], ["Zulu", "Zulu"],
    ]
    _check_name_filters(listing)
    assert listing["searches"]["fuzzyOff"]["invalid"] == []


@pytest.mark.reader("android")
@pytest.mark.parametrize(
    ("status_mode", "village_mode", "status_first", "expression", "diagnostic"),
    [
        pytest.param("cache", None, False, PROMPT, MISSING_VILLAGE, id="cached-status"),
        pytest.param("cache", None, True, PROMPT, MISSING_VILLAGE, id="cached-status-sort"),
        pytest.param("cache", None, True, GUARDED_PROMPT, MISSING_ROWS, id="guarded-cached-status-sort"),
        pytest.param("cache", None, True, *OVERFLOW, id="cached-status-sort-selected-at"),
        pytest.param("cache", None, True, *CHECKSUM, id="cached-status-sort-checksum"),
        pytest.param("cache", None, True, *UNASSIGNED, id="cached-status-sort-unassigned"),
        pytest.param("cache", None, False, *TWO_NAMES, id="cached-status-two-names"),
        pytest.param("lazy_load", None, False, PROMPT, MISSING_VILLAGE, id="deferred-status"),
        pytest.param("lazy_load", None, False, GUARDED_PROMPT, MISSING_ROWS, id="guarded-deferred-status"),
        pytest.param("lazy_load", None, False, f"string({PROMPT})", MISSING_VILLAGE, id="string-deferred-status"),
        pytest.param(None, "lazy_load", False, PROMPT, MISSING_VILLAGE, id="deferred-neighbor"),
        pytest.param(None, "cache", False, PROMPT, MISSING_VILLAGE, id="cached-neighbor"),
    ],
)
def test_android_optimized_search_shows_the_error_only_in_the_failing_cell(
    android_documents, hq, android_walk_evidence, status_mode, village_mode, status_first, expression, diagnostic,
):
    """The same list shows Ada's value and Zulu's error, even when only Village is optimized."""
    names = STATUS_NAMES if status_first else ("Ada", "Zulu")
    cases, _, step = _search_results(
        android_documents["hq-search"], android_walk_evidence, names, "Zulu",
        status_mode=status_mode, village_mode=village_mode, status_first=status_first, expression=expression,
    )
    listing = step["list"]
    assert listing and not listing["alert"], step
    assert listing["count"] == len(cases)
    headers = ["Status", "Name"] if status_first else ["Name", "Status"]
    ada, zulu = cases[0].case_id, cases[1].case_id
    error = f"<invalid xpath: {ERROR_SOURCE}{diagnostic}>"
    if status_first:
        oak = cases[2].case_id
        expected = [(oak, ["1 Oak", "1 Oak"]), (zulu, [error, "Zulu"]), (ada, ["Ada", "Ada"])]
    else:
        expected = [(ada, ["Ada", "Ready"]), (zulu, ["Zulu", error])]
    if village_mode:
        headers.append("Village")
        for _, row in expected:
            row.append("north")
    assert [_texts(cell) for cell in listing["header"][0]["children"]] == headers
    assert [
        (key, [_texts(cell) for cell in row["children"]])
        for key, row in zip(listing["order"], listing["rows"], strict=True)
    ] == expected

    if status_first:
        # "invalid" matches Status before Core needs its missing sortDataPieces. Only
        # exact filtering can pass that field to find "zulu" in the later Name column.
        # Even the earlier row's "oak" match cannot escape a later failure.
        assert "searches" not in listing
        stopped = {
            "raised": "java.lang.NullPointerException",
            "at": "org.commcare.util.EntitySortUtil.sortEntities",
        }
        assert listing["synchronousFilters"] == {
            "fuzzyOff": {"zulu": [zulu], "ada": [ada], "oak": [oak], "invalid": [zulu]},
            "fuzzyOn": {"zulu": stopped, "ada": stopped, "oak": stopped, "invalid": [zulu]},
        }
    else:
        _check_name_filters(listing)
        # AsyncEntity.getSortField falls back to the visible text of an unsorted, uncached
        # field only when another column turns on caching for this detail.
        exact = listing["searches"]["fuzzyOff"]
        if village_mode == "cache":
            assert exact["invalid"] == ["Zulu"] and exact["Ready"] == ["Ada"], exact
        else:
            assert exact["invalid"] == exact["Ready"] == [], exact
