"""The same HQ calculation displayed as a column and applied as a case-list filter.

HQ's detail_screen.py::FormattedDetailColumn.template hands the value through $calculated_property.
Core's Text.java::ensureCacheIsParsed wraps the expression in string(). In entries.py::EntriesHelper.get_filter_xpath
the same calculation is a predicate. EvaluationContext.java::expandReferenceAccumulator tests a number
against the position before sorting, accepts a true Boolean and rejects text, even the text 'true'.
HQ's util.py::get_sort_and_sort_only_columns joins a calculated sort to the column at its zero-based
position. Core's EntitySorter.java::compare applies each comparison to the displayed values in turn.
The two worker tests use the same HQ saves, reads and publishes so both have to preserve these distinctions.
"""

from dataclasses import replace

import pytest

from proof.editors import pages
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.case_lists import _column, _sort, save_list
from proof.matrix.registry import base
from proof.observe import casedata
from proof.webapps import hq as webapps_hq, steps
from proof.webapps.session import Session

NUMBER = "if(case_name = 'Bea', '02', if(case_name = 'Dan', '10', 2))"
FLAG = "if(case_name = 'Cora', 'true', case_name = 'Bea')"
DAY = "cond(case_name = 'Ada', date('1970-01-01'), case_name = 'Bea', 'pending', '')"
BEA, ADA, CORA = "mixed-patient-0", "mixed-patient-1", "mixed-patient-2"
DAN, EVE, FLO = "mixed-patient-3", "mixed-patient-4", "mixed-patient-5"


def _web_apps(config):
    return replace(config, privileges=config.privileges | {webapps_hq.WEB_APPS_PRIVILEGE})


def _patients(document):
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


def _identities(project):
    app = operations.held_app(project.unit, project.app_id)
    return app.get_id, [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]


def _save_lists(project, driver):
    # A save inside Project.released would be rolled back before the next read.
    for menu in range(3):
        saved = pages.fresh_section_save(
            driver, project.unit, pages.CASE_LIST, project.app_id, project.module_id(menu), unit=project.unit,
        )
        assert saved.save and saved.save.status == 200 and not saved.refused, (menu, saved.alerts, saved.unsent)


def _stages(project, driver, evidence):
    from corehq import privileges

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
    ], sort_elements=[
        _sort("_cc_calculated_1", "int", "ascending", "first"),
        _sort("_cc_calculated_4", "plain", "descending", "last"),
        _sort("_cc_calculated_5", "int", "ascending", "first"),
    ])
    for menu, condition in ((1, NUMBER), (2, FLAG)):
        save_list(author, app_id, menu, columns=[_column("name", "Name")], sort_elements=[], filter=condition)
    _save_lists(project, driver)
    original = _identities(project)
    yield "source"

    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, "mixed-columns@example.invalid", edit_locations=True)
    for stage in ("first", "edited"):
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, data, media, base(project.document.id), claims="full")
        source["declaration"] = {"runsOnlyOn": None, "splitDatetime": False}
        request = {"id": f"mixed-columns-{stage}", "mode": "first-read", "input": source}
        [read] = retain.run_bundle([{**request, "holds": [{"key": "app", "pointer": "", "value": None}]}])
        assert read["kind"] == "read", read.get("findings") or read.get("offered")
        doc = read["held"][0]["found"]
        patients, numbers, flags = [doc["modules"][key]["caseListConfig"] for key in doc["moduleOrder"]]
        [code] = [column for column in patients["columns"] if column["header"] == "Code"]
        [flag] = [column for column in patients["columns"] if column["header"] == "Flag"]
        assert code["expression"] == numbers["filter"]
        assert flag["expression"] == flags["filter"]
        assert code["sort"]["comparator"] == "integer"
        target = {"appId": app_id, "domain": unit.domain}
        if stage == "edited":
            target["mutations"] = [{
                "kind": "updateColumn", "moduleUuid": doc["moduleOrder"][0], "uuid": code["uuid"],
                "column": {"kind": "calculated", "header": "Visit code", "expression": code["expression"]},
            }]
        [result] = retain.run_bundle([{**request, "emitApplication": target}])
        assert result["kind"] == "read", result.get("findings")
        changes = result["firstPublishPlaces"]
        evidence(f"{stage}-review", changes)
        assert "forms-and-settings-rewritten" in result["firstPublish"]
        assert not [
            (change["id"], path) for change in changes for path in change["places"]
            if "/case_details/short/" in path and path.endswith(("/filter", "/field"))
        ], changes
        app = result["application"]
        with author.step(f"publish-mixed-columns-{stage}"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        assert _identities(project) == original
        yield stage
        if stage == "first":
            _save_lists(project, driver)
            assert _identities(project) == original


def _check(stage, release, headers, rows, numbers, flags):
    rules = release.doc["modules"][0]["case_details"]["short"]["sort_elements"]
    assert [(rule["field"], rule["type"], rule["direction"]) for rule in rules] == [
        ("_cc_calculated_1", "int", "ascending"),
        ("_cc_calculated_4", "plain", "descending"),
        ("_cc_calculated_5", "int", "ascending"),
    ]
    assert headers == ["Name", "Visit code" if stage == "edited" else "Code", "Flag", "Due", "Contact", "Next visit"]
    # Code 02 ties 2, both before 10. Descending Contact puts 2 before 10 as text.
    # Where the missing phone gives 0, numeric Next visit puts Cora's 2 before Ada's 10.
    assert rows == [
        (BEA, ["Bea", "02", "true", "pending", "desk", "1"]),
        (FLO, ["Flo", "2", "false", "", "2", "1"]),
        (EVE, ["Eve", "2", "false", "", "10", "1"]),
        (CORA, ["Cora", "2", "true", "", "0", "2"]),
        (ADA, ["Ada", "2", "false", "1970-01-01", "0", "10"]),
        (DAN, ["Dan", "10", "false", "", "office", "1"]),
    ]
    # Only Ada has position 2 before sorting. Cora's true is text, while Bea's is a Boolean.
    assert numbers == [ADA]
    assert flags == [BEA]


@pytest.mark.reader("webapps")
def test_web_apps_displays_mixed_values_and_filters_by_the_selected_type(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    document = formplayer_documents["hq-case-lists"]
    with webapps_hq.authored_project(document, "A", configure=_web_apps) as project:
        database = _patients(document)
        for stage in _stages(project, editor_driver, evidence):
            with project.released(formplayer_runner, database=database, label=f"mixed-{stage}") as release:
                lists = []
                for title in ("Patients", "Follow-ups", "Visits due"):
                    path = [*steps.open_app(release.doc["name"]), *steps.choose(title)]
                    if title == "Patients":
                        path.extend(steps.choose("Followup Form"))
                    run = Session(release, editor_driver).run([*path, *steps.arrive(any_screen=True), steps.SCREEN])
                    assert not run.page_errors and not run.dialogs, run
                    [screen] = run.screens
                    lists.append(screen["list"])
                evidence(stage, lists)
                patients, numbers, flags = lists
                _check(
                    stage, release, [header["text"] for header in patients["headers"]],
                    [(row["id"].removeprefix("row-"), [cell["text"] for cell in row["cells"]])
                     for row in patients["rows"]],
                    [row["id"].removeprefix("row-") for row in numbers["rows"]],
                    [row["id"].removeprefix("row-") for row in flags["rows"]],
                )
