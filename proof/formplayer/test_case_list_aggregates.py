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
                    assert held == expression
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


def test_web_apps_draws_a_random_filter_for_each_case_on_each_load(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """A list filter of ``random() > 0.5``, saved by HQ's Case List tab, keeps the cases whose own draw passes:
    Formplayer builds the list on each request (``EntityScreenHelper.java::initEntities``), testing each case of the
    nodeset with the filter as its predicate, and ``XPathRandomFunc`` draws a fresh value each time it is evaluated.
    One draw for the whole list would keep all 24 cases or none; a fair draw per case does so in any of eight
    requests with chance below 2^-20, and keeps the same cases in all eight with chance below 2^-160.

    Choosing a listed case tests it with the filter again (``EntityScreen.java::setSelectedEntity``, through the
    list's reference map or ``EntityDatum.java::getEntityFromID``), with a fresh draw: Formplayer answers "Could not
    select case" for a case whose new draw fails. Choosing each of the 24 cases once is refused for some and taken
    for others, except with chance below 2^-22."""
    from proof.matrix.bases.case_lists import save_list

    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    patients = tuple(replace(sample, case_id=f"random-patient-{i}") for i in range(24))
    database = replace(database, cases=patients)
    every = {case.case_id for case in patients}
    PAGE = 50
    with webapps_hq.authored_project(document, "A") as project:
        app = operations.held_app(project.unit, project.app_id)
        list_view = app.get_module(0).case_details.short
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in list_view.columns]
        save_list(author, project.app_id, 0, columns=columns, sort_elements=[], filter="random() > 0.5")
        with project.released(
            formplayer_runner, driver=editor_driver,
            saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
        ) as release, release.run("random-filter"):
            assert release.doc["modules"][0]["case_details"]["short"]["filter"] == "random() > 0.5"
            web = apps.web(formplayer_runner, release)

            def patients_list():
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                # One page holds every case the request keeps (Web Apps' own page size is ten).
                response = web.navigate([str(titles.index("Patients"))], cases_per_page=PAGE)
                if screen_kind(response) == "commands":
                    response = web.navigate(
                        [*response["selections"], str(len(response["commands"]) - 1)], cases_per_page=PAGE,
                    )
                assert screen_kind(response) == "entities", response
                assert response["pageCount"] <= 1, response
                return response

            loads = []
            for _ in range(8):
                loads.append(sorted(entity["id"] for entity in patients_list().get("entities") or []))
            selections = patients_list()["selections"]
            chosen = {}
            for case_id in sorted(every):
                screen = web.navigate([*selections, case_id])
                message = (screen.get("notification") or {}).get("message") or screen.get("exception") or ""
                chosen[case_id] = (
                    "refused" if f"Could not select case {case_id}" in message else screen_kind(screen)
                )
    evidence("random-filter-loads", {"every": sorted(every), "loads": loads, "chosen": chosen})
    assert all(set(kept) <= every for kept in loads), loads
    assert all(0 < len(kept) < len(every) for kept in loads), loads
    assert len({tuple(kept) for kept in loads}) > 1, loads
    outcomes = set(chosen.values())
    assert "refused" in outcomes and len(outcomes - {"refused"}) == 1, chosen


