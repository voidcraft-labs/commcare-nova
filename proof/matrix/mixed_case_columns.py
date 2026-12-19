"""The same HQ calculation displayed as a column and applied as a case-list filter.

HQ's detail_screen.py::FormattedDetailColumn.template hands the value through $calculated_property.
Core's Text.java::ensureCacheIsParsed wraps the expression in string(). In entries.py::EntriesHelper.get_filter_xpath
the same calculation is a predicate. EvaluationContext.java::expandReferenceAccumulator tests a number
against the position before sorting, accepts a true Boolean and rejects text, even the text 'true'.
HQ's util.py::get_sort_and_sort_only_columns joins a calculated sort to the column at its zero-based
position. Core's EntitySorter.java::compare applies each comparison to the displayed values in turn.
The two worker tests use the same HQ saves, reads and publishes so both have to preserve these distinctions.
"""

import json
from dataclasses import replace

from proof.checks.manifest_value_classes import case_row_alternatives
from proof.checks.parity import records_of, source_uses
from proof.checks.xpath_tree import same
from proof.editors import pages
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.case_lists import _column, _sort, save_list
from proof.matrix.search_worker_pattern import matched_search_read
from proof.observe import casedata
from proof.webapps import hq as webapps_hq

NUMBER = "if(case_name = 'Bea', '02', if(case_name = 'Dan', '10', 2))"
FLAG = "if(case_name = 'Cora', 'true', case_name = 'Bea')"
DAY = "cond(case_name = 'Ada', date('1970-01-01'), case_name = 'Bea', 'pending', '')"
LABEL = "concat('V', string(if(case_name = 'Bea', '02', 2)))"
TOTAL = "if(case_name = 'Ada', 2, 'pending') + 1"
LENGTH = "string-length(if(case_name = 'Ada', 2, 'pending'))"
CHECK = "if(string(if(case_name = 'Ada', 2, 'pending')) = '2', 'yes', 'no')"
BEA, ADA, CORA = "mixed-patient-0", "mixed-patient-1", "mixed-patient-2"
DAN, EVE, FLO = "mixed-patient-3", "mixed-patient-4", "mixed-patient-5"


def web_apps(config):
    return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})


def patients(document):
    # cases_in_id_order restores Ada second. The displayed list puts her fifth.
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    return replace(database, cases=tuple(
        replace(sample, case_id=key, name=name, properties=values)
        for key, name, values in (
            (BEA, "Bea", (("phone", "desk"), ("visits", "0"))),
            (ADA, "Ada", (("visits", "9"),)),
            (CORA, "Cora", (("visits", "1"),)),
            (DAN, "Dan", (("phone", "office"), ("visits", "0"))),
            (EVE, "Eve", (("phone", "10"), ("visits", "0"))),
            (FLO, "Flo", (("phone", "2"), ("visits", "0"))),
        )
    ))


def _headers(stage):
    return ["Name", "Visit code" if stage == "edited" else "Code", "Flag", "Due", "Contact", "Next visit",
            "Label", "Total", "Ready", "Length"]


def _held(project, stage):
    """HQ's save must keep the visible calculations, the two predicates and each sort's actual target."""
    app = operations.held_app(project.unit, project.app_id)
    patients, numbers, flags = [menu.case_details.short for menu in app.modules]
    assert not patients.filter
    assert [column.header["en"] for column in patients.columns] == _headers(stage)
    # Nova writes the two branches of cond as nested if, including the final empty string.
    due = DAY if stage == "source" else "if(case_name = 'Ada', date('1970-01-01'), if(case_name = 'Bea', 'pending', ''))"
    expected = (NUMBER, FLAG, due, "coalesce(phone, 0)", "visits + 1", LABEL, TOTAL, CHECK, LENGTH)
    for column, expression in zip(patients.columns[1:], expected, strict=True):
        assert column.useXpathExpression and same(column.field, expression), (stage, column.field, expression)
    for menu, condition in ((numbers, NUMBER), (flags, FLAG)):
        assert same(menu.filter, condition), (stage, menu.filter)
    assert [(rule.field, rule.type, rule.direction, rule.blanks) for rule in patients.sort_elements] == [
        ("_cc_calculated_1", "int", "ascending", "first"),
        ("_cc_calculated_4", "plain", "descending", "last"),
        ("_cc_calculated_5", "int", "ascending", "first"),
    ]
    return app.get_id, [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]


