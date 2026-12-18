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
from proof.matrix.bases.case_lists import _column, _sort, save_list
from proof.matrix.bases.search import field, save_search
from proof.observe import casedata, services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq

COMMAND = "search_command.m0"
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


def _check_loading(element, mode):
    for flag, enabled_by in (("lazy_loading", "lazy_load"), ("cache_enabled", "cache")):
        expected = "true" if mode == enabled_by else "false"
        assert element.get(flag, "false").lower() == expected, etree.tostring(element)


def _check_search_detail(archive, formula, status_mode, village_mode, sort_status):
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
    [session] = suite.xpath("./remote-request[command/@id=$command]/session", command=COMMAND)
    assert session.xpath("./query/@storage-instance") == ["results"]
    [detail_id] = session.xpath("./datum/@detail-select")
    [detail] = suite.xpath("./detail[@id=$key]", key=detail_id)
    name, status, *others = detail.findall("field")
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
    ordered, unordered = (status, name) if sort_status else (name, status)
    assert not unordered.xpath("./sort|@sort")
    [sort] = ordered.findall("sort")
    assert (sort.get("order"), sort.get("direction")) == ("1", "ascending")
    if sort_status:
        assert sort.xpath("./text/xpath/@function") == ["$calculated_property"]
        assert sort.xpath(calculation) == [formula]
    else:
        assert sort.xpath("./text/xpath/@function") == ["case_name"]


def _search_results(
    document, evidence, names, evaluate_on, *, expression, status_mode=None, village_mode=None, sort_status=False,
):
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    cases = tuple(
        replace(client, case_id=f"result-{index:02d}", name=name, properties=(("village", "north"),), indices=())
        for index, name in enumerate(names)
    )
    formula = (
        "if(count(current()/../../results) > 0, "
        f"if(case_name = '{evaluate_on}', concat('ZZZ', {expression}), 'Ready'), case_name)"
    )
    optimized = bool(status_mode or village_mode)
    failed_sort = sort_status and evaluate_on in names

    def configure(config):
        config = enable_address_search(config)
        return replace(config, flags=config.flags | {"CASE_LIST_OPTIMIZATIONS"}) if optimized else config

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        app = operations.held_app(project.unit, project.app_id)
        app.modules = app.modules[:1]
        app.cloudcare_enabled = False
        app.modules[0].show_case_list_optimization_options = optimized
        app.save()
        save_search(author, project.app_id, 0, fields=[field("village", "Village")], auto_launch=True)
        columns = [_column("name", "Name"), _column(formula, "Status", useXpathExpression=True)]
        if status_mode:
            columns[1]["optimization"] = status_mode
        if village_mode:
            columns.append(_column("village", "Village", useXpathExpression=True, optimization=village_mode))
        sort_key = "_cc_calculated_1" if sort_status else "name"
        sorts = [_sort(sort_key, "plain", "ascending", "last")] if optimized else []
        save_list(author, project.app_id, 0, filter="", sort_elements=sorts, columns=columns)
        with project.released(services.formplayer(), database=replace(seed, cases=cases)) as release:
            archive = observe.release_archive(release)
            _check_search_detail(archive, formula, status_mode, village_mode, sort_status)
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=f"search-status-{evaluate_on}", archive=archive, commands=[COMMAND],
                search_answers={"results": {"village": "north"}}, views=True,
                searches=["zulu", "ada", "invalid", "Ready"] if optimized and not failed_sort else None,
                synchronous_filter_terms=("zulu", "ada", "invalid") if failed_sort else None,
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
    ("evaluate_on", "expression", "diagnostic"),
    [
        pytest.param("Absent", PROMPT, None, id="unreached"),
        pytest.param("Ada", PROMPT, MISSING_VILLAGE, id="first-row"),
        pytest.param("Zulu", PROMPT, MISSING_VILLAGE, id="past-first-page"),
        pytest.param("Zulu", *OVERFLOW, id="past-first-page-selected-at"),
        pytest.param("Zulu", *CHECKSUM, id="past-first-page-checksum"),
    ],
)
def test_android_loads_unsorted_search_cells_beyond_the_first_page(
    android_documents, hq, android_walk_evidence, evaluate_on, expression, diagnostic,
):
    """A failed loader never gives the reader an adapter to draw, even for a failure off screen."""
    # Reuse the middle name to keep the reader's per-word fuzzy search probes small.
    names = ("Ada",) + ("Bea",) * 49 + ("Zulu",)
    cases, walk, step = _search_results(
        android_documents["hq-search"], android_walk_evidence, names, evaluate_on, expression=expression,
    )
    listing = step["list"]
    if diagnostic is None:
        assert [_texts(cell) for cell in listing["header"][0]["children"]] == ["Name", "Status"]
        assert set(listing["order"]) == {case.case_id for case in cases}
        assert listing["order"][50] == cases[-1].case_id
        assert [[_texts(cell) for cell in row["children"]] for row in listing["rows"]] == [
            [name, "Ready"] for name in names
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
        android_documents["hq-search"], android_walk_evidence, ("Ada", "Zulu"), "Absent",
        status_mode="cache", sort_status=True, expression=GUARDED_PROMPT,
    )
    listing = step["list"]
    assert listing and not listing["alert"], step
    # Both sort keys are Ready. Either order of equal keys is valid.
    assert listing["count"] == 2
    assert {
        key: [_texts(cell) for cell in row["children"]]
        for key, row in zip(listing["order"], listing["rows"], strict=True)
    } == {case.case_id: [case.name, "Ready"] for case in cases}
    _check_name_filters(listing)
    exact = listing["searches"]["fuzzyOff"]
    assert sorted(exact["Ready"]) == ["Ada", "Zulu"] and exact["invalid"] == [], exact