def test_web_apps_orders_a_list_by_a_fresh_random_draw_on_each_request(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """A calculated sort of ``random()``, saved by HQ's Case List tab, orders the list by a draw for each case:
    Formplayer builds the list on each request (``EntityScreenHelper.java::initEntities``), working out each case's
    sort value once (``NodeEntityFactory.java::getEntity``) and sorting by it (``EntitySorter``), and
    ``XPathRandomFunc`` draws a fresh value each time it is evaluated. Every request lists all 12 cases. One draw for
    the whole list would leave every request in the same tie order; a draw per case gives one order of 12! for each
    request, so eight requests share one order with chance below 12!^-7."""
    from proof.formplayer.test_case_list_moments import _sorting
    from proof.matrix.bases.case_lists import save_list

    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    patients = tuple(replace(sample, case_id=f"ordered-patient-{i}") for i in range(12))
    database = replace(database, cases=patients)
    every = sorted(case.case_id for case in patients)
    PAGE = 50
    order = {
        "field": "", "type": "plain", "direction": "ascending", "blanks": "first",
        "display": "Drawn order", "sort_calculation": "random()",
    }
    # HQ's Case List tab offers a calculated sort only under its flag.
    with webapps_hq.authored_project(document, "A", configure=_sorting) as project:
        app = operations.held_app(project.unit, project.app_id)
        list_view = app.get_module(0).case_details.short
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in list_view.columns]
        save_list(author, project.app_id, 0, columns=columns, sort_elements=[order])
        with project.released(
            formplayer_runner, driver=editor_driver,
            saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
        ) as release, release.run("random-order"):
            [saved] = release.doc["modules"][0]["case_details"]["short"]["sort_elements"]
            assert saved["sort_calculation"] == "random()", saved
            web = apps.web(formplayer_runner, release)
            loads = []
            for _ in range(8):
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                response = web.navigate([str(titles.index("Patients"))], cases_per_page=PAGE)
                if screen_kind(response) == "commands":
                    response = web.navigate(
                        [*response["selections"], str(len(response["commands"]) - 1)], cases_per_page=PAGE,
                    )
                assert screen_kind(response) == "entities", response
                assert response["pageCount"] <= 1, response
                loads.append([entity["id"] for entity in response.get("entities") or []])
    evidence("random-order-loads", {"every": every, "loads": loads})
    assert all(sorted(order) == every for order in loads), loads
    assert len({tuple(order) for order in loads}) > 1, loads


@pytest.mark.parametrize(("wait", "kept"), [
    ("300", "every case but the first, by case ID going down"),
    ("-1", "none: the list fails"),
], ids=["pause", "negative-wait"])
def test_web_apps_waits_for_each_case_and_lists_by_the_value_sleep_gives(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, wait, kept,
):
    """A list filter of ``sleep(ms, test)`` and a calculated sort of ``sleep(ms, @case_id)``, saved by HQ's Case List
    tab, list the cases the test keeps in the order of the value: Formplayer builds the list on each request
    (``EntityScreenHelper.java::initEntities``), testing each case of the nodeset with the filter as its predicate and
    working out each case's sort value once (``NodeEntityFactory.java::getEntity``), and ``XPathSleepFunc.evalBody``
    waits ``FunctionUtils.toInt(ms).intValue()`` milliseconds each time, then returns its second argument as it
    evaluated. Six cases tested and five sort values at 300 milliseconds each take at least 3.3 seconds, so the
    request that lists them does, where a wait that never ran would not. A negative wait throws
    (``Thread.sleep``'s IllegalArgumentException) as the filter tests the first case, and the list does not open."""
    import time

    from proof.formplayer.test_case_list_moments import _sorting
    from proof.formplayer.webapps import FormplayerRefused
    from proof.matrix.bases.case_lists import save_list

    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    patients = tuple(replace(sample, case_id=f"pause-patient-{i}") for i in range(6))
    database = replace(database, cases=patients)
    PAGE = 50
    list_filter = f"sleep({wait}, @case_id != 'pause-patient-0')"
    order = {
        "field": "", "type": "plain", "direction": "descending", "blanks": "first",
        "display": "Waited order", "sort_calculation": f"sleep({wait}, @case_id)",
    }
    # HQ's Case List tab offers a calculated sort only under its flag.
    with webapps_hq.authored_project(document, "A", configure=_sorting) as project:
        app = operations.held_app(project.unit, project.app_id)
        list_view = app.get_module(0).case_details.short
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in list_view.columns]
        save_list(author, project.app_id, 0, columns=columns, sort_elements=[order], filter=list_filter)
        with project.released(
            formplayer_runner, driver=editor_driver,
            saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
        ) as release, release.run(f"sleep-list-{wait}"):
            short = release.doc["modules"][0]["case_details"]["short"]
            assert short["filter"] == list_filter, short
            [saved] = short["sort_elements"]
            assert saved["sort_calculation"] == order["sort_calculation"], saved
            web = apps.web(formplayer_runner, release)
            top = web.navigate()
            titles = [command["displayText"] for command in top["commands"]]
            selections = [str(titles.index("Patients"))]
            started = time.monotonic()
            try:
                response = web.navigate(selections, cases_per_page=PAGE)
                if screen_kind(response) == "commands":
                    response = web.navigate(
                        [*response["selections"], str(len(response["commands"]) - 1)], cases_per_page=PAGE,
                    )
                refused = None
            except FormplayerRefused as error:
                response, refused = None, str(error)[:2000]
            elapsed = time.monotonic() - started
    listed = (
        [entity["id"] for entity in response.get("entities") or []]
        if isinstance(response, dict) and screen_kind(response) == "entities"
        else None
    )
    failure = refused or (
        (response.get("exception") or (response.get("notification") or {}).get("message"))
        if isinstance(response, dict) else None
    )
    evidence(f"sleep-list-{wait}", {"kept": kept, "listed": listed, "seconds": elapsed, "failure": failure})
    if wait == "-1":
        assert listed is None, (listed, failure)
        assert failure, response
        return
    assert listed == [f"pause-patient-{i}" for i in (5, 4, 3, 2, 1)], (listed, failure)
    assert elapsed >= (6 + 5) * 0.3, elapsed


