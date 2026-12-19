"""The inline Search answer is both a visible value and a text sort key.

HQ always sends Ada first. Core's EntitySorter compares Bea's answer with
Ada's 2 as text. On Android, only Bea needs the unavailable prompt instance.
The first publish adds an empty-rows guard inside string() on this sorted
column. Both builds must keep the order and the point where Android stops.
Another column keeps the same prompt as a saved alternative. Even with
the answer unloaded, Ada's displayed name must still reach the worker.
On a tie, names in descending order put Bea first. A separate sorted
lookup must keep the exact primary row and return its own village.
One final sort uses the priority calculation with the guard already
present. When the earlier field gains that guard, HQ must still keep
both keys and both headers in the built list.
"""

from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

from lxml import etree

from proof.checks import parity
from proof.editors import pages
from proof.hq import operations
from proof.matrix import mixed_case_columns
from proof.matrix.authoring import Authoring
from proof.matrix.bases import case_lists, search
from proof.matrix.search_order_calculations import REQUEST_ORDER
from proof.matrix.search_worker_pattern import prepare_client_search
from proof.observe import casedata
from proof.observe.manifest import expression_tree

STORAGE = "results:inline"
EDITED = "Visit priority"
SAVED = "Selected case"
VILLAGE = "Returned village"
OWN = ("instance('results:inline')/results/case[not(commcare_is_related_case = true())]"
       "[@case_id = current()/@case_id]/village")
OWN_ENTRY = "menus-and-case-lists/inline-search-result-own-text-property"
BACKUP = "Saved priority"
FIELDS = "instance('search-input:results:inline')/input/field"
SAVED_NAME = ("if(count(current()/../../results) > 0, case_name, "
              f"if(count({FIELDS}) > 0, {FIELDS}[@name = 'village'], ''))")


def database(document):
    seed = casedata.document_case_database(document)
    template = next(case for case in seed.cases if case.case_type == "client")
    return replace(seed, cases=tuple(
        replace(template, case_id=f"{name.lower()}-{village}", name=name, indices=(), external_id=None,
                properties=(("village", village), ("client_code", code)))
        for village in ("10", "30", "2", "safe")
        for name, code in (("Ada", "code02"), ("Bea", "code01"))
        if village != "safe" or name == "Ada"
    ))


def check_hits(request, village):
    params = dict(request["params"])
    assert params["village"] == (village,) and params["commcare_sort"] == (REQUEST_ORDER,), request
    assert request["returned"] == (["ada-safe"] if village == "safe" else [f"ada-{village}", f"bea-{village}"]), request


def _formula(stage):
    value = f"{FIELDS}[@name = 'village']"
    if stage != "source":
        value = f"if(count({FIELDS}) > 0, {value}, '')"
    return f"if(case_name = 'Bea', string({value}), 2)"


def _header(stage):
    return EDITED if stage == "edited" else "Priority"


def _held(project, stage):
    app = operations.held_app(project.unit, project.app_id)
    menu = app.modules[0]
    assert app.cloudcare_enabled and menu.search_config.auto_launch and menu.search_config.inline_search
    [prompt] = menu.search_config.properties
    assert prompt.name == "village" and not prompt.hidden
    name, priority, saved, village, backup = menu.case_details.short.columns
    assert backup.header["en"] == BACKUP and backup.useXpathExpression
    assert expression_tree(backup.field) == expression_tree(_formula("first")), backup.field
    assert backup.field != priority.field
    assert village.header["en"] == VILLAGE and village.useXpathExpression
    assert expression_tree(village.field) == expression_tree(OWN), village.field
    assert saved.header["en"] == SAVED and saved.useXpathExpression
    assert expression_tree(saved.field) == expression_tree(SAVED_NAME), saved.field
    assert priority.header["en"] == _header(stage) and name.header["en"] == "Name"
    assert priority.useXpathExpression and expression_tree(priority.field) == expression_tree(_formula(stage)), priority.field
    assert [(rule.field, rule.type, rule.direction, rule.blanks) for rule in menu.case_details.short.sort_elements] == [
        ("_cc_calculated_1", "plain", "ascending", "first"),
        ("_cc_calculated_2", "plain", "descending", "first"),
        ("_cc_calculated_3", "plain", "ascending", "first"),
        ("_cc_calculated_4", "plain", "descending", "last"),
    ]
    return app.get_id, [(item.unique_id, [(form.unique_id, form.xmlns) for form in item.forms]) for item in app.modules]


