"""The same Search calculation can return the submitted answer or a number.

Core's XPathIfFunc evaluates only the chosen branch. Android loads the result
cases without a search-input:results instance. Only the numeric rows load.
The local list can also reach the missing instance before Search runs. Nova
therefore offers this app on Web Apps alone, where the worker sees the answer
beside the number.
"""

from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

from lxml import etree

from proof.checks import parity
from proof.editors import pages
from proof.hq import operations
from proof.matrix import mixed_case_columns, ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import case_lists, search
from proof.matrix.search_worker_pattern import prepare_client_search
from proof.observe import casedata
from proof.observe.manifest import expression_tree

LOCAL_COMMAND = "m0-f1"
COMMAND = "search_command.m0"
FORMULA = (
    "if(count(current()/../../results) > 0, "
    "if(case_name = 'Ada', string(instance('search-input:results')/input/field[@name = 'village']), 2), case_name)"
)
UNREACHED = "if(1 = 0, string(instance('search-input:results')/input/field[@name = 'village']), case_name)"
MATCHES = {"north": ("north-ada", "north-bea"), "south": ("south-cora", "south-dan")}
EDITED = "Visit status"
ROSTER_VALUE = "R=1,C=1,X=1,remote"


def roster_control(project, driver, *, automatic, hidden=False):
    """Core expands a one-step absolute path from the current root at depth one.

    CaseDataInstance.hasTemplatePath starts at the first child and
    EvaluationContext.expandReferenceAccumulator accepts the matching
    depth without comparing the name. Even a made-up root matches.
    """
    author = Authoring(project.unit, {}, project.document.id, driver, project.unit.operation)
    prepare_client_search(author, project.app_id, "roster-check", menu_index=0)
    search.save_search(author, project.app_id, 0, fields=[search.field("village", "Village")], auto_launch=automatic)
    text = ("concat('R=',count(current()/../../results),',C=',count(current()/../../casedb),"
            "',X=',count(current()/../../never),',',if(count(current()/../../results) > 0,'remote','local'))")
    case_lists.save_list(author, project.app_id, 0, filter="", sort_elements=[], columns=[
        case_lists._column("name", "Name"),
        case_lists._column(text, "Route", useXpathExpression=True),
    ])
    if hidden:
        hide_search(project, author)


def hide_search(project, author):
    """Change only the Search action's condition. Automatic launch stays on."""
    ops.set_json(author, project.app_id, "/modules/0/search_config/search_button_display_condition", "1 = 0")
    search_config = operations.held_app(project.unit, project.app_id).modules[0].search_config
    assert search_config.auto_launch and search_config.search_button_display_condition == "1 = 0"


def database(document):
    seed = casedata.document_case_database(document)
    template = next(case for case in seed.cases if case.case_type == "client")
    return replace(seed, cases=tuple(
        replace(template, case_id=key, name=name, indices=(), external_id=None, properties=(("village", village),))
        for village, names in (("north", ("Ada", "Bea")), ("south", ("Cora", "Dan")))
        for key, name in zip(MATCHES[village], names, strict=True)
    ))


def _header(stage):
    return EDITED if stage == "edited" else "Status"


def _held(project, stage, formula):
    app = operations.held_app(project.unit, project.app_id)
    menu = app.modules[0]
    assert app.cloudcare_enabled and menu.search_config.auto_launch and not menu.search_config.inline_search
    [prompt] = menu.search_config.properties
    assert prompt.name == "village" and not prompt.hidden
    name, status = menu.case_details.short.columns
    assert name.header["en"] == "Name" and status.header["en"] == _header(stage)
    assert status.useXpathExpression and expression_tree(status.field) == expression_tree(formula), status.field
    if formula == UNREACHED:
        assert expression_tree(menu.search_config.search_button_display_condition) == expression_tree("1 = 0")
    [rule] = menu.case_details.short.sort_elements
    assert (rule.field, rule.type, rule.direction, rule.blanks) == ("_cc_calculated_1", "plain", "ascending", "first")
    return app.get_id, [(item.unique_id, [(form.unique_id, form.xmlns) for form in item.forms]) for item in app.modules]


def _claims(found, read, formula):
    path = "/modules/0/case_details/short/columns/1/field"
    [use] = parity.search_detail_uses(found, parity.manifest(), [parity.SEARCH_RESULT_CALCULATION])
    assert use.use.where == path and expression_tree(use.use.at.value) == expression_tree(formula)
    claims = parity.records_of(read["claims"])
    assert parity.join([use], claims, document=read["id"]) == []
    assert [
        (record.entry, record.standing) for record in claims
        if record.where == "/modules/0/case_details/short/sort_elements/0/field"
        and record.key == "schema:SortElement.field"
    ] == [("menus-and-case-lists/field-cc-calculated-n", "held")], read["id"]
    for key, entry in (
        ("schema:DetailColumn.field", parity.SEARCH_RESULT_CALCULATION),
        ("instance-scheme:search-input", "expressions-and-data/scoped-search-input-results-read"),
    ):
        assert [
            (record.entry, record.standing) for record in claims
            if record.artifact == "app.json" and record.where == path and record.key == key
        ] == [(entry, "held")], read["id"]
    # An explicit string conversion consumes the named node directly. There
    # must be no added empty-rows guard or other rewrite on this field.
    assert not [
        change for change in read.get("firstPublishPlaces", [])
        if "/menu/0/case_details/short/columns/1/field" in change["places"]
    ], read["id"]


