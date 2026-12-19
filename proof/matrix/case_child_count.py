"""Count a restored case's direct children before and after both Nova publishes.

CaseChildElement.buildAndCacheInternalTree always adds case_name, date_opened,
last_modified, index and attachment. CaseXmlParser.createCase sets userid.
A stored blank still has a node. A missing property has none until a read
materializes one. Only the third list reads phone before counting.
"""

from dataclasses import replace

from proof.checks.manifest_value_classes import case_row_alternatives
from proof.checks.parity import records_of
from proof.checks.xpath_tree import same
from proof.editors import pages
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.case_lists import _column, save_list
from proof.matrix.mixed_case_columns import published_columns
from proof.observe import casedata

COUNT = "count(*)"
FILTER = "count(*) > 6"
AFTER_PHONE = "concat(string(phone), ':', string(count(*)))"
# Core compares a moment with a number in days since 1970. Treating the
# number as a timestamp would hide every row of this list.
BEFORE_DAY = "now() < 200000"
ADA, BEA, CORA, DAN = "count-ada", "count-bea", "count-cora", "count-dan"


def patients(document):
    database = casedata.document_case_database(document)
    patient = next(case for case in database.cases if case.case_type == "patient")
    return replace(database, cases=tuple(
        replace(patient, case_id=key, name=name, properties=values, external_id=external, indices=())
        for key, name, values, external in (
            (ADA, "Ada", (), None),
            (BEA, "Bea", (("phone", ""),), None),
            (CORA, "Cora", (("phone", "desk"),), None),
            (DAN, "Dan", (("phone", "office"),), "visitor"),
        )
    ))


def _header(stage):
    return "Case children" if stage == "edited" else "Count"


def _held(project, stage):
    app = operations.held_app(project.unit, project.app_id)
    patients, filtered, after = [menu.case_details.short for menu in app.modules]
    assert not patients.filter
    name, count = patients.columns
    assert [name.header["en"], count.header["en"]] == ["Name", _header(stage)]
    assert count.useXpathExpression and same(count.field, COUNT), (stage, count.field)
    assert same(filtered.filter, FILTER), (stage, filtered.filter)
    assert same(after.filter, BEFORE_DAY), (stage, after.filter)
    assert after.columns[1].useXpathExpression and same(after.columns[1].field, AFTER_PHONE), after.columns[1].field
    return app.get_id, [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]


def _claims(uses, read):
    column = "/modules/0/case_details/short/columns/1/"
    predicate = "/modules/1/case_details/short/filter"
    last = "/modules/2/case_details/short/"
    paths = {column + "field": "calculated-lifting-into-value-expression", predicate: "lifts-into-predicate"}
    assert {
        use.where: case_row_alternatives(use) for use in uses.uses
        if use.key in ("schema:DetailColumn.field", "schema:Detail.filter") and use.where in paths
    } == paths
    records = records_of(read["claims"])
    for path, key, entry in (
        (column + "field", "DetailColumn.field", "usexpathexpression-field-xpath-lifting-into-valueexpression"),
        (column + "useXpathExpression", "DetailColumn.useXpathExpression",
         "usexpathexpression-field-xpath-lifting-into-valueexpression"),
        (predicate, "Detail.filter", "detail-filter-value-lifts-into-predicate"),
        (last + "filter", "Detail.filter", "detail-filter-value-lifts-into-predicate"),
        (last + "columns/1/field", "DetailColumn.field", "usexpathexpression-field-xpath-lifting-into-valueexpression"),
    ):
        found = [(record.entry, record.standing) for record in records
                 if record.artifact == "app.json" and record.where == path and record.key == f"schema:{key}"]
        assert found == [(f"menus-and-case-lists/{entry}", "held")], (read["id"], path, found)
    assert not [
        (change["id"], path) for change in read.get("firstPublishPlaces", []) for path in change["places"]
        if "/case_details/short/" in path and path.endswith(("/filter", "/field", "/useXpathExpression"))
    ]


def _column_and_filter(doc, stage):
    patients, filtered, after = [doc["modules"][key]["caseListConfig"] for key in doc["moduleOrder"]]
    [column] = [column for column in patients["columns"] if column["kind"] == "calculated"]
    assert column["header"] == _header(stage)
    count = column["expression"]
    assert count == {"kind": "count", "via": {"kind": "term", "term": {"kind": "choice-row-node", "detail": "children"}}}
    condition = filtered["filter"]
    assert condition["kind"] == "gt" and condition["left"] == count and condition["right"]["term"]["value"] == 6
    day = after["filter"]
    assert day["kind"] == "lt" and day["heldCoreComparison"] and day["left"]["kind"] == "now"
    assert day["right"]["term"]["value"] == 200000
    joined = after["columns"][1]["expression"]
    assert joined["kind"] == "concat"
    phone, colon, counted = joined["parts"]
    assert phone["fn"] == "string" and phone["args"][0]["term"]["property"] == "phone"
    assert colon["term"]["value"] == ":" and counted["fn"] == "string" and counted["args"] == [count]
    return column, condition


def _edit(doc):
    column, _ = _column_and_filter(doc, "first")
    return {
        "kind": "updateColumn", "moduleUuid": doc["moduleOrder"][0], "uuid": column["uuid"],
        "column": {"kind": "calculated", "header": _header("edited"), "expression": column["expression"]},
    }


def stages(project, driver, evidence):
    unit, app_id = project.unit, project.app_id
    author = Authoring(unit, {}, project.document.id, driver, unit.operation)
    _pages.turn_web_apps_on(author, app_id)
    save_list(author, app_id, 0, filter="", sort_elements=[], columns=[
        _column("name", "Name"), _column(COUNT, _header("source"), useXpathExpression=True),
    ])
    save_list(author, app_id, 1, filter=FILTER, sort_elements=[], columns=[_column("name", "Name")])
    save_list(author, app_id, 2, filter=BEFORE_DAY, sort_elements=[], columns=[
        _column("name", "Name"), _column(AFTER_PHONE, "After contact", useXpathExpression=True),
    ])
    for stage, adopted, fresh in published_columns(
        project, author, driver, evidence, sections=[(menu, pages.CASE_LIST) for menu in range(3)],
        held=_held, claims=_claims, edit=_edit,
    ):
        column, condition = _column_and_filter(adopted, stage)
        evidence(f"{stage}-adopted", {"column": column, "filter": condition})
        if stage == "source":
            original = column
        else:
            assert column == {**original, "header": _header(stage)}
            new, fresh_filter = _column_and_filter(fresh, stage)
            assert new["uuid"] != column["uuid"] and new == {**column, "uuid": new["uuid"]}
            assert fresh_filter == condition
        yield stage


def check(stage, headers, patients, filtered, after):
    assert headers == ["Name", _header(stage)]
    assert sorted(patients) == [
        (ADA, ["Ada", "6"]), (BEA, ["Bea", "7"]), (CORA, ["Cora", "7"]), (DAN, ["Dan", "8"]),
    ]
    assert sorted(filtered) == [(BEA, ["Bea"]), (CORA, ["Cora"]), (DAN, ["Dan"])]
    assert sorted(after) == [
        (ADA, ["Ada", ":7"]), (BEA, ["Bea", ":7"]), (CORA, ["Cora", "desk:7"]), (DAN, ["Dan", "office:8"]),
    ]