def test_web_apps_tests_each_case_with_a_fresh_uuid_on_each_load(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """A list filter of ``string-length(uuid()) > 0``, saved by HQ's Case List tab, keeps every case: Formplayer tests
    each case of the nodeset with the filter as its predicate (``EntityScreenHelper.java::initEntities``), and
    ``XPathUuidFunc`` names a new identifier each time it is evaluated, never blank. Choosing a listed case tests it
    again (``EntityScreen.java::setSelectedEntity``) with a fresh identifier, which passes too, so every case opens."""
    from proof.matrix.bases.case_lists import save_list

    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    patients = tuple(replace(sample, case_id=f"uuid-patient-{i}") for i in range(8))
    database = replace(database, cases=patients)
    every = {case.case_id for case in patients}
    with webapps_hq.authored_project(document, "A") as project:
        app = operations.held_app(project.unit, project.app_id)
        list_view = app.get_module(0).case_details.short
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in list_view.columns]
        save_list(
            author, project.app_id, 0, columns=columns, sort_elements=[], filter="string-length(uuid()) > 0",
        )
        with project.released(
            formplayer_runner, driver=editor_driver,
            saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
        ) as release, release.run("uuid-filter"):
            assert release.doc["modules"][0]["case_details"]["short"]["filter"] == "string-length(uuid()) > 0"
            web = apps.web(formplayer_runner, release)

            def patients_list():
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                response = web.navigate([str(titles.index("Patients"))], cases_per_page=50)
                if screen_kind(response) == "commands":
                    response = web.navigate(
                        [*response["selections"], str(len(response["commands"]) - 1)], cases_per_page=50,
                    )
                assert screen_kind(response) == "entities", response
                assert response["pageCount"] <= 1, response
                return response

            loads = [sorted(entity["id"] for entity in patients_list().get("entities") or []) for _ in range(3)]
            selections = patients_list()["selections"]
            chosen = {}
            for case_id in sorted(every):
                screen = web.navigate([*selections, case_id])
                message = (screen.get("notification") or {}).get("message") or screen.get("exception") or ""
                chosen[case_id] = (
                    "refused" if f"Could not select case {case_id}" in message else screen_kind(screen)
                )
    evidence("uuid-filter-loads", {"every": sorted(every), "loads": loads, "chosen": chosen})
    assert all(kept == sorted(every) for kept in loads), loads
    assert "refused" not in set(chosen.values()) and len(set(chosen.values())) == 1, chosen


