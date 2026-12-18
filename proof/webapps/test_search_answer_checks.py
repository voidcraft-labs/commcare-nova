"""Search checks, forms and calculated case columns read the answers to a completed Search."""

import json
from dataclasses import replace

import pytest
from lxml import etree

from proof.matrix.search_answer_checks import (
    COUNT_MESSAGE, QUOTE_MESSAGE, REQUIRED_MESSAGE, built_checks, checked_database, exercise_search_checks,
    save_failing_start,
)
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session

pytestmark = pytest.mark.reader("webapps")


def test_search_stays_open_on_an_invalid_starting_answer(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        save_failing_start(project)
        with project.released(formplayer_runner, database=checked_database(document)) as release:
            before = len(release.hq.searches)
            opening = [
                *steps.open_app("Client search"), *steps.choose("Active clients"),
                *steps.arrive(any_screen=True),
            ]
            run = Session(release, editor_driver).run([
                *opening, {"eval": "() => document.querySelector('#query-list-contents .query-field').value"},
                *steps.run_search(), steps.SCREEN,
            ], name="invalid-start")
            evidence("invalid-start", {"screens": run.screens, "errors": run.page_errors})
            assert not run.dialogs and not run.page_errors, run.screens
            assert len(release.hq.searches) == before
            assert run.value(len(opening)) == "north"
            [screen] = run.screens
            blocked = screen["query"]["prompts"]
            assert blocked[0]["error"] == COUNT_MESSAGE and not blocked[1]["error"], blocked


def test_saved_search_checks_distinguish_an_omitted_code_from_an_explicit_blank(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.form_processor.models import CommCareCase

    document = webapps_documents["hq-search"]
    database = checked_database(document)
    opening = [
        *steps.open_app("Client search"), *steps.choose("Active clients"),
        *steps.arrive(any_screen=True), steps.SCREEN, *steps.type_prompt(0, "north"),
    ]

    def worker(stage, label):
        with project.released(formplayer_runner, database=database, label=stage) as release:
            evidence(f"{stage}-suite", built_checks(release.archive()))
            # Supply the code alone. The position on the restored name now
            # exists, so the village requirement must block the request.
            before = len(release.hq.searches)
            required = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Active clients"),
                *steps.arrive(any_screen=True), *steps.type_prompt(1, "Code"),
                *steps.run_search(), steps.SCREEN,
            ], name=f"{stage}-required-village")
            evidence(f"{stage}-required-village", {"screens": required.screens, "errors": required.page_errors})
            assert not required.dialogs and not required.page_errors, required.screens
            assert len(release.hq.searches) == before
            assert required.screens[-1]["query"]["prompts"][0]["error"] == REQUIRED_MESSAGE
            for name, code, index, message in (
                ("omitted", None, 0, COUNT_MESSAGE),
                ("both-quotes", "A'1\"2", 1, QUOTE_MESSAGE),
            ):
                before = len(release.hq.searches)
                run = Session(release, editor_driver).run([
                    *opening, *(steps.type_prompt(1, code) if code else []),
                    *steps.run_search(), steps.SCREEN,
                ], name=f"{stage}-{name}")
                evidence(f"{stage}-{name}", {"screens": run.screens, "errors": run.page_errors})
                assert not run.dialogs and not run.page_errors, run.screens
                assert len(release.hq.searches) == before
                assert run.screens[0]["query"]["prompts"][1]["label"] == label
                prompts = run.screens[-1]["query"]["prompts"]
                assert prompts[index]["error"] == message and not prompts[1 - index]["error"], prompts

            for name, code, chosen in (("explicit-blank", "", "no-code"), ("apostrophe", "A'1", "with-code")):
                note = f"Visit with {name} in {stage}"
                before = len(release.hq.searches)
                previous_submissions = len(release.hq.submissions)
                with release.run(f"{stage}-{name}"):
                    run = Session(release, editor_driver)._run([
                        *opening, *(steps.type_prompt(1, code) if code else steps.click("input.search-for-blank")),
                        *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                        *steps.select_case(chosen), *steps.choose("Followup Form"), *steps.arrive(form=True),
                        *steps.answer("0", note), *steps.submit_form(),
                    ], release.acting, deadline=90)
                    requests = release.hq.searches[before:]
                    evidence(f"{stage}-{name}", {
                        "screens": run.screens, "requests": [item.params for item in requests], "errors": run.page_errors,
                    })
                    assert not run.dialogs and not run.page_errors, run.screens
                    assert {(item.values("village"), item.values("client_code")) for item in requests} == {
                        (("north",), (code,)),
                    }
                    assert [row["id"] for row in run.screens[-1]["list"]["rows"]] == [f"row-{chosen}"]
                    [response] = run.answered("submit-all")
                    assert response.json()["status"] == "success", response.json()
                    [posted] = release.hq.submissions[previous_submissions:]
                    instance = etree.fromstring(posted.instance)
                    assert instance.findtext(".//{*}case/{*}update/{*}check_note") == note
                    for client in database.cases:
                        saved = CommCareCase.objects.get_case(client.case_id, project.domain)
                        assert saved.case_json.get("check_note") == (note if client.case_id == chosen else None)

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        exercise_search_checks(project, editor_driver, worker, property_filter=True)