def _claims(found, read):
    path = "/modules/0/case_details/short/columns/1/field"
    # The physical Search calculation keeps its claim even though sorting
    # makes the document hold it in the ordinary expression slot.
    saved = "/modules/0/case_details/short/columns/2/field"
    village = "/modules/0/case_details/short/columns/3/field"
    backup = "/modules/0/case_details/short/columns/4/field"
    fields = list(parity.search_detail_uses(found, parity.manifest(), [parity.SEARCH_RESULT_CALCULATION, OWN_ENTRY]))
    assert sorted(item.use.where for item in fields) == [path, saved, village, backup]
    [field] = [item for item in fields if item.use.where == path]
    original = expression_tree(field.use.at.value) == expression_tree(_formula("source"))
    if "firstPublishPlaces" in read:
        changes = [change["id"] for change in read["firstPublishPlaces"]
                   if "/menu/0/case_details/short/columns/1/field" in change["places"]]
        assert changes == (["empty-rows-guard"] if original else []), (read["id"], changes)
        assert not any("/menu/0/case_details/short/columns/2/field" in change["places"]
                       for change in read["firstPublishPlaces"])
    claims = parity.records_of(read["claims"])
    assert parity.join(fields, claims, document=read["id"]) == []
    for where, key, entry in (
        (path, "schema:DetailColumn.field", parity.SEARCH_RESULT_CALCULATION),
        (saved, "schema:DetailColumn.field", parity.SEARCH_RESULT_CALCULATION),
        (village, "schema:DetailColumn.field", OWN_ENTRY),
        (backup, "schema:DetailColumn.field", parity.SEARCH_RESULT_CALCULATION),
        (path, "instance-scheme:search-input",
         "expressions-and-data/search-input-results-read-in-the-case-list-of-an-inline-search"),
        ("/modules/0/case_details/short/sort_elements/0/field", "schema:SortElement.field",
         "menus-and-case-lists/field-cc-calculated-n"),
        ("/modules/0/case_details/short/sort_elements/1/field", "schema:SortElement.field",
         "menus-and-case-lists/field-cc-calculated-n"),
        ("/modules/0/case_details/short/sort_elements/2/field", "schema:SortElement.field",
         "menus-and-case-lists/field-cc-calculated-n"),
        ("/modules/0/case_details/short/sort_elements/3/field", "schema:SortElement.field",
         "menus-and-case-lists/field-cc-calculated-n"),
    ):
        actual = [(record.entry, record.standing) for record in claims
                  if record.artifact == "app.json" and record.where == where and record.key == key]
        assert actual == [(entry, "held")], (read["id"], where, key, actual)


def _priority(doc, stage):
    config = doc["modules"][doc["moduleOrder"][0]]["caseListConfig"]
    [prompt] = config["searchInputs"]
    assert prompt["name"] == "village"
    [saved] = [item for item in config["columns"] if item["header"] == SAVED]
    assert saved["expression"]["term"] == {"kind": "input", "searchInputUuid": prompt["uuid"]}
    active = saved["searchResultCalculation"]
    assert not active.get("searchOnly") and active["expression"]["term"]["property"] == "case_name", active
    assert saved["sort"]["priority"] == 1 and saved["sort"]["direction"] == "desc"
    [village] = [item for item in config["columns"] if item["header"] == VILLAGE]
    assert village["inlineResultProperty"] and village["expression"]["term"]["property"] == "village", village
    assert village["sort"]["priority"] == 2 and village["sort"]["direction"] == "asc"
    [column] = [item for item in config["columns"] if item["header"] == _header(stage)]
    assert column["kind"] == "calculated" and "searchResultCalculation" not in column
    assert column["sort"]["priority"] == 0 and column["sort"]["direction"] == "asc"
    [backup] = [item for item in config["columns"] if item["header"] == BACKUP]
    assert backup["separateSortGroup"] == 1 and backup["expression"] == column["expression"], backup
    assert backup["sort"]["priority"] == 3 and backup["sort"]["direction"] == "desc"
    choice = column["expression"]
    assert choice["kind"] == "if" and choice["cond"]["kind"] == "eq"
    assert choice["cond"]["left"]["term"]["property"] == "case_name"
    assert choice["cond"]["right"]["term"]["value"] == "Bea"
    assert choice["then"]["fn"] == "string" and choice["else"]["term"]["value"] == 2
    [answer] = choice["then"]["args"]
    assert answer["term"] == {"kind": "input", "searchInputUuid": prompt["uuid"]}
    return prompt, column