def test_web_apps_tests_each_case_against_its_own_uuid_on_each_load_and_choice(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """A list filter of ``contains('0123456789ABCDEFGH', uuid(1))``, saved by HQ's Case List tab, keeps the cases whose
    own identifier passes: ``XPathUuidFunc`` draws one upper-case base-36 character (``PropertyUtils.genGUID``) each
    time Core tests a case, so the filter keeps about half of the 24 cases on each request, a different half each
    time. One identifier for the whole list would keep all or none; a fresh one per case does so in any of eight
    requests with chance below 2^-20, and keeps the same cases in all eight with chance below 2^-160.

    Choosing a listed case tests it again with a new identifier (``EntityScreen.java::setSelectedEntity``,
    ``EntityDatum.java::getEntityFromID``): Formplayer answers "Could not select case" for a case whose new identifier
    fails, as for ``random()``. Choosing each of the 24 cases once is refused for some and taken for others, except
    with chance below 2^-22."""
    from proof.matrix.bases.case_lists import save_list

    FILTER = "contains('0123456789ABCDEFGH', uuid(1))"
    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    patients = tuple(replace(sample, case_id=f"uuid-draw-patient-{i}") for i in range(24))
    database = replace(database, cases=patients)
    every = {case.case_id for case in patients}
    with webapps_hq.authored_project(document, "A") as project:
        app = operations.held_app(project.unit, project.app_id)
        list_view = app.get_module(0).case_details.short
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in list_view.columns]
        save_list(author, project.app_id, 0, columns=columns, sort_elements=[], filter=FILTER)
        with project.released(
            formplayer_runner, driver=editor_driver,
            saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
        ) as release, release.run("uuid-draw-filter"):
            assert release.doc["modules"][0]["case_details"]["short"]["filter"] == FILTER
            web = apps.web(formplayer_runner, release)

            def patients_list():
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                response = web.navigate([str(titles.index("Patients"))], cases_per_page=50)
                if screen_kind(response) == "commands":
                    response = web.navigate(
                        [*response["selections"], str(len(response["commands"]) - 1)], cases_per_page=50,
                    )
                assert screen_kind(response) == "entities", response
                assert response["pageCount"] <= 1, response
                return response

            loads = [sorted(entity["id"] for entity in patients_list().get("entities") or []) for _ in range(8)]
            selections = patients_list()["selections"]
            chosen = {}
            for case_id in sorted(every):
                screen = web.navigate([*selections, case_id])
                message = (screen.get("notification") or {}).get("message") or screen.get("exception") or ""
                chosen[case_id] = (
                    "refused" if f"Could not select case {case_id}" in message else screen_kind(screen)
                )
    evidence("uuid-draw-filter-loads", {"every": sorted(every), "loads": loads, "chosen": chosen})
    assert all(set(kept) <= every for kept in loads), loads
    assert all(0 < len(kept) < len(every) for kept in loads), loads
    assert len({tuple(kept) for kept in loads}) > 1, loads
    outcomes = set(chosen.values())
    assert "refused" in outcomes and len(outcomes - {"refused"}) == 1, chosen


@pytest.mark.parametrize("screen", ["short", "long"])
def test_hq_case_list_editor_and_build_with_a_null_column(
    hq, formplayer_documents, editor_driver, evidence, screen,
):
    from proof.editors.hq import EditorRunFailed
    from proof.matrix.ops import set_json

    document = formplayer_documents["hq-case-lists"]
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        module_id = project.module_id(0)
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        index = "5" if screen == "short" else "-"
        set_json(author, app_id, f"/modules/0/case_details/{screen}/columns/{index}", None)
        app = operations.held_app(unit, app_id)
        columns = getattr(app.get_module(0).case_details, screen).to_json()["columns"]
        assert None in columns
        with pytest.raises(TypeError, match="NoneType.*not iterable") as refusal:
            webapps_hq._make_build(unit, app)
        with pytest.raises(EditorRunFailed, match="Cannot read properties of null") as editor:
            pages.fresh_section_save(
                editor_driver, unit, pages.CASE_LIST, app_id, module_id, deadline=12,
            )
        _, save_path = pages._urls(unit, pages.CASE_LIST, app_id, module_id)
        assert not any(
            exchange.method == "POST" and exchange.path == save_path
            for exchange in editor.value.exchanges
        )
        evidence("hq-null-column", {
            "screen": screen, "columns": columns,
            "buildError": str(refusal.value),
            "editorErrors": editor.value.error.detail["run"]["pageErrors"],
        })
