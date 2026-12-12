"""Android Search lists with a missing answer in a calculated cell, with and without optimized loading."""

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
PROMPT = "instance('search-input:results')/input/field[@name = 'village']"
# Text.evaluate sets the outer template as the source before AsyncEntity catches the missing instance.
INVALID_STATUS = (
    "<invalid xpath: The problem was located in $calculated_property:\n"
    "Instance referenced by instance(search-input:results)/input/field[@name = 'village'] has not been loaded>"
)


def _check_loading(element, mode):
    for flag, enabled_by in (("lazy_loading", "lazy_load"), ("cache_enabled", "cache")):
        expected = "true" if mode == enabled_by else "false"
        assert element.get(flag, "false").lower() == expected, etree.tostring(element)


def _check_search_detail(archive, formula, status_mode, defer_village, sort_status):
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
    [session] = suite.xpath("./remote-request[command/@id=$command]/session", command=COMMAND)
    assert session.xpath("./query/@storage-instance") == ["results"]
    [detail_id] = session.xpath("./datum/@detail-select")
    [detail] = suite.xpath("./detail[@id=$key]", key=detail_id)
    name, status, *others = detail.findall("field")
    _check_loading(detail, "lazy_load" if defer_village else status_mode)
    _check_loading(name, None)
    _check_loading(status, status_mode)
    if defer_village:
        [village] = others
        _check_loading(village, "lazy_load")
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
    document, evidence, names, needs_answer, *, status_mode=None, defer_village=False, sort_status=False,
):
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    cases = tuple(
        replace(client, case_id=f"result-{index:02d}", name=name, properties=(("village", "north"),), indices=())
        for index, name in enumerate(names)
    )
    formula = (
        "if(count(current()/../../results) > 0, "
        f"if(case_name = '{needs_answer}', concat('ZZZ', {PROMPT}), 'Ready'), case_name)"
    )
    optimized = bool(status_mode or defer_village)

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
        if defer_village:
            columns.append(_column("village", "Village", useXpathExpression=True, optimization="lazy_load"))
        sorts = [_sort("_cc_calculated_1", "plain", "ascending", "last")] if sort_status else []
        save_list(author, project.app_id, 0, filter="", sort_elements=sorts, columns=columns)
        with project.released(services.formplayer(), database=replace(seed, cases=cases)) as release:
            archive = observe.release_archive(release)
            _check_search_detail(archive, formula, status_mode, defer_village, sort_status)
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=f"search-status-{needs_answer}", archive=archive, commands=[COMMAND],
                search_answers={"results": {"village": "north"}}, views=True,
                searches=["zulu", "ada"] if optimized else None,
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
@pytest.mark.parametrize("needs_answer", ["Absent", "Ada", "Zulu"], ids=["unreached", "first-row", "past-first-page"])
def test_android_loads_unsorted_search_cells_beyond_the_first_page(
    android_documents, hq, android_walk_evidence, needs_answer,
):
    """Change only which case takes the branch. A failed loader never gives the reader an adapter to draw."""
    # Reuse the middle name to keep the reader's per-word fuzzy search probes small.
    names = ("Ada",) + ("Bea",) * 49 + ("Zulu",)
    cases, walk, step = _search_results(android_documents["hq-search"], android_walk_evidence, names, needs_answer)
    listing = step["list"]
    if needs_answer == "Absent":
        assert [_texts(cell) for cell in listing["header"][0]["children"]] == ["Name", "Status"]
        assert set(listing["order"]) == {case.case_id for case in cases}
        assert listing["order"][50] == cases[-1].case_id
        assert [[_texts(cell) for cell in row["children"]] for row in listing["rows"]] == [
            [name, "Ready"] for name in names
        ]
    else:
        assert listing is None and step["alert"]["title"] == "List failed to load", step
        message = step["alert"]["msg"]
        assert "instance(search-input:results)" in message and "has not been loaded" in message, step
        assert not any(item.get("form", {}).get("loaded") for item in walk["steps"]), walk


@pytest.mark.reader("android")
@pytest.mark.parametrize(
    ("status_mode", "defer_village", "sort_status"),
    [
        pytest.param("cache", False, False, id="cached-status"),
        pytest.param("cache", False, True, id="cached-status-sort"),
        pytest.param("lazy_load", False, False, id="deferred-status"),
        pytest.param(None, True, False, id="deferred-neighbor"),
    ],
)
def test_android_optimized_search_shows_the_error_only_in_the_cell_that_reads_an_answer(
    android_documents, hq, android_walk_evidence, status_mode, defer_village, sort_status,
):
    """The same list shows Ada's guarded value and Zulu's error, even when only Village is deferred."""
    cases, _, step = _search_results(
        android_documents["hq-search"], android_walk_evidence, ("Ada", "Zulu"), "Zulu",
        status_mode=status_mode, defer_village=defer_village, sort_status=sort_status,
    )
    listing = step["list"]
    assert listing and not listing["alert"], step
    assert [_texts(cell) for cell in listing["header"][0]["children"]] == (
        ["Name", "Status", "Village"] if defer_village else ["Name", "Status"]
    )
    # The error starts with '<', before Ready in ascending order. Empty values would sort last.
    expected = [(cases[0].case_id, ["Ada", "Ready"]), (cases[1].case_id, ["Zulu", INVALID_STATUS])]
    if sort_status:
        expected.reverse()
    if defer_village:
        for _, row in expected:
            row.append("north")
    assert [
        (key, [_texts(cell) for cell in row["children"]])
        for key, row in zip(listing["order"], listing["rows"], strict=True)
    ] == expected

    # Filtering happens on fresh lists after the initial draw. AsyncEntity.evaluateSortData leaves
    # sortDataPieces unset on a failed sort. EntitySortUtil's fuzzy filter then cannot post its next
    # result, so the adapter still shows the previous match. The exact filter can switch to Ada.
    searches = listing["searches"]
    assert searches["fuzzyOff"]["zulu"] == searches["fuzzyOn"]["zulu"] == ["Zulu"]
    assert searches["fuzzyOff"]["ada"] == ["Ada"]
    assert searches["fuzzyOn"]["ada"] == (["Zulu"] if sort_status else ["Ada"])