@pytest.mark.reader("android")
@pytest.mark.parametrize(
    ("status_mode", "village_mode", "sort_status", "expression", "diagnostic"),
    [
        pytest.param("cache", None, False, PROMPT, MISSING_VILLAGE, id="cached-status"),
        pytest.param("cache", None, True, PROMPT, MISSING_VILLAGE, id="cached-status-sort"),
        pytest.param("cache", None, True, GUARDED_PROMPT, MISSING_ROWS, id="guarded-cached-status-sort"),
        pytest.param("cache", None, True, *OVERFLOW, id="cached-status-sort-selected-at"),
        pytest.param("cache", None, True, *CHECKSUM, id="cached-status-sort-checksum"),
        pytest.param("lazy_load", None, False, PROMPT, MISSING_VILLAGE, id="deferred-status"),
        pytest.param("lazy_load", None, False, GUARDED_PROMPT, MISSING_ROWS, id="guarded-deferred-status"),
        pytest.param("lazy_load", None, False, f"string({PROMPT})", MISSING_VILLAGE, id="string-deferred-status"),
        pytest.param(None, "lazy_load", False, PROMPT, MISSING_VILLAGE, id="deferred-neighbor"),
        pytest.param(None, "cache", False, PROMPT, MISSING_VILLAGE, id="cached-neighbor"),
    ],
)
def test_android_optimized_search_shows_the_error_only_in_the_failing_cell(
    android_documents, hq, android_walk_evidence, status_mode, village_mode, sort_status, expression, diagnostic,
):
    """The same list shows Ada's value and Zulu's error, even when only Village is optimized."""
    cases, _, step = _search_results(
        android_documents["hq-search"], android_walk_evidence, ("Ada", "Zulu"), "Zulu",
        status_mode=status_mode, village_mode=village_mode, sort_status=sort_status, expression=expression,
    )
    listing = step["list"]
    assert listing and not listing["alert"], step
    assert listing["count"] == 2
    assert [_texts(cell) for cell in listing["header"][0]["children"]] == (
        ["Name", "Status", "Village"] if village_mode else ["Name", "Status"]
    )
    # The error starts with '<', before Ready in ascending order. Empty values would sort last.
    error = f"<invalid xpath: {ERROR_SOURCE}{diagnostic}>"
    expected = [(cases[0].case_id, ["Ada", "Ready"]), (cases[1].case_id, ["Zulu", error])]
    if sort_status:
        expected.reverse()
    if village_mode:
        for _, row in expected:
            row.append("north")
    assert [
        (key, [_texts(cell) for cell in row["children"]])
        for key, row in zip(listing["order"], listing["rows"], strict=True)
    ] == expected

    if sort_status:
        # AsyncEntity.evaluateSortData leaves sortDataPieces null on an error. A subsequent
        # fuzzy filter reaches the missing pieces only if neither the name nor the error text matches.
        # Call Core on the reader thread after observing Android's opening layout and order.
        assert "searches" not in listing
        assert listing["synchronousFilters"] == {
            "fuzzyOff": {"zulu": ["Zulu"], "ada": ["Ada"], "invalid": ["Zulu"]},
            "fuzzyOn": {
                "zulu": ["Zulu"],
                "invalid": ["Zulu"],
                "ada": {
                    "raised": "java.lang.NullPointerException",
                    "at": "org.commcare.util.EntitySortUtil.sortEntities",
                },
            },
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
