"""Case-list filters evaluate arithmetic over the worker's own restored cases."""

from dataclasses import replace

import pytest

from proof.editors import pages
from proof.formplayer import apps
from proof.formplayer.walk import screen_kind
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import retain
from proof.matrix.authoring import Authoring
from proof.matrix.registry import base
from proof.observe import casedata
from proof.webapps import hq as webapps_hq


PATIENTS = "count(instance('casedb')/casedb/case[@case_type = 'patient'])"
VISITS = "count(instance('casedb')/casedb/case[@case_type = 'visit'])"


@pytest.mark.parametrize(("quantity", "visits", "offered"), [
    (2, 0, False),
    (2, 1, False),
    (2, 2, True),
    (0, 0, False),
    (-2, 0, True),
    (None, 2, True),
], ids=["no-visits", "one-visit", "two-visits", "indeterminate", "negative-infinity", "computed-text-column"])
def test_hq_keeps_a_case_filter_using_another_restored_types_count(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, quantity, visits, offered,
):
    from corehq import privileges

    from proof.matrix.bases.case_lists import save_list

    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    patients = tuple(replace(sample, case_id=f"count-patient-{i}") for i in range(2))
    others = tuple(replace(sample, case_id=f"count-visit-{i}", case_type="visit") for i in range(visits))
    database = replace(database, cases=patients + others)
    computed_text_column = quantity is None
    if computed_text_column:
        patients = tuple(
            replace(case, properties=(("phone", "555"), ("notes", notes)))
            for case, notes in zip(patients, ("555x", "555"))
        )
        others = tuple(
            replace(case, properties=(("phone", "555"), ("notes", "different")))
            for case in others
        )
        database = replace(database, cases=patients + others)
    expression = "true()" if computed_text_column else f"{PATIENTS} > {quantity} div {VISITS}"
    column_text = (
        "count(instance('casedb')/casedb/case[@case_type = 'patient'][notes != concat(phone, 'x')])"
    )
    column_header = "Different from the decorated phone"
    with webapps_hq.authored_project(document, "A") as project:
        app = operations.held_app(project.unit, project.app_id)
        list_view = app.get_module(0).case_details.short
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in list_view.columns]
        if computed_text_column:
            columns.append({
                "doc_type": "DetailColumn", "model": "case", "field": column_text,
                "header": {"en": column_header}, "format": "plain", "useXpathExpression": True,
            })
        save_list(author, project.app_id, 0, columns=columns, sort_elements=[], filter=expression)
        def observe(stage, title):
            with project.released(
                formplayer_runner, driver=editor_driver,
                saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
            ) as release, release.run(f"restored-count:{stage}"):
                view = release.doc["modules"][0]["case_details"]["short"]
                held = view["filter"]
                if computed_text_column:
                    assert "concat(phone, 'x')" in view["columns"][-1]["field"], view
                elif stage == "source":
                    assert held == expression
                else:
                    assert "case_type = 'visit'" in held and " div " in held, held
                web = apps.web(formplayer_runner, release)
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                response = web.navigate([str(titles.index(title))])
                if screen_kind(response) == "commands":
                    response = web.navigate([*response["selections"], str(len(response["commands"]) - 1)])
                assert screen_kind(response) == "entities", response
                ids = {entity["id"] for entity in response.get("entities") or []}
                evidence(f"restored-type-count-{stage}", {
                    "filter": held, "visits": visits, "ids": sorted(ids),
                })
                assert ids == ({case.case_id for case in patients} if offered else set())
                if computed_text_column:
                    index = response["headers"].index(column_header)
                    assert [entity["data"][index] for entity in response["entities"]] == ["1", "1"], response

        observe("source", "Patients")
        original = operations.held_app(project.unit, project.app_id)
        original_id = original.modules[0].unique_id
        form_ids = [(form.unique_id, form.xmlns) for form in original.get_forms()]
        with hq_redis.shared(None), project.unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(project.unit):
            credential = operations.seed_api_user(project.unit, "list-count@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, project.app_id, credential)
            data, media = retain.project_data_reads(author, project.app_id, credential)
        reading = retain.reading_input(answers, data, media, base(document.id), claims="full")
        [result] = retain.run_bundle([{
            "id": "read-restored-type-count", "mode": "first-read", "input": reading,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert result["kind"] == "read", result.get("findings")
        doc = result["held"][0]["found"]
        assert "visit" not in [case_type["name"] for case_type in doc["caseTypes"]]
        title = "Patients on this device"
        [result] = retain.run_bundle([{
            "id": "republish-restored-type-count", "mode": "first-read", "input": reading,
            "emitApplication": {
                "appId": project.app_id, "domain": project.unit.domain,
                "mutations": [{"kind": "renameModule", "uuid": doc["moduleOrder"][0], "newId": title}],
            },
        }])
        application = result["application"]
        uploaded = operations.apply_upload(
            project.unit, nova_shaped_upload(application, application["name"], app_id=project.app_id),
        )
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        assert project.module_id(0) == original_id
        observe("reopened", title)
        saved = operations.held_app(project.unit, project.app_id)
        assert [(form.unique_id, form.xmlns) for form in saved.get_forms()] == form_ids


def test_hq_case_list_editor_and_build_with_a_null_column(
    hq, formplayer_documents, editor_driver, evidence,
):
    """Exercise the original retained malformed column through HQ itself."""
    from proof.matrix.ops import set_json

    document = formplayer_documents["hq-case-lists"]
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        module_id = project.module_id(0)
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        pointer = "/modules/0/case_details/short/columns/5"
        try:
            set_json(author, app_id, pointer, None)
        except Exception as error:
            evidence("hq-wrap-refused-null", {"class": type(error).__name__, "message": str(error)})
            pytest.fail(f"HQ wrapping refused {pointer}: {type(error).__name__}: {error}")
        app = operations.held_app(unit, app_id)
        columns = app.get_module(0).case_details.short.to_json()["columns"]
        evidence("hq-null-column-before-editor", columns)
        try:
            build = webapps_hq._make_build(unit, app)
        except Exception as error:
            evidence("hq-build-refused-null", {"class": type(error).__name__, "message": str(error)})
        else:
            evidence("hq-built-null-column", build.get_module(0).case_details.short.to_json()["columns"])
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, module_id)
        evidence("hq-null-column-editor", {
            "status": saved.save.status if saved.save else None,
            "alerts": saved.alerts, "dialog": saved.unsent,
        })
        reopened = operations.held_app(unit, app_id)
        evidence("hq-null-column-after-editor", reopened.get_module(0).case_details.short.to_json()["columns"])
        assert saved.save is not None and saved.save.status == 200, (saved.alerts, saved.unsent)