def _visits_read_the_code(author, app_id):
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.bases.search import field, save_search
    from proof.matrix.variants.expressions_and_data import SEARCH_VISIT_SUMMARY_BIND, _shown_when

    # Edit the existing follow-up. Its namespace is the key used by the
    # adopted app's identity rows when the published form comes back.
    namespace = operations.held_app(author.state, app_id).get_module(2).get_form(0).xmlns

    def visit(name):
        form = XFormBuilder(name)
        form.new_question("note", "Visit note")
        form.new_question("visit_summary", "Code included")
        return form.tostring(xml_declaration=True).decode("utf-8").replace(form.xmlns, namespace)

    save_search(author, app_id, 2, auto_launch=True, inline_search=True, step="search:completed-code",
                fields=[field("village", "Village"), field("client_code", "Client code", allow_blank_value=True)])
    ops.upload_form_source(author, app_id, 2, 0, visit, "inline-answer-form")
    assert operations.held_app(author.state, app_id).get_module(2).get_form(0).xmlns == namespace
    _shown_when(
        author, app_id, 2, 0, SEARCH_VISIT_SUMMARY_BIND,
        "count(instance('search-input:results:inline')/input/field[@name = 'client_code']) = 1",
        "check-answered-code", declare=("search-input:results:inline", "jr://instance/search-input/results:inline"),
    )


def test_followup_reads_the_completed_blank_search_answer(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """An omitted answer supplies no field. Search for blank supplies one empty field."""
    document = webapps_documents["hq-search"]
    seed = checked_database(document)
    database = replace(seed, cases=tuple(
        replace(case, properties=tuple({**dict(case.properties), "standing": "open"}.items()))
        for case in seed.cases
    ))

    def worker(stage, _label):
        with project.released(formplayer_runner, database=database, label=stage) as release:
            for name, code, chosen in (("omitted", None, "no-code"), ("blank", "", "no-code"),
                                       ("typed", "A'1", "with-code")):
                before = len(release.hq.searches)
                prompt = (steps.type_prompt(1, code) if code else
                          steps.click("input.search-for-blank") if code == "" else [])
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Visits"), *steps.arrive(any_screen=True),
                    *steps.type_prompt(0, "north"), *prompt, *steps.run_search(), *steps.arrive(any_screen=True),
                    steps.SCREEN, *steps.select_case(chosen), *steps.choose("Followup Form"),
                    *steps.arrive(form=True), steps.SCREEN,
                ], name=f"{stage}-{name}")
                requests = release.hq.searches[before:]
                evidence(f"{stage}-{name}", {
                    "screens": run.screens, "requests": [item.params for item in requests], "errors": run.page_errors,
                })
                assert not run.dialogs and not run.page_errors, run.screens
                assert {item.values("client_code") for item in requests} == {() if code is None else (code,)}
                labels = [question["label"] for question in run.screens[-1]["form"]["questions"]]
                assert labels == (["Visit note"] if code is None else ["Visit note", "Code included"]), labels

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        exercise_search_checks(project, editor_driver, worker, configure_visits=_visits_read_the_code)


def _visit_calculations(*, guarded):
    answers = "instance('search-input:results:inline')/input/field"

    def scalar(name):
        value = f"{answers}[@name = '{name}']"
        return f"if(count({answers}) > 0, {value}, '')" if guarded else value

    area = f"concat({scalar('region')}, ' [', {scalar('home')}, ']')"
    missing = f"if(count({answers}[@name = 'district']), false(), true())"
    name, village = ("case_name", "village") if guarded else ("./case_name", "./village")
    return area, f"if({missing}, concat('missing ', {name}), concat('present ', {village}))"