def _status(doc, stage):
    config = doc["modules"][doc["moduleOrder"][0]]["caseListConfig"]
    [prompt] = config["searchInputs"]
    assert prompt["name"] == "village"
    [column] = [item for item in config["columns"] if item["header"] == _header(stage)]
    assert column["kind"] == "calculated"
    assert column["sort"]["priority"] == 0 and column["sort"]["direction"] == "asc"
    result = column["searchResultCalculation"]
    choice = result["expression"]
    assert choice["kind"] == "if"
    if result.get("searchOnly"):
        assert column["expression"]["term"]["value"] == ""
        assert choice["else"]["term"]["property"] == "case_name"
    else:
        assert column["expression"]["term"]["property"] == "case_name"
        assert choice["cond"]["kind"] == "eq"
        assert choice["cond"]["left"]["term"]["property"] == "case_name"
        assert choice["cond"]["right"]["term"]["value"] == "Ada"
        assert choice["else"]["term"]["value"] == 2
    answer = choice["then"]
    assert answer["kind"] == "call" and answer["fn"] == "string"
    [operand] = answer["args"]
    assert operand["term"] == {"kind": "input", "searchInputUuid": prompt["uuid"]}
    return prompt, column


def _edit(doc):
    _, column = _status(doc, "first")
    return {
        "kind": "updateColumn", "moduleUuid": doc["moduleOrder"][0], "uuid": column["uuid"],
        "column": {
            "kind": "calculated", "header": EDITED, "expression": column["expression"],
            "searchResultCalculation": column["searchResultCalculation"],
        },
    }


def save_status(project, driver, *, ordered=False, formula=FORMULA):
    author = Authoring(project.unit, {}, project.document.id, driver, project.unit.operation)
    prepare_client_search(author, project.app_id, "mixed-columns", menu_index=0)
    search.save_search(author, project.app_id, 0, fields=[search.field("village", "Village")], auto_launch=True)
    sorts = [case_lists._sort("_cc_calculated_1", "plain", "ascending", "first")] if ordered else []
    case_lists.save_list(author, project.app_id, 0, filter="", sort_elements=sorts, columns=[
        case_lists._column("name", "Name"),
        case_lists._column(formula, "Status", useXpathExpression=True),
    ])
    return author


def stages(project, driver, evidence, *, formula=FORMULA):
    author = save_status(project, driver, ordered=True, formula=formula)
    if formula == UNREACHED:
        hide_search(project, author)
    for stage, adopted, fresh in mixed_case_columns.published_columns(
        project, author, driver, evidence, sections=[(0, pages.CASE_SEARCH), (0, pages.CASE_LIST)],
        held=lambda app, phase: _held(app, phase, formula),
        claims=lambda uses, read: _claims(uses, read, formula), edit=_edit, web_only=True,
    ):
        prompt, status = _status(adopted, stage)
        assert status["searchResultCalculation"].get("searchOnly", False) == (formula == UNREACHED)
        evidence(f"{stage}-adopted", {"prompt": prompt, "column": status})
        if stage == "source":
            original_prompt, original_status = prompt, status
        else:
            assert prompt == original_prompt and status == {**original_status, "header": _header(stage)}
            new_prompt, new_status = _status(fresh, stage)
            assert prompt["uuid"] != new_prompt["uuid"] and status["uuid"] != new_status["uuid"]
        yield stage, _header(stage)


def check_suite(archive, *, ordered=False, formula=FORMULA):
    """The follow-up form and Search select different lists with the same guarded calculation."""
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
    [local] = suite.xpath("./entry[command/@id=$command]/session", command=LOCAL_COMMAND)
    [search] = suite.xpath("./remote-request[command/@id=$command]/session", command=COMMAND)
    assert not local.xpath("./query")
    assert search.xpath("./query/@storage-instance") == ["results"]
    [local_id] = local.xpath("./datum/@detail-select")
    [search_id] = search.xpath("./datum/@detail-select")
    assert local_id != search_id
    for detail_id in (local_id, search_id):
        [detail] = suite.xpath("./detail[@id=$key]", key=detail_id)
        name, status = detail.findall("field")
        assert name.xpath("./template/text/xpath/@function") == ["case_name"]
        assert status.xpath("./template/text/xpath/@function") == ["$calculated_property"]
        [expression] = status.xpath("./template/text/xpath/variable[@name='calculated_property']/xpath/@function")
        assert expression_tree(expression) == expression_tree(formula), (detail_id, expression)
        if ordered:
            [order] = status.findall("sort")
            assert (order.get("order"), order.get("direction"), order.get("type")) == ("1", "ascending", "string")
            [value] = order.xpath("./text/xpath/variable[@name='calculated_property']/xpath/@function")
            assert expression_tree(value) == expression_tree(formula), (detail_id, value)


def check_hits(response, village):
    assert dict(response["params"])["village"] == (village,), response
    assert sorted(response["returned"]) == list(MATCHES[village]), response