def _edit(doc):
    _, column = _priority(doc, "first")
    return {
        "kind": "updateColumn", "moduleUuid": doc["moduleOrder"][0], "uuid": column["uuid"],
        "column": {"kind": "calculated", "header": EDITED, "expression": column["expression"]},
    }


def stages(project, driver, evidence):
    author = Authoring(project.unit, {}, project.document.id, driver, project.unit.operation)
    prepare_client_search(author, project.app_id, "inline-order", menu_index=0)
    search.save_search(
        author, project.app_id, 0, fields=[search.field("village", "Village")], auto_launch=True, inline_search=True,
        filters=[("commcare_sort", f"'{REQUEST_ORDER}'")],
    )
    case_lists.save_list(author, project.app_id, 0, filter="", columns=[
        case_lists._column("name", "Name"),
        case_lists._column(_formula("source"), "Priority", useXpathExpression=True),
        case_lists._column(SAVED_NAME, SAVED, useXpathExpression=True),
        case_lists._column(OWN, VILLAGE, useXpathExpression=True),
        case_lists._column(_formula("first"), BACKUP, useXpathExpression=True),
    ], sort_elements=[
        case_lists._sort("_cc_calculated_1", "plain", "ascending", "first"),
        case_lists._sort("_cc_calculated_2", "plain", "descending", "first"),
        case_lists._sort("_cc_calculated_3", "plain", "ascending", "first"),
        case_lists._sort("_cc_calculated_4", "plain", "descending", "last"),
    ])
    for stage, adopted, fresh in mixed_case_columns.published_columns(
        project, author, driver, evidence, sections=[(0, pages.CASE_SEARCH), (0, pages.CASE_LIST)],
        held=_held, claims=_claims, edit=_edit,
    ):
        prompt, column = _priority(adopted, stage)
        evidence(f"{stage}-adopted", {"prompt": prompt, "column": column})
        if stage == "source":
            original_prompt, original_column = prompt, column
        else:
            assert prompt == original_prompt and column == {**original_column, "header": _header(stage)}
            new_prompt, new_column = _priority(fresh, stage)
            assert prompt["uuid"] != new_prompt["uuid"] and column["uuid"] != new_column["uuid"]
        yield stage, _header(stage)


def check_suite(archive, stage):
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
    commands = suite.xpath("./entry[session/query/@storage-instance=$storage]/command/@id", storage=STORAGE)
    command = next(item for item in commands if item.startswith("m0-f"))
    [detail_id] = suite.xpath("./entry[command/@id=$command]/session/datum/@detail-select", command=command)
    name, priority, saved, village, backup = suite.xpath("./detail[@id=$key]/field", key=detail_id)
    assert name.xpath("./template/text/xpath/@function") == ["case_name"] and not name.findall("sort")
    for field, order, direction, expected in (
        (priority, "1", "ascending", _formula(stage)), (saved, "2", "descending", SAVED_NAME),
        (village, "3", "ascending", OWN),
        (backup, "4", "descending", _formula("first")),
    ):
        [sort] = field.findall("sort")
        assert (sort.get("order"), sort.get("direction"), sort.get("type")) == (order, direction, "string")
        for value in (field.find("template"), sort):
            assert value.xpath("./text/xpath/@function") == ["$calculated_property"]
            [formula] = value.xpath("./text/xpath/variable[@name='calculated_property']/xpath/@function")
            assert expression_tree(formula) == expression_tree(expected), (stage, formula)
    return command