def _client_calculations(screen, *, published):
    # Clients can also open an ordinary case. Only a Search result can show the submitted village.
    rows = "instance('search-input:results')/input/field"
    village = f"{rows}[@name = 'village']"
    name = "case_name" if published else "./case_name"

    def location(guarded):
        answer = f"if(count({rows}) > 0, {village}, '')" if guarded else village
        return f"if(count(current()/../../results) > 0, concat({name}, ' / ', {answer}), {name})"

    return location(published), location(published or screen == "long")


def _check_search_calculations(stage, source, reading):
    """Every saved field needs its own Search claim, even when both screens share one Nova column."""
    from proof.checks import parity
    from proof.observe.manifest import expression_tree

    app = json.loads(source["source"]["body"])
    published = stage != "source"
    expected = {}
    answer_entries = {}
    for screen in ("short", "long"):
        for menu, formulas, entry in (
            (0, _client_calculations(screen, published=published), "scoped-search-input-results-read"),
            (2, _visit_calculations(guarded=published),
             "search-input-results-read-in-the-case-list-of-an-inline-search"),
        ):
            for index, formula in enumerate(formulas, 1):
                where = f"/modules/{menu}/case_details/{screen}/columns/{index}/field"
                expected[where] = expression_tree(formula)
                answer_entries[where] = f"expressions-and-data/{entry}"
    # Compare each save directly. The fields keep their positions and class across publishes.
    uses = list(parity.search_detail_uses(
        parity.source_uses(app), parity.manifest(), [parity.SEARCH_RESULT_CALCULATION],
    ))
    assert {one.use.where: expression_tree(one.use.at.value) for one in uses} == expected, reading["id"]
    claims = parity.records_of(reading["claims"])
    assert parity.join(uses, claims, document=reading["id"]) == []
    for key, entries in (
        ("schema:DetailColumn.field", dict.fromkeys(expected, parity.SEARCH_RESULT_CALCULATION)),
        ("instance-scheme:search-input", answer_entries),
    ):
        assert sorted(
            (record.where, record.entry, record.standing) for record in claims
            if record.artifact == "app.json" and record.where in expected and record.key == key
        ) == sorted((where, entry, "held") for where, entry in entries.items()), reading["id"]

    if "firstPublishPlaces" in reading:
        changes = [
            place for change in reading["firstPublishPlaces"] if change["id"] == "empty-rows-guard"
            for place in change["places"] if place.startswith(("/menu/0/case_details/", "/menu/2/case_details/"))
        ]
        assert changes == ([] if published else [
            "/menu/0/case_details/long/columns/1/field",
            "/menu/0/case_details/short/columns/1/field",
            "/menu/0/case_details/short/columns/2/field",
            "/menu/2/case_details/long/columns/1/field",
            "/menu/2/case_details/short/columns/1/field",
        ]), reading["id"]


def _save_search_calculations(author, app_id):
    from proof.matrix.bases import _pages
    from proof.matrix.bases.case_lists import _column, _sort
    from proof.matrix.bases.search import field, save_search

    # Both columns share their calculation across screens. Only the second starts guarded on Details.
    for screen, save in (("short", _pages.save_case_list), ("long", _pages.save_case_detail)):
        location, guarded_detail = _client_calculations(screen, published=False)
        save(author, app_id, 0, columns=[
            _column("name", "Name"),
            _column(location, "Location", useXpathExpression=True),
            _column(guarded_detail, "Client location", useXpathExpression=True),
        ])

    save_search(
        author, app_id, 2, auto_launch=True, inline_search=True, default_search=True,
        step="search:starting-address-and-blank",
        fields=[
            field("district", "District", default_value="''", allow_blank_value=True),
            field("home", "Home", appearance="address", default_value="'Market street'", exclude=True),
            field("region", "Region", hidden=True, default_value="'North'", exclude=True),
        ],
    )
    area, district = _visit_calculations(guarded=False)
    columns = [
        _column("name", "Name"),
        _column(area, "Area", useXpathExpression=True),
        _column(district, "District answer", useXpathExpression=True),
    ]
    # Sorting keeps these as ordinary calculated columns on both screens.
    _pages.save_case_list(author, app_id, 2, columns=columns, sort_elements=[
        _sort("_cc_calculated_1", "plain", "ascending", "first"),
        _sort("_cc_calculated_2", "plain", "ascending", "first"),
    ])
    _pages.save_case_detail(author, app_id, 2, columns=columns)