def _claims(uses, read):
    stage = read["id"]
    # Classify the same two choices independently from the HQ source, both
    # as a displayed value and as a predicate, before inspecting Nova's claims.
    classes = {
        use.where: kind for use in uses.uses
        if use.key in {"schema:DetailColumn.field", "schema:Detail.filter"}
        and (kind := case_row_alternatives(use))
    }
    assert classes == {
        "/modules/0/case_details/short/columns/1/field": "calculated-lifting-into-value-expression",
        "/modules/0/case_details/short/columns/2/field": "calculated-lifting-into-value-expression",
        "/modules/0/case_details/short/columns/6/field": "calculated-lifting-into-value-expression",
        "/modules/0/case_details/short/columns/7/field": "calculated-lifting-into-value-expression",
        "/modules/0/case_details/short/columns/8/field": "calculated-lifting-into-value-expression",
        "/modules/0/case_details/short/columns/9/field": "calculated-lifting-into-value-expression",
        "/modules/1/case_details/short/filter": "lifts-into-predicate",
        "/modules/2/case_details/short/filter": "lifts-into-predicate",
    }, (stage, classes)
    changes = read.get("firstPublishPlaces", [])
    assert not [
        (change["id"], path) for change in changes for path in change["places"]
        if "/case_details/short/" in path and path.endswith(("/filter", "/field", "/useXpathExpression"))
    ], changes
    records = records_of(read["claims"])

    def held(menu, owner, key, entry):
        path = f"/modules/{menu}/case_details/short/{owner}{key.split('.')[-1]}"
        found = [(record.entry, record.standing) for record in records
                 if record.artifact == "app.json" and record.where == path and record.key == f"schema:{key}"]
        assert found == [(f"menus-and-case-lists/{entry}", "held")], (stage, path, found)

    calculation = "usexpathexpression-field-xpath-lifting-into-valueexpression"
    for index in range(1, 10):
        for key in ("field", "useXpathExpression"):
            held(0, f"columns/{index}/", f"DetailColumn.{key}", calculation)
    for index in range(3):
        held(0, f"sort_elements/{index}/", "SortElement.field", "field-cc-calculated-n")
    for menu in (1, 2):
        held(menu, "", "Detail.filter", "detail-filter-value-lifts-into-predicate")


def _calculations(doc, stage):
    patients, numbers, flags = [doc["modules"][key]["caseListConfig"] for key in doc["moduleOrder"]]
    columns = [column for column in patients["columns"] if column["kind"] == "calculated"]
    assert [column["header"] for column in columns] == _headers(stage)[1:]
    code, flag, due, contact, visits, label, total, check, length = columns
    add = total["expression"]
    assert add["kind"] == "arith" and add["op"] == "+" and add["right"]["term"]["value"] == 1
    assert add["left"]["then"]["term"]["value"] == 2 and add["left"]["else"]["term"]["value"] == "pending"
    assert length["expression"] == {"kind": "call", "fn": "string-length", "args": [add["left"]]}
    assert check["expression"]["cond"]["left"]["args"] == [add["left"]]
    joined = label["expression"]
    assert joined["kind"] == "concat" and joined["parts"][0]["term"]["value"] == "V"
    converted = joined["parts"][1]
    assert converted["kind"] == "call" and converted["fn"] == "string"
    [choice] = converted["args"]
    assert choice["kind"] == "if" and choice["then"]["term"]["value"] == "02" and choice["else"]["term"]["value"] == 2
    assert [(column["sort"]["priority"], column["sort"]["direction"]) for column in (code, contact, visits)] == [
        (0, "asc"), (1, "desc"), (2, "asc"),
    ]
    assert code["sort"]["comparator"] == "integer"
    number = numbers["filter"]
    assert number == code["expression"] and number["kind"] == "switch"
    assert [(case["when"]["value"], case["then"]["term"]["value"]) for case in number["cases"]] == [
        ("Bea", "02"), ("Dan", "10"),
    ]
    assert number["fallback"]["term"]["value"] == 2
    boolean = flags["filter"]
    assert boolean == flag["expression"] and boolean["kind"] == "if"
    assert boolean["then"]["term"]["value"] == "true" and boolean["else"]["kind"] == "eq"
    day = due["expression"]
    assert day["kind"] == "switch" and day["fallback"]["term"]["value"] == ""
    date, pending = day["cases"]
    assert date["then"]["kind"] == "date-coerce" and date["then"]["value"]["term"]["value"] == "1970-01-01"
    assert pending["then"]["term"]["value"] == "pending"
    assert contact["expression"]["kind"] == "coalesce"
    phone, fallback = contact["expression"]["values"]
    assert phone["term"]["property"] == "phone" and fallback["term"]["value"] == 0
    return columns


