"""Does an Android Search list fail when only a cell beyond Preview's first 50 rows needs a Search answer?"""

from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.android import observe
from proof.android.test_case_list_moments import _texts
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.matrix.bases.case_lists import _column, save_list
from proof.matrix.bases.search import field, save_search
from proof.observe import casedata, services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq

COMMAND = "search_command.m0"
PROMPT = "instance('search-input:results')/input/field[@name = 'village']"


def _check_search_detail(archive, formula):
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
    [session] = suite.xpath("./remote-request[command/@id=$command]/session", command=COMMAND)
    assert session.xpath("./query/@storage-instance") == ["results"]
    [detail_id] = session.xpath("./datum/@detail-select")
    [detail] = suite.xpath("./detail[@id=$key]", key=detail_id)
    name, status = detail.findall("field")
    for element in (detail, name, status):
        for flag in ("lazy_loading", "cache_enabled"):
            assert element.get(flag, "false").lower() == "false", etree.tostring(element)
    assert name.xpath("./template/text/xpath/@function") == ["case_name"]
    [sort] = name.findall("sort")
    assert (sort.get("order"), sort.get("direction")) == ("1", "ascending")
    assert sort.xpath("./text/xpath/@function") == ["case_name"]
    assert not status.xpath("./sort|@sort")
    assert status.xpath("./template/text/xpath/variable[@name='calculated_property']/xpath/@function") == [formula]


@pytest.mark.reader("android")
@pytest.mark.parametrize("needs_answer", ["Absent", "Ada", "Zulu"], ids=["unreached", "first-row", "past-first-page"])
def test_android_loads_unsorted_search_cells_beyond_the_first_page(
    android_documents, hq, android_walk_evidence, needs_answer,
):
    """Change only which case takes the branch. A failed loader never gives the reader an adapter to draw."""
    document = android_documents["hq-search"]
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    # Reuse the middle name to keep the reader's per-word fuzzy search probes small.
    names = ("Ada",) + ("Bea",) * 49 + ("Zulu",)
    cases = tuple(
        replace(client, case_id=f"result-{index:02d}", name=name, properties=(("village", "north"),), indices=())
        for index, name in enumerate(names)
    )
    formula = (
        "if(count(current()/../../results) > 0, "
        f"if(case_name = '{needs_answer}', concat('ZZZ', {PROMPT}), 'Ready'), case_name)"
    )
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        app = operations.held_app(project.unit, project.app_id)
        app.modules = app.modules[:1]
        app.cloudcare_enabled = False
        app.save()
        save_search(author, project.app_id, 0, fields=[field("village", "Village")], auto_launch=True)
        save_list(
            author, project.app_id, 0, filter="", sort_elements=[],
            columns=[_column("name", "Name"), _column(formula, "Status", useXpathExpression=True)],
        )
        with project.released(services.formplayer(), database=replace(seed, cases=cases)) as release:
            archive = observe.release_archive(release)
            _check_search_detail(archive, formula)
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=f"search-status-{needs_answer}", archive=archive, commands=[COMMAND],
                search_answers={"results": {"village": "north"}}, views=True,
            )
            answer = blobs.get_json(record["answer"])
    walk = answer.get("walks", {}).get(COMMAND)
    android_walk_evidence(
        {"walk": walk, "completed": answer.get("completedSearches"), "hq": blobs.get_json(record["hq"])}
    )
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    assert walk and "raised" not in walk, walk
    assert answer["completedSearches"] == [
        {"query": "results", "submitted": {"village": "north"},
         "sources": {"results": True, "search-input:results": False}},
    ]
    step = next(step for step in walk["steps"] if step["screen"] == "EntitySelectActivity")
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