def test_sorted_results_and_details_read_the_starting_address_only_on_automatic_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """Opening Details must keep the completed query, including which empty answers were present."""
    from proof.editors import pages
    from proof.webapps.test_search import _menu_requests

    document = webapps_documents["hq-search"]
    seed = checked_database(document)
    # The first sort column ties. Switching the second from village to
    # name must reverse the rows even though both searches match both cases.
    database = replace(seed, cases=tuple(
        replace(sample, case_id=key, name=name,
                properties=(("standing", "open"), ("district", ""), ("village", village)))
        for sample, (key, name, village) in zip(
            seed.cases, (("amina", "Amina", "Oak"), ("bea", "Bea", "Elm")), strict=True,
        )
    ))
    # Keep the last screen and the requests if a search loses the case.
    inspect = [
        *steps.arrive(any_screen=True), steps.SCREEN,
        *steps.click("#menu-region #row-amina", visible=True, within=steps.WITHIN_MS, or_skip_to="finish"),
        {"until": "webapps/detail", "arg": {"selections": ["2", None]}, "within": steps.WITHIN_MS,
         "orSkipTo": "finish"}, steps.SCREEN,
    ]
    close = [*steps.click("#case-detail-modal .btn-close", visible=True), *steps.arrive(any_screen=True)]

    def save_calculated_columns():
        # The Search editor already saves the short screen for Visits.
        # Clients has the two physical columns with different guards.
        for index, page in ((0, pages.CASE_LIST), (0, pages.CASE_DETAIL), (2, pages.CASE_DETAIL)):
            saved = pages.fresh_section_save(
                editor_driver, project.unit, page, project.app_id, project.module_id(index),
            )
            assert saved.save and saved.save.status == 200 and not saved.refused, (index, page.name, saved)

    def worker(stage, _label):
        with project.released(formplayer_runner, database=database, label=stage) as release:
            short = release.doc["modules"][2]["case_details"]["short"]
            assert [sort["field"] for sort in short["sort_elements"]] == ["_cc_calculated_1", "_cc_calculated_2"]
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Visits"), *inspect, *close,
                *steps.run_search(), *inspect, *close,
                *steps.click("input.search-for-blank", visible=True), *steps.run_search(), *inspect,
                {"label": "finish"},
            ], name=f"{stage}-sorted-answers")
            requests = _menu_requests(run)
            evidence(f"{stage}-sorted-answers", {
                "screens": run.screens, "requests": requests, "errors": run.page_errors, "dialogs": run.dialogs,
                "searches": [item.params for item in release.hq.searches],
            })
            assert not run.dialogs and not run.page_errors, run.screens
            assert len(run.screens) == 6, run.screens
            automatic, omitted, checked = [request for request in requests if request["searched"]]
            assert not automatic["queryData"], automatic
            for request, inputs in ((omitted, {"region": "North"}), (checked, {"region": "North", "district": ""})):
                [query] = request["queryData"].values()
                assert query["execute"] and query["force_manual_search"] and query["inputs"] == inputs, query

            present = [("row-bea", "Bea", "present Elm"), ("row-amina", "Amina", "present Oak")]
            missing = [("row-amina", "Amina", "missing Amina"), ("row-bea", "Bea", "missing Bea")]
            expected = [("North [Market street]", present), ("North []", missing), ("North []", present)]
            for results, selected, (area, order) in zip(run.screens[::2], run.screens[1::2], expected, strict=True):
                assert [header["sortable"] for header in results["list"]["headers"][1:]] == [True, True]
                assert [(row["id"], [cell["text"] for cell in row["cells"]]) for row in results["list"]["rows"]] == [
                    (key, [name, area, district]) for key, name, district in order
                ]
                assert selected["detail"]["rows"] == [
                    {"header": "Name", "value": "Amina"},
                    {"header": "Area", "value": area},
                    {"header": "District answer", "value": "missing Amina" if order == missing else "present Oak"},
                ]

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        exercise_search_checks(
            project, editor_driver, worker, configure_visits=_save_search_calculations,
            before_read=save_calculated_columns, check_read=_check_search_calculations,
        )