def published_columns(project, author, driver, evidence, *, sections, held, claims, edit, web_only=False):
    """Visit HQ's source, the unchanged upload and the header edit on the same app.

    A fresh import reads each saved app under new IDs. Only the document the
    builder adopted may supply the edit and the next upload to HQ.
    """
    from corehq import privileges

    unit, app_id = project.unit, project.app_id
    identities = held(project, "source")
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, "mixed-columns@example.invalid", edit_locations=True, mobile_access=True)
    target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
    name = f"{project.document.id}-mixed"
    for stage in ("source", "first", "edited"):
        # A save inside Project.released would be rolled back before the next read.
        for menu, section in sections:
            saved = pages.fresh_section_save(driver, unit, section, app_id, project.module_id(menu), unit=unit)
            assert saved.save and saved.save.status == 200 and not saved.refused, (stage, menu, saved.alerts, saved.unsent)
        assert held(project, stage) == identities
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, data, media, registry.base(project.document.id), claims="full")
        source["declaration"] = {"runsOnlyOn": "web-apps" if web_only else None, "splitDatetime": False}
        if stage != "source":
            source["appId"] = f"{name}-{stage}"
        request = {
            "id": f"{name}-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        unavailable = []
        if web_only and stage == "source":
            for platform in ("android", None):
                unavailable.append({
                    "id": f"{name}-{stage}-{platform or 'both'}", "mode": "first-read",
                    "input": {**source, "declaration": {"runsOnlyOn": platform, "splitDatetime": False}},
                })
        fresh, *refusals = retain.run_bundle([request, *unavailable])
        for refused, attempt in zip(refusals, unavailable, strict=True):
            assert refused["kind"] == "declaration-not-offered", refused["kind"]
            assert refused["declaration"] == attempt["input"]["declaration"]
            assert refused["offered"] == [source["declaration"]], refused["offered"]
            evidence(attempt["id"], {"stated": refused["declaration"], "offered": refused["offered"]})
        assert fresh["kind"] == "read", fresh.get("findings", fresh)
        doc = fresh["document"]["doc"]
        assert doc == {key: value for key, value in fresh["held"][0]["found"].items() if key != "fieldParent"}
        assert doc["appId"] == source["appId"] and fresh["declaration"] == source["declaration"]
        assert doc["appSettings"].get("runsOnlyOn") == source["declaration"]["runsOnlyOn"]
        changes = fresh["firstPublishPlaces"]
        evidence(f"{stage}-review", {"firstPublish": fresh["firstPublish"], "places": changes})
        assert {"id": "forms-and-settings-rewritten", "places": [""]} in changes, changes
        uses = source_uses(json.loads(source["source"]["body"]))
        claims(uses, fresh)
        if stage == "source":
            outgoing = fresh
            adopted = outgoing["document"]
        else:
            adopted = outgoing["document"]
            assert doc["appId"] != adopted["doc"]["appId"]
            assert set(doc["moduleOrder"]).isdisjoint(adopted["doc"]["moduleOrder"])
            # Even after the last save, request the generated update to check
            # adopted identities in the publisher. Never send a third upload.
            outgoing = matched_search_read(
                f"{name}-{stage}-matched", source, adopted,
                publish={**target, "mutations": [edit(adopted["doc"])]} if stage == "first" else target,
            )
            claims(uses, outgoing)
            evidence(f"{stage}-matched", {
                "menus": adopted["doc"]["moduleOrder"], "differences": outgoing["differences"],
            })
        yield stage, adopted["doc"], doc
        if stage == "edited":
            return
        app = outgoing["application"]
        with author.step(f"publish-{name}-{stage}"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        assert uploaded.response["app_id"] == app_id
        assert held(project, "first" if stage == "source" else "edited") == identities


def _edit(doc):
    code = _calculations(doc, "first")[0]
    return {
        "kind": "updateColumn", "moduleUuid": doc["moduleOrder"][0], "uuid": code["uuid"],
        "column": {"kind": "calculated", "header": "Visit code", "expression": code["expression"]},
    }


def stages(project, driver, evidence):
    unit, app_id = project.unit, project.app_id
    author = Authoring(unit, {}, project.document.id, driver, unit.operation)
    _pages.turn_web_apps_on(author, app_id)
    save_list(author, app_id, 0, filter="", columns=[
        _column("name", "Name"),
        _column(NUMBER, "Code", useXpathExpression=True),
        _column(FLAG, "Flag", useXpathExpression=True),
        _column(DAY, "Due", useXpathExpression=True),
        _column("coalesce(phone, 0)", "Contact", useXpathExpression=True),
        _column("visits + 1", "Next visit", useXpathExpression=True),
        _column(LABEL, "Label", useXpathExpression=True),
        _column(TOTAL, "Total", useXpathExpression=True),
        _column(CHECK, "Ready", useXpathExpression=True),
        _column(LENGTH, "Length", useXpathExpression=True),
    ], sort_elements=[
        _sort("_cc_calculated_1", "int", "ascending", "first"),
        _sort("_cc_calculated_4", "plain", "descending", "last"),
        _sort("_cc_calculated_5", "int", "ascending", "first"),
    ])
    for menu, condition in ((1, NUMBER), (2, FLAG)):
        save_list(author, app_id, menu, columns=[_column("name", "Name")], sort_elements=[], filter=condition)
    for stage, adopted, fresh in published_columns(
        project, author, driver, evidence, sections=[(menu, pages.CASE_LIST) for menu in range(3)],
        held=_held, claims=_claims, edit=_edit,
    ):
        columns = _calculations(adopted, stage)
        evidence(f"{stage}-adopted", {"columns": columns})
        if stage == "source":
            original = columns
        else:
            code = {**original[0], "header": _headers(stage)[1]}
            assert columns == [code, *original[1:]]
            for new, saved in zip(_calculations(fresh, stage), columns, strict=True):
                assert new["uuid"] != saved["uuid"]
                assert new == {**saved, "uuid": new["uuid"]}, (stage, new, saved)
        yield stage


def check(stage, headers, rows, numbers, flags):
    assert headers == _headers(stage)
    # Code 02 ties 2, both before 10. Descending Contact puts 2 before 10 as text.
    # Where the missing phone gives 0, numeric Next visit puts Cora's 2 before Ada's 10.
    assert rows == [
        (BEA, ["Bea", "02", "true", "pending", "desk", "1", "V02", "NaN", "no", "7"]),
        (FLO, ["Flo", "2", "false", "", "2", "1", "V2", "NaN", "no", "7"]),
        (EVE, ["Eve", "2", "false", "", "10", "1", "V2", "NaN", "no", "7"]),
        (CORA, ["Cora", "2", "true", "", "0", "2", "V2", "NaN", "no", "7"]),
        (ADA, ["Ada", "2", "false", "1970-01-01", "0", "10", "V2", "3", "yes", "1"]),
        (DAN, ["Dan", "10", "false", "", "office", "1", "V2", "NaN", "no", "7"]),
    ]
    # Only Ada has position 2 before sorting. Cora's true is text, while Bea's is a Boolean.
    assert numbers == [(ADA, ["Ada"])]
    assert flags == [(BEA, ["Bea"])]
