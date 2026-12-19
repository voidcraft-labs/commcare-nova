"""What Web Apps shows of a search and of a case list's hidden columns, over Nova's exports.

- **Finding 54, the empty search description** (``case-list-browse``). HQ's
  Case List save writes a search description of no text for the page's
  language, and Nova's export now stores the same. Contract: Formplayer
  hands the client a non-breaking space for Nova's export and for the app
  after HQ's own Case List page saved it, and the client shows no
  description element for either, where it shows one, with the text, for a
  search that has a description (the accepted counterpart, which shows the
  reading would see one). Plausible failures: a client that renders the
  non-breaking space as a blank description (a difference a worker sees),
  or a reading that never finds a description at all.

  Search first is Nova's default workflow, and the same save must keep it:
  opening the menu reaches Search both before and after the save.

- **Defect 16, a column hidden from a list and the list's search**
  (``targeted-hidden-column``, with the cases the document's restore
  fixes, made by HQ's receiver). A column hidden from Results is a field of
  the list Nova uploads, HQ's ``invisible`` column. Contract: in Web Apps on
  HQ's build a search of the list for that column's value finds the case
  that holds it and no other, and the list still shows no header and no
  cell for the column. The plausible failures are a search that finds every
  case whatever it is asked, which the one row rules out, and a hidden
  column the client draws.

- **A sort-only column** (``case-list-browse``'s ``Hidden order``, and its
  calculated column hidden from Results). Contract: Formplayer hands the
  client each with an empty header and a width hint of 0, and the client
  shows neither a header nor a cell for them. The plausible failure is a
  client that shows an empty column.

- **A lookup-backed Search question's choices** (``prompt-widgets``, its
  worker in the table's group ``A``). Each itemset holds a ``<sort>`` on its
  label column, which HQ's Case List save requires. Contract: the client's
  drop-down for each of the two lookup prompts lists the choices in label
  order, where the table's row order differs. The plausible failure: a
  drop-down in row order, which a sort-less itemset gives.

- **A default search, and the worker's own search beside its results**
  (``targeted-search-workflow``'s "Recent patients", which skips to the
  results of its default search, with one visible field). Contract: the
  client enters the menu with no query data and Formplayer runs the default
  search; the client lays the search beside the results
  (``menus/utils.js::isSidebarEnabled``, from the ``queryResponse``
  Formplayer hands with them) and sends the worker's Search there with the
  search forced to be the worker's (``router.js``'s ``menu:query``,
  ``force_manual_search`` where the sidebar is enabled), which runs the one
  search that carries the answer; and Home drops the query data (the Home
  crumb, ``menus/views.js::BreadcrumbListView.onClickHome``, triggers
  ``app.js``'s ``navigateHome``, whose ``urlObject.clearExceptApp()``,
  ``utils/utils.js``, sets ``queryData`` to null before the app list
  shows), so entering the menu again runs the default search again. Plausible failures: a client
  that sends the sidebar's search without forcing it (Formplayer would run
  the default search instead), or query data that outlives Home (the menu
  would open on the worker's last search). Preview's ``manual`` search state
  and its standing rules (``lib/preview/searchStanding.ts``) play these.

The Search screen opens with the menu. Results are read only after the worker
submits that screen, as the search workflow requires.
"""

from __future__ import annotations

import dataclasses
import io
import json
from pathlib import Path
import zipfile

import pytest
from lxml import etree

from proof.editors import pages
from proof.observe import casedata
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session

BROWSE = "case-list-browse"
TO_THE_MENU = steps.path(steps.open_app("Case list proof"), steps.choose("Patients & visits"))
DESCRIPTION = "Find a patient by code."
NBSP = "\u00a0"


def test_authored_search_keeps_its_list_filter_out_of_the_request(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    """The same Web-only Visits route keeps the device clause on its list in A and B."""
    folder = Path(__file__).with_name("fixtures")
    witness = json.loads((folder / "web-apps-search-filter.json").read_text(encoding="utf-8"))
    database = casedata.database_of_restore((folder / witness["restore"]).read_bytes())
    document = webapps_documents["hq-search"]

    def enable_web_apps(app):
        # On A this corresponds to enabling the project’s existing Web Apps
        # setting before serving the authored app. Its Search stays untouched.
        app["cloudcare_enabled"] = True

    for publication in ("A", "B"):
        with (
            webapps_hq.authored_project(document, publication) as project,
            project.released(
                formplayer_runner,
                change=enable_web_apps if publication == "A" else None,
                database=database,
                label=publication,
            ) as release,
        ):
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"),
                *steps.choose(witness["menu"]),
                *steps.arrive(any_screen=True),
                steps.SCREEN,
                *steps.click(steps.SEARCH_BUTTON, visible=True, within=steps.WITHIN_MS),
                *steps.arrive(any_screen=True),
                steps.SCREEN,
            ])
            requests = [search.values("_xpath_query") for search in release.hq.searches]
            orders = [search.values("commcare_sort") for search in release.hq.searches]
        evidence(f"authored-visits-filter-{publication}", {
            "requests": requests, "orders": orders, "screens": run.screens, "queryAnswers": _query_answers(run),
            "stepOutcomes": run.outcomes,
        })
        assert run.page_errors == [] and run.dialogs == []
        query, results = run.screens
        assert "query-submit-button" in query["query"]["buttons"], query
        assert not any(outcome.get("missed") for outcome in run.outcomes), run.outcomes
        assert requests == [(witness["query"],)], requests
        expected_order = {
            "A": ("+-client_code:exact,-dob:date", "+name:exact:obsolete"),
            "B": ("+client_code:exact,-dob:date", "+name:exact"),
        }
        assert orders == [expected_order[publication]], orders
        assert [row["id"] for row in results["list"]["rows"]] == [f"row-{case_id}" for case_id in witness["rows"]]


def test_authored_blank_comparison_resets_sort_without_the_explicit_orders_missing_rule(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, monkeypatch,
):
    """The retained reset and an explicit three-comparison spelling select different capped matches."""
    from corehq import privileges
    from corehq.apps.case_search import utils as case_search
    from django.core.files.uploadedfile import SimpleUploadedFile
    from django.test.client import BOUNDARY, MULTIPART_CONTENT, encode_multipart

    from proof.hq import operations
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring

    document = webapps_documents["hq-search"]
    factory = casedata.database_of_restore(
        (Path(__file__).with_name("fixtures") / "restore-search-filter.xml").read_bytes()
    )
    cases = (
        ("two-earlier", "2", "2024-01-01"),
        ("two-later", "2", "2025-01-01"),
        ("ten", "10", "2027-01-01"),
        ("letter", "alpha", "2026-01-01"),
        ("other-district", "1", "2028-01-01"),
        ("not-active", "1", "2028-01-01"),
    )
    database = dataclasses.replace(factory, cases=tuple(
        dataclasses.replace(
            factory.cases[0], case_id=case_id, name=case_id,
            properties=(
                ("standing", "inactive" if case_id == "not-active" else "active"),
                ("district", "d2" if case_id == "other-district" else "d1"),
                ("priority", priority), ("visit", visit),
            ),
        )
        for case_id, priority, visit in cases
    ))
    # Keep the real HQ receiver and index. A small cap makes the records
    # selected by the query observable even if the worker list sorts again.
    monkeypatch.setattr(case_search, "CASE_SEARCH_MAX_RESULTS", 2)
    controls = (
        ("retained-reset", ("-visit:date", "+priority::ignored", "-visit:date"), ("two-later", "two-earlier")),
        ("masked-comparison", ("++priority:unknown", "+priority::ignored", "-visit:date"), ("two-later", "two-earlier")),
        ("republished-masked-comparison", ("++priority:unknown", "+priority::ignored", "-visit:date"), ("two-later", "two-earlier")),
        ("nova-republish", ("-visit:date", "+priority::ignored", "-visit:date"), ("two-later", "two-earlier")),
        ("mixed-index-reset", ("-visit:date,+priority::obsolete",), ("two-earlier", "two-later")),
        ("empty-sort-type", ("+priority:",), ("two-earlier", "two-later")),
        ("descending-index-reset", ("-visit::ignored",), ("ten", "letter")),
        ("explicit-order", ("+priority:numeric,+priority:date,+priority:exact,-visit:date",), ("letter", "two-later")),
    )
    for label, terms, expected in controls:
        with webapps_hq.authored_project(document, "A") as project:
            author = Authoring(project.unit, webapps_documents, document.id, operation=project.unit.operation)
            if label in ("retained-reset", "nova-republish"):
                registry.named_change("default_filter_resets_earlier_sort")(author, project.app_id)
            elif label in ("masked-comparison", "republished-masked-comparison"):
                registry.named_change("default_filter_reset_masks_an_unknown_comparison")(author, project.app_id)
            else:
                ops.set_json(author, project.app_id, "/modules/1/search_config/default_properties/-", {
                    "property": "commcare_sort", "doc_type": "DefaultCaseSearchProperty", "defaultValue": f"'{terms[0]}'",
                })
            with project.unit.operation("enable-web-apps", b"enabled"):
                app = operations.held_app(project.unit, project.app_id)
                app.cloudcare_enabled = True
                app.save()
            if label in ("nova-republish", "republished-masked-comparison", "descending-index-reset"):
                state = project.unit
                with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                    with state.operation("read-first-publish", b"retained-search-reset"):
                        credential = operations.seed_api_user(
                            state, f"api-{project.domain}@example.com", edit_locations=True
                        )
                    answers = retain.app_reads(author, project.app_id, credential)
                    project_answers, media = retain.project_data_reads(author, project.app_id, credential)
                source = retain.reading_input(answers, project_answers, media, registry.base(document.id), claims="full")
                [read] = retain.run_bundle([{
                    "id": ("hq-search/default-filter-reset-masks-an-unknown-comparison"
                           if label == "republished-masked-comparison" else
                           "hq-search/default-order-with-a-descending-index-reset" if label == "descending-index-reset"
                           else "hq-search/default-filter-resets-earlier-sort"),
                    "mode": "first-read", "input": source,
                    "emitApplication": {"appId": project.app_id, "domain": project.domain},
                }])
                assert read["kind"] == "read", read
                order_changes = [
                    path for change in read["firstPublishPlaces"] if change["id"].startswith("search-order-")
                    for path in change["places"] if path.startswith("/menu/1/search_config/default_properties/")
                ]
                assert order_changes == [], order_changes
                application = read["application"]
                upload = operations.Upload(encode_multipart(BOUNDARY, {
                    "app_id": project.app_id,
                    "app_name": application["name"],
                    "app_file": SimpleUploadedFile("app.json", json.dumps(application).encode(), "application/json"),
                }), MULTIPART_CONTENT)
                with project.unit.operation("first-publish", b"retained-search-reset"):
                    result = operations.apply_upload(project.unit, upload)
                assert result.status == 200 and result.response["success"], result
            with project.released(
                formplayer_runner, driver=editor_driver, saves=((pages.CASE_SEARCH, project.module_id(1)),),
                database=database, label=label,
            ) as release:
                defaults = release.doc["modules"][1]["search_config"]["default_properties"]
                saved = tuple(row["defaultValue"] for row in defaults if row["property"] == "commcare_sort")
                with zipfile.ZipFile(io.BytesIO(release.archive())) as archive:
                    suite = etree.fromstring(archive.read("suite.xml"))
                query = suite.xpath("//query[data[@key='commcare_sort'] and data[@key='_xpath_query']]")
                built = [tuple(each.xpath("data[@key='commcare_sort']/@ref")) for each in query]
                assert saved == tuple(f"'{term}'" for term in terms)
                assert saved in built, built
                release.hq.capture_search_fixtures = True
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Active clients"),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ], deadline=75)
                request, = [item for item in release.hq.searches if item.values("commcare_sort")]
                returned = tuple(etree.fromstring(request.fixture).xpath("//*[local-name()='case']/@case_id"))
            screen, = run.screens
            evidence(label, {"saved": saved, "built": built, "parameters": request.params,
                             "matches": returned, "screen": screen})
            assert request.values("commcare_sort") == terms
            if label in ("mixed-index-reset", "empty-sort-type"):
                assert set(returned) == set(expected), returned
            else:
                assert returned == expected, returned
            assert {row["id"] for row in screen["list"]["rows"]} == {f"row-{case_id}" for case_id in expected}
            assert not run.page_errors and not run.dialogs


def test_default_search_filters_on_an_ordinary_property_with_the_commcare_prefix(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq import privileges
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.authoring import Authoring

    document = webapps_documents["hq-search"]
    factory = casedata.database_of_restore(
        (Path(__file__).with_name("fixtures") / "restore-search-filter.xml").read_bytes()
    )
    key = "x_commcare_service_region"
    database = dataclasses.replace(factory, cases=tuple(
        dataclasses.replace(factory.cases[0], case_id=case_id, name=case_id, properties=(
            ("district", "d1"), ("standing", "active"), (key, value),
        ))
        for case_id, value in [("coastal-client", "coastal"), ("inland-client", "inland")]
    ))
    with webapps_hq.authored_project(document, "A") as project:
        unit = project.unit
        app_id = project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        with author.step("add-default-search-filter"):
            app = operations.held_app(unit, app_id)
            app.cloudcare_enabled = True
            app.modules[1].search_config.default_properties.append(
                DefaultCaseSearchProperty(property=key, defaultValue="'coastal'"),
            )
            app.save()
        identities = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]
        module_id = app.modules[1].unique_id

        def run_worker(region):
            with project.released(
                formplayer_runner, driver=editor_driver, database=database,
                saves=((pages.CASE_SEARCH, module_id),), label=f"service-criterion-{region}",
            ) as release:
                [filter_row] = [row for row in release.doc["modules"][1]["search_config"]["default_properties"]
                                if row["property"] == key]
                assert filter_row["defaultValue"] == f"'{region}'"
                release.hq.capture_search_fixtures = True
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Active clients"),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ])
                [request] = [search for search in release.hq.searches if search.values(key)]
                returned = etree.fromstring(request.fixture).xpath("//*[local-name()='case']/@case_id")
                observed = {"parameters": request.params, "returned": returned, "screen": run.screens}
                evidence(f"service-criterion-{region}", observed)
                assert not run.page_errors and not run.dialogs, observed
                assert request.values(key) == (region,)
                assert returned == [f"{region}-client"]
                assert [row["id"] for row in run.screens[-1]["list"]["rows"]] == [f"row-{region}-client"]

        run_worker("coastal")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, f"api-{project.domain}@example.com", edit_locations=True)
            answers = retain.app_reads(author, app_id, credential)
            project_answers, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, project_answers, media, registry.base(document.id), claims="full")
        source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
        request = {"id": "service-region-default-filter", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading
        doc = reading["held"][0]["found"]
        menu = doc["moduleOrder"][1]
        [filter_row] = [row for row in doc["modules"][menu]["caseListConfig"]["searchFilters"]
                        if row.get("target") == {"kind": "property", "property": key}]
        [published] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "setCaseListMeta", "uuid": menu,
                "patch": {"searchFilterEdit": {"operation": "edit", "uuid": filter_row["uuid"], "patch": {
                    "value": {"kind": "term", "term": {"kind": "literal", "value": "inland"}},
                }}},
            }],
        }}])
        application = published["application"]
        with author.step("publish-service-region-default-filter"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        current = operations.held_app(unit, app_id)
        assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in current.modules] == identities
        run_worker("inland")


def test_retained_guarded_name_search_messages(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    """Keep the retained Clients assertion in pinned native Web Apps, including its worker message."""
    from dataclasses import replace
    from io import BytesIO
    from types import SimpleNamespace
    from zipfile import ZipFile

    from proof.checks import changes, proof2
    from proof.checks.compare.xml_tree import compare_xml
    from proof.checks.xpath_tree import same
    from proof.matrix import registry

    variant = next(
        variant for variant in registry.load_variants()
        if variant.id == "hq-search/check-with-no-message-on-a-guarded-field"
    )
    [assertion] = variant.change["value"]
    document = webapps_documents["hq-search"]
    folder = Path(__file__).with_name("fixtures")
    restore = (folder / "restore-search-filter.xml").read_bytes()
    database = casedata.database_of_restore(restore.replace(b"Matching client", b"amina"))
    guard_message = (
        "This search can't use both single and double quotation marks. Remove one kind and try again"
    )
    observations = {}
    suites = {}
    stored = {}
    for label in ("authored", "merged-without-message", "guard-before-check", "guard-only", "guard-without-message"):
        publication = "A" if label == "authored" else "B"
        with webapps_hq.authored_project(document, publication) as project:
            def apply(app):
                app["cloudcare_enabled"] = True
                field = app["modules"][0]["search_config"]["properties"][0]
                if label == "authored":
                    field["validations"] = [dict(assertion)]
                elif label == "guard-without-message":
                    [guard] = field["validations"]
                    field["validations"] = [{"test": guard["test"], "text": {}, "doc_type": "Assertion"}]
                elif label in ("merged-without-message", "guard-before-check"):
                    [guard] = field["validations"]
                    # B supplies the actual compiler's guard and protected query.
                    predicates = (assertion["test"], guard["test"])
                    if label == "guard-before-check":
                        predicates = tuple(reversed(predicates))
                    field["validations"] = [{
                        **assertion, "test": " and ".join(f"({test})" for test in predicates),
                    }]
            with project.released(formplayer_runner, change=apply, database=database, label=label) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"),
                    *steps.choose("Clients"),
                    *steps.choose("Followup Form"),
                    *steps.arrive(any_screen=True),
                    steps.SCREEN,
                    *steps.type_prompt(0, "Amina"),
                    steps.SCREEN,
                    *steps.type_prompt(0, "a'\""),
                    steps.SCREEN,
                    *steps.click(steps.SEARCH_BUTTON, visible=True, within=steps.WITHIN_MS),
                    steps.SCREEN,
                    *steps.type_prompt(0, ""),
                    steps.SCREEN,
                    *steps.type_prompt(0, "amina"),
                    steps.SCREEN,
                    *steps.run_search(),
                    *steps.arrive(any_screen=True),
                    steps.SCREEN,
                ])
                with ZipFile(BytesIO(release.archive())) as archive:
                    suites[label] = archive.read("suite.xml")
                stored[label] = release.doc
                requests = [search.values("_xpath_query") for search in release.hq.searches]
            observation = {
                "requests": requests, "screens": run.screens, "queryAnswers": _query_answers(run),
                "menuRequests": _menu_requests(run), "outcomes": run.outcomes,
                "pageErrors": run.page_errors, "dialogs": run.dialogs,
            }
            evidence(f"retained-name-search-{label}", observation)
            observations[label] = observation

    for label, observed in observations.items():
        assert observed["pageErrors"] == [] and observed["dialogs"] == [], observed
        assert not any(outcome.get("missed") for outcome in observed["outcomes"]), observed
        initial, upper, quotes, refused, blank, lower, results = observed["screens"]
        assert initial["query"]["prompts"][0]["label"] == "Name", initial
        errors = [screen["query"]["prompts"][0]["error"] for screen in (initial, upper, quotes, refused, blank, lower)]
        assert not errors[0] and not errors[4] and not errors[5], errors
        expected = guard_message if label == "guard-only" else "Sorry, this response is invalid!"
        if label in ("guard-only", "guard-without-message"):
            assert not errors[1], errors
        else:
            assert errors[1] == expected, errors
        assert errors[2:4] == [expected, expected], errors
        expected_clause = "case_name = 'amina'" if label == "authored" else 'case_name = "amina"'
        [request] = observed["requests"]
        assert expected_clause in request, request
        assert [row["id"] for row in results["list"]["rows"]] == ["row-client-both"], results


    # A and B both already carry one native validation. The suite comparator
    # sees the changed @test at that object's position rather than a new node.
    before, after = (suites[side] for side in ("authored", "merged-without-message"))
    exact_changes = [
        diff for diff in compare_xml(before, after, check="proof2", document=variant.id, artifact="suite.xml")
        if diff.kind == "changed" and diff.path.endswith("/validation[*]/@test")
        and isinstance(diff.before, str) and same(diff.before, assertion["test"])
    ]
    evidence("retained-name-search-native-validation-changes", [diff.as_json() for diff in exact_changes])
    assert exact_changes
    sites = proof2.build_sites({"suite.xml": before}, stored["authored"])
    document_under_change = SimpleNamespace(
        id=variant.id, hq_authored=True,
        first_publish_places={"search-value-guards": ("/menu/0/search_config/properties/0/validations",)},
    )
    allowed, named = changes.declared(document_under_change, "proof2", exact_changes, sites=sites)
    assert allowed == exact_changes and named == {"search-value-guards"}

    original = exact_changes[0]
    unsafe_changes = [
        replace(original, after=original.before.replace("^[a-z]+$", "^.+$")),
        replace(original, after=original.after.replace("^[a-z]+$", "^.+$")),
        replace(original, after=original.after.replace("client_name", "village")),
        replace(original, after=f"({original.after}) and true()"),
    ]
    allowed, _ = changes.declared(document_under_change, "proof2", unsafe_changes, sites=sites)
    assert allowed == []
    neighboring_field = SimpleNamespace(
        id=variant.id, hq_authored=True,
        first_publish_places={"search-value-guards": ("/menu/0/search_config/properties/1/validations",)},
    )
    assert changes.declared(neighboring_field, "proof2", exact_changes, sites=sites)[0] == []



@pytest.mark.parametrize("witness", [
    pytest.param(("check-with-an-open-tail", "amina", "^[a-z].*$", False, False, False), id="lowercase-prefix"),
    pytest.param(("check-with-an-uppercase-open-tail", "Amina", "^[A-Z].*$", False, False, False), id="uppercase-prefix"),
    pytest.param(("check-allows-quotes", "Amina", "^.+$", False, False, False), id="any-nonempty"),
    pytest.param(("checks-another-answer", "Amina", "^[a-z]+$", True, False, False), id="another-answer"),
    pytest.param(("check-with-an-uppercase-open-tail", "Amina", "^[A-Z].*$", False, True, False), id="authored-message"),
    pytest.param(("check-with-an-uppercase-open-tail", "Amina", "^[A-Z].*$", False, False, True), id="blank-required-and-validation-messages"),
])
def test_retained_open_tail_name_check_sends_a_value_hq_cannot_read(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, witness,
):
    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import save_search_prompts

    suffix, matching_name, pattern, other_prompt, authored_message, blank_required = witness
    variant = next(row for row in registry.load_variants()
                   if row.id == f"hq-search/guarded-name-{suffix}")
    [original_assertion] = variant.change["value"]
    message = "Use an uppercase initial"
    assertion = {**original_assertion, "text": {"en": message}} if authored_message else original_assertion
    document = webapps_documents["hq-search"]
    restore = Path(__file__).with_name("fixtures").joinpath("restore-search-filter.xml").read_bytes()
    database = casedata.database_of_restore(restore.replace(b"Matching client", matching_name.encode()))
    [original_case] = [case for case in database.cases if case.case_id == "client-both"]
    single_quote = matching_name + "'s"
    database = dataclasses.replace(database, cases=(
        *database.cases,
        dataclasses.replace(original_case, case_id="client-with-quote", name=single_quote),
    ))

    def apply(app):
        app["cloudcare_enabled"] = True
        field = app["modules"][0]["search_config"]["properties"][0]
        field["validations"] = [dict(assertion)]
        if blank_required:
            field["required"] = {"doc_type": "Assertion", "test": "true()", "text": {"en": ""}}

    def observe_required(release, opening, label):
        if not blank_required:
            return
        first_search = len(release.hq.searches)
        run = Session(release, editor_driver).run(
            [*opening, *steps.run_search(), steps.SETTLE, steps.SCREEN], name=label,
        )
        assert len(release.hq.searches) == first_search
        screen = run.screens[-1]
        errors = screen["query"]["prompts"][0]
        assert errors.get("required") is True and not str(errors.get("error") or "").strip(), screen
        assert any("Please check the following fields" in alert for alert in screen["alerts"]), screen
        evidence(f"{label}-required", screen)

    with webapps_hq.authored_project(document, "A") as project:
        menu = save_search_prompts(project, apply)
        with project.released(
            formplayer_runner, database=database, driver=editor_driver, saves=((pages.CASE_SEARCH, menu),),
        ) as release:
            [kept] = release.doc["modules"][0]["search_config"]["properties"][0]["validations"]
            assert kept["test"] == assertion["test"]
            if authored_message:
                assert kept["text"]["en"] == message
            else:
                assert not any(kept["text"].values())
            opening = [
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                *steps.arrive(any_screen=True),
                *([] if not other_prompt else steps.type_prompt(1, "north")),
            ]
            observe_required(release, opening, "hq-source")
            for label, value, status in (
                ("plain", matching_name, 200),
                ("both-quotes", matching_name + "'\"", 400),
            ):
                first_exchange = len(release.hq.exchanges)
                first_search = len(release.hq.searches)
                run = Session(release, editor_driver).run([
                    *opening, *steps.type_prompt(0, value), steps.SCREEN,
                    *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                ], name=label)
                request, = [item for item in release.hq.searches[first_search:]
                            if f"case_name = '{value}'" in item.values("_xpath_query")]
                responses = [
                    item.status for item in release.hq.exchanges[first_exchange:]
                    if item.path == request.path and item.method == "POST"
                ]
                evidence(label, {"requests": request.params, "statuses": responses, "screens": run.screens})
                assert not run.screens[0]["query"]["prompts"][0]["error"], run.screens[0]
                assert responses == [status], responses
                if status == 200:
                    assert [row["id"] for row in run.screens[-1]["list"]["rows"]] == ["row-client-both"]
            if pattern == "^[A-Z].*$":
                first_search = len(release.hq.searches)
                run = Session(release, editor_driver).run([
                    *opening, *steps.type_prompt(0, "amina"), *steps.run_search(), steps.SETTLE, steps.SCREEN,
                ], name="lowercase-refused-by-the-authored-check")
                evidence("native-no-message-rejection", {"screens": run.screens, "errors": run.page_errors})
                assert len(release.hq.searches) == first_search
                assert run.screens[-1]["query"]["prompts"][0]["error"], run.screens

        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        original = operations.held_app(unit, app_id)
        identities = [(form.unique_id, form.xmlns) for form in original.get_module(0).forms]
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("checked-search-api"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base(document.id), claims="full")
                if stage == "source":
                    evidence("checked-search-source", source)
                [result] = retain.run_bundle([{
                    "id": f"checked-search-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key != "fieldParent"}, result

            original_doc, source_review = read("source")
            assert "search-value-guards" in source_review["firstPublish"], source_review["firstPublish"]
            module_uuid = original_doc["moduleOrder"][0]
            first = original_doc["modules"][module_uuid]["caseListConfig"]["searchInputs"][0]
            assert first["validation"]["rule"]["pattern"] == pattern
            fields = original_doc["modules"][module_uuid]["caseListConfig"]["searchInputs"]
            assert first["validation"]["rule"]["left"]["term"]["searchInputUuid"] == fields[1 if other_prompt else 0]["uuid"]
            assert first["validation"].get("message") == (message if authored_message else None)
            if blank_required:
                assert first["required"]["noMessage"] is True
            edit = "Find a person by name"
            _, result = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{
                    "kind": "updateSearchInput", "moduleUuid": module_uuid, "uuid": first["uuid"],
                    "searchInput": {**{key: value for key, value in first.items() if key != "uuid"}, "label": edit},
                }],
            })
            assert any(change["id"] == "search-value-guards"
                       and "/menu/0/search_config/properties/0/validations" in change["places"]
                       for change in result["firstPublishPlaces"]), result["firstPublishPlaces"]
            payload = result["application"]
            with author.step("checked-search-nova-upload"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
            assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            actual = operations.held_app(unit, app_id)
            assert [(form.unique_id, form.xmlns) for form in actual.get_module(0).forms] == identities
            with project.released(formplayer_runner, database=database, label="checked-search-published") as release:
                observe_required(release, opening, "nova-published")
                run = Session(release, editor_driver).run([
                    *opening, *steps.type_prompt(0, matching_name), steps.SCREEN,
                    *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                ], name="published-valid")
                assert run.screens[0]["query"]["prompts"][0]["label"] == edit
                assert [row["id"] for row in run.screens[-1]["list"]["rows"]] == ["row-client-both"]
                escaped = Session(release, editor_driver).run([
                    *opening, *steps.type_prompt(0, single_quote), *steps.run_search(),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ], name="published-single-quote")
                assert [row["id"] for row in escaped.screens[-1]["list"]["rows"]] == ["row-client-with-quote"]
                first_search = len(release.hq.searches)
                rejected = Session(release, editor_driver).run([
                    *opening, *steps.type_prompt(0, matching_name + "'\""),
                    *steps.run_search(), steps.SETTLE, steps.SCREEN,
                ], name="published-unrepresentable")
                evidence("checked-search-published", {"valid": run.screens, "singleQuote": escaped.screens, "blocked": rejected.screens})
                assert len(release.hq.searches) == first_search
                rejected_message = rejected.screens[-1]["query"]["prompts"][0]["error"]
                assert rejected_message
                if authored_message:
                    assert rejected_message == message
            durable, _ = read("published")
            config = durable["modules"][module_uuid]["caseListConfig"]
            assert config["searchInputs"][0]["validation"] == first["validation"]
            ops.set_json(author, app_id, "/modules/0/search_config/properties/0/label/en", "Name to find")
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            _, result = read("later-hq-edit", expected=durable, reviewChanges=True)
            review = result["review"]
            assert review["kind"] == "changes", review
            updated = review["target"]["modules"][module_uuid]["caseListConfig"]["searchInputs"][0]
            assert updated["uuid"] == first["uuid"] and updated["label"] == "Name to find"


def _describe(doc):
    doc["modules"][0]["search_config"]["description"] = {"en": DESCRIPTION}


def _describe_with_generated_wording(doc):
    doc.setdefault("translations", {}).setdefault("en", {})["case_search.m0.description"] = DESCRIPTION


def _query_answers(run):
    """Formplayer's search screens of a run, as it answered them."""
    answers = [exchange.json() for exchange in run.answered("navigate_menu")]
    return [answer for answer in answers if answer.get("type") == "query"]


def test_web_apps_shows_no_description_for_an_empty_one_or_a_non_breaking_space_and_shows_a_real_one(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    with webapps_hq.project(webapps_documents[BROWSE]) as project:
        to_the_search = [*TO_THE_MENU, steps.SCREEN]
        sides = {
            # Nova's export and HQ's Case List save both open Search directly.
            "nova": ({}, to_the_search),
            "saved": ({"saves": ((pages.CASE_LIST, project.module_id(0)),)}, [*TO_THE_MENU, steps.SCREEN]),
            "described": ({"change": _describe}, to_the_search),
            "generated-description": ({"change": _describe_with_generated_wording}, to_the_search),
        }
        observed = {}
        for name, (made, path) in sides.items():
            with project.released(formplayer_runner, driver=editor_driver, label=name, **made) as release:
                run = Session(release, editor_driver).run(path)
                search = release.doc["modules"][0]["search_config"]
                observed[name] = {
                    "stored": {"description": search.get("description"), "auto_launch": search.get("auto_launch")},
                    "formplayer": [answer.get("description") for answer in _query_answers(run)],
                    "afterTheMenu": {key: key in run.screens[0] for key in ("list", "query")},
                    "search": run.screens[-1].get("query"),
                    "pageErrors": run.page_errors,
                }
        evidence("search-description", observed)
        nova, saved, described = observed["nova"], observed["saved"], observed["described"]
        assert all(not side["pageErrors"] for side in observed.values())

        # What each app stores, and what Formplayer hands the client for it.
        assert nova["stored"] == {"description": {"en": ""}, "auto_launch": True}
        assert saved["stored"] == {"description": {"en": ""}, "auto_launch": True}
        assert nova["formplayer"] == [NBSP] and saved["formplayer"] == [NBSP]
        assert described["formplayer"] == [DESCRIPTION]
        generated = observed["generated-description"]
        assert generated["stored"] == nova["stored"]
        assert generated["formplayer"] == described["formplayer"]

        # The client shows no description for either, and shows the one that has text.
        assert nova["search"] is not None and saved["search"] is not None
        assert nova["search"]["description"] is None
        assert saved["search"]["description"] is None
        assert described["search"]["description"]["text"].strip() == DESCRIPTION
        assert described["search"]["description"]["visible"] is True
        assert generated["search"]["description"] == described["search"]["description"]
        # The same prompts either way.
        assert nova["search"]["prompts"] == saved["search"]["prompts"] == described["search"]["prompts"]

        assert all(side["afterTheMenu"]["query"] for side in observed.values())


def test_web_apps_shows_no_description_on_an_inline_search_before_or_after_the_case_list_save(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    """The same equivalence where the search is part of the form's own entry (``case-list-inline``), the third
    class the register holds for finding 54: the menu opens the search itself on both builds."""
    with webapps_hq.project(webapps_documents["case-list-inline"]) as project:
        observed = {}
        for name, saves in (("nova", ()), ("saved", ((pages.CASE_LIST, project.module_id(0)),))):
            with project.released(formplayer_runner, saves=saves, driver=editor_driver, label=name) as release:
                run = Session(release, editor_driver).run([*TO_THE_MENU, steps.SCREEN])
                observed[name] = {
                    "stored": release.doc["modules"][0]["search_config"].get("description"),
                    "formplayer": [answer.get("description") for answer in _query_answers(run)],
                    "search": run.screens[0].get("query"),
                    "pageErrors": run.page_errors,
                }
        evidence("inline-search-description", observed)
        nova, saved = observed["nova"], observed["saved"]
        assert nova["pageErrors"] == [] and saved["pageErrors"] == []
        assert nova["stored"] == {"en": ""} and saved["stored"] == {"en": ""}
        assert nova["formplayer"] == [NBSP] and saved["formplayer"] == [NBSP]
        assert nova["search"] is not None and nova["search"]["prompts"]
        assert nova["search"]["description"] is None and saved["search"]["description"] is None
        assert nova["search"]["prompts"] == saved["search"]["prompts"]


def test_a_list_search_in_web_apps_finds_a_hidden_columns_value_and_shows_no_column_for_it(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["targeted-hidden-column"]
    # The worker's cases are the ones the document's own restore fixes, made by HQ's receiver.
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run(
                [
                    *steps.open_app("Client villages"),
                    *steps.choose("Clients"),
                    steps.SCREEN,
                    *steps.search_list("Riverside"),
                    steps.SCREEN,
                ]
            )
    listed, by_village = (screen["list"] for screen in run.screens)
    evidence("hidden-column", {"listed": listed, "Riverside": by_village})
    assert run.page_errors == []
    assert [row["id"] for row in listed["rows"]] == ["row-targeted-amina", "row-targeted-baraka"]
    # Amina lives in Riverside, which only the hidden column holds: the search finds her alone.
    assert [row["id"] for row in by_village["rows"]] == ["row-targeted-amina"] and by_village["empty"] is None
    # The hidden column draws nothing: one header, Name, and one cell a row, before the search and after it.
    for shown in (listed, by_village):
        assert [header["text"] for header in shown["headers"]] == ["Name"]
        assert all(len(row["cells"]) == 1 for row in shown["rows"])


def test_a_saved_choice_and_its_label_show_in_default_order(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["targeted-case-choice-values"]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Village visits"), *steps.choose("Members"), steps.SCREEN,
            ])
    assert run.page_errors == []
    listed = run.screens[0]["list"]
    evidence("saved-choice-and-label", listed)
    assert [header["text"] for header in listed["headers"]] == ["Name", "Village", "Village code", "Unassigned", "Zone", "Visit priority", "Visit image", "Visit label"]
    assert [[cell["text"] for cell in row["cells"]] for row in listed["rows"]] == [
        ["Ana", "West", "a", "", "River zone", "Priority", "", "Visit Ana"],
        ["Cy", "past", "past", "Unassigned", "", "Routine", "", "Visit Cy"],
        ["Bea", "East", "z", "", "", "Routine", "", "Visit Bea"],
    ]
    image_cells = [row["cells"][6] for row in listed["rows"]]
    assert [cell["drawn"] for cell in image_cells] == [True, False, False]
    assert image_cells[0]["alt"] == "Assigned to east bank"


def test_reached_choice_columns_show_both_paths_in_each_web_apps_language(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["targeted-reached-choice-columns"]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Related areas"),
                *steps.choose("Members"),
                steps.SCREEN,
                *steps.choose_language("fr", steps.arrive(any_screen=True)),
                steps.SCREEN,
            ])
    assert run.page_errors == []
    observations = [
        [[cell["text"] for cell in row["cells"]] for row in screen["list"]["rows"]]
        for screen in run.screens
    ]
    evidence("web-apps-reached-choice-columns", observations)
    assert observations == [
        [["Ada", "East bank", "West bank", "Hello!"], ["Bea", "", "", "Hello!"]],
        [["Ada", "East bank", "West bank", "Bonjour!"], ["Bea", "", "", "Bonjour!"]],
    ]


def test_web_apps_shows_signed_relative_case_dates(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["targeted-relative-case-dates"]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Visit reminders"), *steps.choose("Members"), steps.SCREEN,
            ])
    assert run.page_errors == []
    listed = run.screens[0]["list"]
    evidence("relative-case-dates", listed)
    assert [header["text"] for header in listed["headers"]] == ["Name", "Months until", "Weeks since", "", "Message"]
    assert [[cell["text"] for cell in row["cells"]] for row in listed["rows"]] == [
        ["Ana", "1", "-4", "", "Bring the card"], ["Bea", "0", "0", "*", ""], ["Cy", "", "", "*", ""],
    ]


def test_an_independent_order_calculation_orders_the_visible_cases(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["targeted-independent-case-order"]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([*steps.open_app("Appointments"), *steps.choose("Visits"), steps.SCREEN])
    (screen,) = run.screens
    shown = screen["list"]
    evidence("independent-order", shown)
    assert run.page_errors == []
    assert [header["text"] for header in shown["headers"]] == ["Name"]
    assert [row["id"] for row in shown["rows"]] == ["row-earlier-c", "row-earlier-z", "row-later", "row-missing"]
    assert all(len(row["cells"]) == 1 for row in shown["rows"])


def test_web_apps_shows_no_header_and_no_cell_for_a_sort_only_column(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    with webapps_hq.project(webapps_documents[BROWSE]) as project:
        with project.released(formplayer_runner) as release:
            run = Session(release, editor_driver).run(
                [*TO_THE_MENU, *steps.fill("#query-properties input", "a"), *steps.run_search(), steps.SCREEN]
            )
    handed = run.answered("navigate_menu")[-1].json()
    shown = run.screens[0]["list"]
    evidence("sort-only-column", {"headers": handed["headers"], "widthHints": handed["widthHints"], "shown": shown})
    # Formplayer hands the client ten columns, the last two (the hidden order column and the calculated column
    # hidden from Results) with no header and no width.
    assert len(handed["headers"]) == 10 and handed["headers"][-2:] == ["", ""] and handed["widthHints"][-2:] == [0, 0]
    assert all(hint > 0 for hint in handed["widthHints"][:-2])
    assert all(len(entity["data"]) == 10 for entity in handed["entities"])
    # The client shows the eight that have one, in order, and eight cells a row.
    assert [header["text"] for header in shown["headers"]] == handed["headers"][:-2]
    assert shown["rows"] and all(len(row["cells"]) == 8 for row in shown["rows"])


# Each Search question's label, and the text of each choice its drop-down lists, as the page holds them.
PROMPT_CHOICES = """() => [...document.querySelectorAll("#query-properties > tr")].map((row) => ({
    label: row.querySelector(".query-caption label")?.textContent.trim() ?? null,
    choices: [...row.querySelectorAll("select option")].map((option) => option.textContent.trim()).filter(Boolean),
}))"""


def test_web_apps_lists_a_lookup_prompts_choices_in_label_order(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["prompt-widgets"]
    # The prompts list the table's rows of the worker's group (``group_name`` against their ``region_group``):
    # "North & coast" and then "East" in the table's row order.
    database = casedata.document_case_database(document)
    database = dataclasses.replace(
        database,
        user_data=(
            *((key, value) for key, value in database.user_data if key != "region_group"),
            ("region_group", "A"),
        ),
    )
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run(
                [
                    *steps.open_app("Inline"),
                    *steps.choose("Followup"),
                    steps.SCREEN,
                    {"eval": PROMPT_CHOICES},
                ]
            )
    prompts = {prompt["label"]: prompt["choices"] for prompt in run.value(-1)}
    evidence("lookup-choices", {"prompts": prompts, "query": run.screens[-1].get("query")})
    assert run.page_errors == [] and run.screens[-1].get("query") is not None
    assert prompts["Region"] == prompts["Regions"] == ["East", "North & coast"]


def test_search_lookup_filter_orders_text_as_numbers(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow

    from proof.editors import pages
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    variant = next(row for row in registry.load_variants()
                   if row.id == "hq-search/choices-filtered-by-an-ordered-text")
    observed = {}
    for label, predicate, expected in (
        ("lexical-right", "name > 'm'", []),
        ("explicit-number", "number(name) > number('m')", []),
        ("numeric-right", "name > '1'", ["2"]),
        ("text-column-right", "name > id", ["10"]),
        ("two-numbers", "number(name) > number(id)", ["10"]),
        ("text-column-below", "name < id", ["2"]),
        ("text-column-below-or-equal", "name <= id", ["2"]),
        ("text-column-above-or-equal", "name >= id", ["10"]),
        ("text-column-nonnumeric-suffix", "name < concat(id, 'x')", []),
        ("text-column-numeric-suffix", "name < concat(id, '0')", ["10", "2"]),
    ):
        with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
            authoring = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            source = variant.change["value"]
            itemset = {**source["itemset"], "nodeset": source["itemset"]["nodeset"].replace("name > 'm'", predicate)}
            ops.set_json(authoring, project.app_id, variant.change["pointer"], {**source, "itemset": itemset})
            table = LookupTable.objects.get(domain=project.unit.domain, tag="districts")
            with project.unit.operation("search-choice-value-controls", label.encode()):
                rows = LookupTableRow.objects.filter(domain=project.unit.domain, table=table).order_by("sort_key", "id")
                for index, row in enumerate(rows):
                    if label.startswith("text-column-") or label == "two-numbers":
                        row.fields["id"] = [Field(value=["2", "10"][index], properties={})]
                        names = ["10", "2"]
                        if label == "text-column-below-or-equal":
                            names = ["2", "11"]
                        if label == "text-column-above-or-equal":
                            names = ["1", "10"]
                        row.fields["name"] = [Field(value=names[index], properties={})]
                    else:
                        row.fields["name"] = [Field(value=str(2 * index), properties={})]
                    row.save()
            from proof.hq import operations
            app = operations.held_app(project.unit, project.app_id)
            app.cloudcare_enabled = True
            app.save()
            menu_id = project.module_id(0)
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_LIST, project.app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused
            with project.released(formplayer_runner) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.arrive(any_screen=True), steps.SCREEN, {"eval": PROMPT_CHOICES},
                ])
        prompts = {row["label"]: row["choices"] for row in run.value(-1)}
        observed[label] = {"choices": prompts, "errors": run.page_errors}
        assert not run.page_errors and prompts["District"] == expected, observed[label]
    evidence("lookup-number-order", observed)


def test_a_stored_search_choice_reads_open_cases_from_the_worker_restore(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    variant = next(row for row in registry.load_variants() if row.id == "hq-search/choices-read-from-open-cases")
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    cases = tuple(
        dataclasses.replace(client, case_id=key, name=name, case_type=case_type, owner_id=owner, indices=())
        for key, name, case_type, owner in (
            ("open-z", "Zebra", "client", seed.user_id),
            ("other-type", "Beta", "household", seed.user_id),
            ("open-a", "Alpha", "client", seed.user_id),
            ("other-worker", "Gamma", "client", "somebody-else"),
        )
    )
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        ops.set_json(author, project.app_id, variant.change["pointer"], variant.change["value"])
        app = operations.held_app(project.unit, project.app_id)
        app.cloudcare_enabled = True
        app.save()
        with project.released(
            formplayer_runner, database=dataclasses.replace(seed, cases=cases),
            label="search-choices-from-case-data",
        ) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                *steps.arrive(any_screen=True), steps.SCREEN, {"eval": PROMPT_CHOICES},
            ])
            observed = {
                "prompts": run.value(-1), "screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs,
                "stored": release.doc["modules"][0]["search_config"]["properties"][5]["itemset"],
            }
            evidence("search-choices-from-case-data", observed)
            prompts = {row["label"]: row["choices"] for row in observed["prompts"]}
            assert not run.page_errors and not run.dialogs, observed
            assert observed["stored"]["nodeset"] == variant.change["value"]["itemset"]["nodeset"], observed
            assert prompts.get("District") == ["Alpha", "Zebra"], observed


def test_search_choices_follow_the_physical_order_of_the_worker_context(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from proof.formplayer.test_restored_case_name_search import _republish_search
    from proof.hq import operations

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    nodeset = "instance('commcaresession')/session/context/*[position() = 3 or position() = 4]"
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        app = operations.held_app(unit, app_id)
        menu = app.modules[0]
        field = next(prompt for prompt in menu.search_config.properties if prompt.name == "district")
        editor_table = field.itemset.instance_id
        field.itemset.nodeset = nodeset
        field.itemset.label = field.itemset.value = field.itemset.sort = "."
        app.cloudcare_enabled = True
        app.save()
        sections = [(pages.CASE_SEARCH, menu.unique_id)]

        def worker(release, title, stage):
            stored = next(prompt for prompt in release.doc["modules"][0]["search_config"]["properties"]
                          if prompt["name"] == "district")
            assert stored["itemset"]["instance_id"] == editor_table
            opening = [
                *steps.open_app("Client search"), *steps.choose(title), *steps.choose("Followup Form"),
                *steps.arrive(any_screen=True), steps.SCREEN,
            ]
            run = Session(release, editor_driver).run([
                *opening, {"eval": PROMPT_CHOICES},
                *steps.type_prompt(5, data.user_id), *steps.type_prompt(0, "Amina"),
                *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
            ])
            observed = {"screens": run.screens, "errors": run.page_errors,
                        "requests": _menu_requests(run), "stored": stored, "choices": run.value(len(opening))}
            evidence(f"search-worker-context-{stage}", observed)
            assert not run.page_errors and not run.dialogs, observed
            # The worker metadata precedes sorting the two available values.
            label = "District" if stage == "source" else "District edited in HQ"
            assert stored["label"]["en"] == label
            assert next(row["choices"] for row in observed["choices"]
                        if row["label"] == label) == [data.username, data.user_id], observed
            requests = [entry["inputs"] for req in observed["requests"] if req["searched"]
                        for entry in req["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            assert requests and requests[-1]["district"] == data.user_id, observed

        with project.released(formplayer_runner, database=data, driver=editor_driver,
                              saves=sections, label="search-worker-context-source") as release:
            worker(release, "Clients", "source")
        title = "Clients by worker context"
        _republish_search(unit, editor_driver, app_id, menu, 0, title, evidence=evidence, review_prompt="district")
        with project.released(formplayer_runner, database=data, driver=editor_driver,
                              saves=sections, label="search-worker-context-reopened") as release:
            worker(release, title, "reopened")


@pytest.mark.parametrize("kind", [
    "all-cases", "filtered-case-type", "case-exists", "first-case",
    "first-case-required", "filtered-second-case-required", "count-positioned-case-names",
    "first-case-field-default", "first-case-hidden-default", "first-case-system-default",
    "count-restored-default", "fractional-case-position", "zero-case-position", "calculated-case-position",
    "numeric-restored-default", "decimal-restored-default", "explicit-text-restored-default",
    "date-restored-hidden-default", "guarded-case-name-required",
    "timestamps-swapped-on-same-restore-order",
    "first-property-position", "first-property-value", "first-property-parent",
    "count-filtered-property", "text-function-required", "text-function-default",
])
def test_search_required_and_default_values_read_the_current_case_restore(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, kind,
):
    from corehq.apps.app_manager.models.case_search import DefaultCaseSearchProperty

    from proof.formplayer.test_restored_case_name_search import _republish_search
    from proof.hq import operations
    from proof.observe.search_address import save_search_prompts

    document = webapps_documents["hq-search"]
    seed = casedata.document_case_database(document)
    sample = next(case for case in seed.cases if case.case_type == "client")
    cases = [(True, ("Amina",)), (False, ("Another client",))] if kind == "filtered-case-type" else [
        (True, ("Amina",)), (False, ()),
    ]
    if kind == "case-exists":
        cases.append(("two", ("Amina", "Another client")))
    elif kind == "timestamps-swapped-on-same-restore-order":
        cases = [(True, ("Amina", "Zuri")), ("swap-timestamps", ("Amina", "Zuri"))]
    elif kind == "guarded-case-name-required":
        cases.append(("many-without-conversion", ("Amina", "Another client")))
    elif kind == "filtered-second-case-required":
        cases = [(True, ("Other", "Amina", "Skip me")), (False, ("Other", "Skip me"))]
    rows = "instance('casedb')/casedb/case"
    required = {
        "all-cases": f"count({rows}) > 0",
        "filtered-case-type": f"count({rows}[@case_type = 'client'][case_name = 'Amina']) > 0",
        "case-exists": f"boolean({rows}[@case_type = 'client'])",
        "first-case-required": f"{rows}[1]/case_name = 'Amina'",
        "filtered-second-case-required": f"{rows}[case_name != 'Skip me'][2]/case_name = 'Amina'",
        "count-positioned-case-names": f"count({rows}[@case_type = 'client'][1]/case_name) = 1",
        "fractional-case-position": f"count({rows}[1.9][1]/case_name) = 1",
        "zero-case-position": f"count({rows}) > 0 and count({rows}[0]/case_name) = 0",
        "calculated-case-position": f"count({rows}[position() mod 2][1]/case_name) = 1",
        "guarded-case-name-required": f"if(count({rows}) = 1, {rows}/case_name = 'Amina', false())",
        "text-function-required": f"substring-before(concat({rows}[1]/case_name, '-'), '-') = 'Amina'",
    }
    default = f"""concat("case_name = '", {rows}[1]/case_name, "'")"""
    scalar_defaults = {
        "count-restored-default": (f"count({rows}[1]/case_name)", ("1", "0")),
        "text-function-default": (f"substring-after(concat('Clinic: ', {rows}[1]/case_name), ': ')", ("Amina", "")),
        "first-property-position": (f"{rows}[1]/case_name[1]", ("Amina", "")),
        "first-property-value": (f"{rows}[1]/case_name[. = 'Amina']", ("Amina", "")),
        "first-property-parent": (f"{rows}[1]/case_name[../@case_type = 'client']", ("Amina", "")),
        "count-filtered-property": (f"count({rows}[1]/case_name[. = 'Amina'])", ("1", "0")),
        "numeric-restored-default": (f"count({rows}) + 1", ("2", "1")),
        "decimal-restored-default": (f"count({rows}) + 1.5", ("2.5", "1.5")),
        "explicit-text-restored-default": (f"string(count({rows}) + 1)", ("2", "1")),
        "date-restored-hidden-default": (
            f"if(count({rows}) > 0, date('2025-10-03'), date('2025-10-04'))", ("2025-10-03", "2025-10-04"),
        ),
    }
    prompt_default = scalar_defaults.get(kind, (f"{rows}[1]/case_name", None))[0]
    defaults_on_prompt = kind in (
        "first-case-field-default", "first-case-hidden-default",
        "first-case-system-default", "timestamps-swapped-on-same-restore-order",
    ) or kind in scalar_defaults

    def configure(app):
        app["cloudcare_enabled"] = True
        config = app["modules"][0]["search_config"]
        first = config["properties"][0]
        config["properties"] = [first]
        first.pop("required", None)
        if defaults_on_prompt:
            first["default_value"] = prompt_default
            first["hidden"] = kind in ("first-case-hidden-default", "first-case-system-default", "date-restored-hidden-default")
            first["exclude"] = kind == "first-case-system-default"
        if kind in required:
            first["required"] = {"doc_type": "Assertion", "test": required[kind],
                                 "text": {"en": "A restored case requires a name."}}
    with webapps_hq.authored_project(document, "A") as project:
        menu_id = save_search_prompts(project, configure)
        app = operations.held_app(project.unit, project.app_id)
        app.get_module_by_unique_id(menu_id).search_config.default_properties = [
            DefaultCaseSearchProperty(property="_xpath_query",
                                      defaultValue=default if kind == "first-case" else "'match-all()'"),
        ]
        app.save()
        opening = [
            *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
            *steps.arrive(any_screen=True), steps.SCREEN,
        ]
        observations = {}
        for configured, names in cases:
            dates = [sample.opened_on] * len(names)
            if kind == "timestamps-swapped-on-same-restore-order":
                dates = ["2025-10-03T09:00:00.000Z", "2025-10-04T09:00:00.000Z"]
                if configured == "swap-timestamps":
                    dates.reverse()
            present = tuple(dataclasses.replace(sample, case_id=f"restore-{index}", name=name,
                                                indices=(), opened_on=opened)
                            for index, (name, opened) in enumerate(zip(names, dates, strict=True)))
            database = dataclasses.replace(seed, cases=present)
            with project.released(
                formplayer_runner, database=database, driver=editor_driver,
                saves=((pages.CASE_SEARCH, menu_id),), label=f"{kind}-{configured}",
            ) as release:
                search_steps = [] if configured == "two" else [
                    *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                ]
                run = Session(release, editor_driver).run([*opening, *search_steps])
                retained = release.doc["modules"][0]["search_config"]
                queries = [query.values("_xpath_query") for query in release.hq.searches]
                observations[str(configured)] = {"screens": run.screens, "requests": queries, "stored": retained}
                evidence(f"search-reading-restored-cases-{configured}", observations[str(configured)])
                assert not run.page_errors, run.page_errors
                if defaults_on_prompt:
                    prompt = retained["properties"][0]
                    assert prompt["default_value"] == prompt_default
                    sent = [entry["inputs"].get(prompt["name"])
                            for request in _menu_requests(run) if request["searched"]
                            for entry in request["queryData"].values()
                            if isinstance(entry, dict) and entry.get("execute")]
                    assert queries, observations[str(configured)]
                    if kind in scalar_defaults:
                        expected = scalar_defaults[kind][1][0 if configured else 1]
                        assert len(sent) == 1 and (sent[0] or "") == expected, observations[str(configured)]
                    elif configured:
                        assert sent == ["Amina"], observations[str(configured)]
                    else:
                        assert len(sent) == 1 and sent[0] in (None, ""), observations[str(configured)]
                elif kind == "first-case":
                    assert retained["default_properties"][0]["defaultValue"] == default
                    expected = f"case_name = '{next(iter(names), '')}'"
                    assert any(expected in values for values in queries), queries
                else:
                    assert retained["properties"][0]["required"]["test"] == required[kind]
                    if configured == "two":
                        assert not release.hq.searches, run.screens
                        assert any("XPath nodeset has more than one node" in alert
                                   for alert in run.screens[-1]["alerts"]), run.screens
                    elif kind == "case-exists":
                        # The case container has no scalar answer. Core's boolean()
                        # reads that empty value, not the presence of the node.
                        assert release.hq.searches, run.screens
                        assert not run.screens[0]["query"]["prompts"][0]["required"]
                    elif configured is True:
                        assert not release.hq.searches
                        assert run.screens[-1]["query"]["prompts"][0]["error"] == "A restored case requires a name."
                    else:
                        assert release.hq.searches, run.screens
        evidence("search-reading-restored-cases", observations)
        if kind.startswith("text-function-"):
            original_module = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu_id)
            title = "Clients for follow-up"
            prompt = observations["True"]["stored"]["properties"][0]["name"]
            _republish_search(
                project.unit, editor_driver, project.app_id, original_module, 0, title,
                evidence=evidence, review_prompt=prompt,
            )
            for configured, names in cases:
                database = dataclasses.replace(seed, cases=tuple(
                    dataclasses.replace(sample, case_id=f"restore-{index}", name=name, indices=())
                    for index, name in enumerate(names)
                ))
                with project.released(
                    formplayer_runner, database=database, driver=editor_driver,
                    saves=((pages.CASE_SEARCH, menu_id),), label=f"{kind}-reopened-{configured}",
                ) as release:
                    run = Session(release, editor_driver).run([
                        *steps.open_app("Client search"), *steps.choose(title), *steps.choose("Followup Form"),
                        *steps.arrive(any_screen=True), steps.SCREEN,
                        *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                    ])
                    evidence(f"{kind}-reopened-{configured}", {
                        "screens": run.screens, "requests": _menu_requests(run), "errors": run.page_errors,
                    })
                    assert not run.page_errors and not run.dialogs, run.screens
                    if kind == "text-function-required":
                        assert bool(release.hq.searches) is not configured
                        if configured:
                            assert run.screens[-1]["query"]["prompts"][0]["error"] == "A restored case requires a name."
                    else:
                        sent = [entry["inputs"].get(prompt)
                                for request in _menu_requests(run) if request["searched"]
                                for entry in request["queryData"].values()
                                if isinstance(entry, dict) and entry.get("execute")]
                        assert len(sent) == 1 and (sent[0] or "") == (names[0] if names else ""), run.screens



CHECKED_REGIONS = """() => [...document.querySelectorAll("fieldset.query-field input[type=checkbox]")].map(box =>
    [box.value, box.labels[0].textContent.trim(), box.checked])"""


def test_web_apps_submits_the_checked_regions_in_their_displayed_order(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["prompt-checkboxes"]
    database = casedata.document_case_database(document)
    database = dataclasses.replace(
        database, user_data=(*((k, v) for k, v in database.user_data if k != "region_group"), ("region_group", "A"))
    )
    opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
    checking = steps.type_prompt(0, "east#,#north")
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *opening, {"eval": CHECKED_REGIONS}, *checking, {"eval": CHECKED_REGIONS},
                *steps.run_search(), steps.SCREEN,
            ])
    boxes = [run.value(len(opening)), run.value(len(opening) + 1 + len(checking))]
    requests = _menu_requests(run)
    submitted = [entry["inputs"]["regions"] for request in requests if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("checkbox-search", {"boxes": boxes, "submitted": submitted})
    assert run.page_errors == []
    assert boxes == [
        [["east", "East", False], ["north", "North & coast", True]],
        [["east", "East", True], ["north", "North & coast", True]],
    ]
    assert submitted == ["east#,#north"], requests


def test_search_shows_both_starting_ranges_and_sends_the_dates(hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence):
    document = webapps_documents["prompt-periods"]
    opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
    observe = {"eval": "() => [...document.querySelectorAll('input.daterange')].map(field => field.value)"}
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run([*opening, observe, *steps.run_search(), steps.SCREEN])
    displayed = run.value(len(opening))
    submitted = [entry["inputs"] for request in _menu_requests(run) if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("starting-search-ranges", {"displayed": displayed, "submitted": submitted})
    assert run.page_errors == []
    assert displayed == ["1/1/2024 to 12/31/2024", "3/10/2024 to 3/11/2024"]
    assert [(input["period"], input["visit_date"]) for input in submitted] == [
        ("__range__2024-01-01__2024-12-31", "__range__2024-03-10__2024-03-11")
    ]


def test_web_apps_shows_each_readable_date_before_the_worker_replaces_the_range(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["prompt-period-spellings"]
    fields = "document.querySelectorAll('input.daterange')"
    opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
    read = {"eval": f"() => [...{fields}].map(field => field.value)"}
    # Setting a new pair and firing change runs the page's own date formatter
    # and query model handlers before its real Search button gathers the fields.
    replace = {"eval": f"""() => {{
        for (const input of {fields}) {{
            input.value = '6/1/2024 to 6/30/2024';
            input.dispatchEvent(new Event('change', {{bubbles: true}}));
        }}
    }}"""}
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run([*opening, read, replace, *steps.run_search(), steps.SCREEN])
    displayed = run.value(len(opening))
    submitted = [entry["inputs"] for request in _menu_requests(run) if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("readable-search-dates", {"displayed": displayed, "submitted": submitted})
    assert run.page_errors == []
    assert displayed == ["1/2/2024 to 2/12/2024 to 5/21/2024", "3/10/2024"]
    assert [(item["period"], item["visit_date"]) for item in submitted] == [
        ("__range__2024-06-01__2024-06-30", "__range__2024-06-01__2024-06-30")
    ]


def test_web_apps_submits_a_workers_range_with_midnight_rollover_and_hour_offset(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["prompt-period-held"]
    database = casedata.document_case_database(document)
    raw = "__range__2024-01-02T24:00:00Z__2024-01-04T00:00:00+00"
    database = dataclasses.replace(database, user_data=(
        *((key, value) for key, value in database.user_data if key != "region_group"),
        ("region_group", raw),
    ))
    opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
    observe = {"eval": "() => document.querySelector('input.daterange').value"}
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([*opening, observe, *steps.run_search(), steps.SCREEN])
    shown = run.value(len(opening))
    submitted = [entry["inputs"]["period"] for request in _menu_requests(run) if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("midnight-starting-dates", {"raw": raw, "displayed": shown, "submitted": submitted})
    assert run.page_errors == []
    assert shown == "1/3/2024 to 1/4/2024"
    assert submitted == ["__range__2024-01-03__2024-01-04"]


BLANK_BOX = """() => [...document.querySelectorAll("input.search-for-blank")].map(box =>
    [box.id, box.labels[0].textContent.trim(), box.checked])"""


def test_web_apps_sends_a_ticked_search_for_blank_before_the_answer(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    """Nova's Name field allows a search for blank: Web Apps draws HQ's box under it and sends the blank before the
    answer (``query.js::encodeValue``), the value Nova's Preview sends for the same answers
    (``completedSearchRequest.test.ts``)."""
    document = webapps_documents["prompt-checkboxes"]
    database = casedata.document_case_database(document)
    database = dataclasses.replace(
        database, user_data=(*((k, v) for k, v in database.user_data if k != "region_group"), ("region_group", "A"))
    )
    opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
    naming = steps.type_prompt(1, "Amina")
    ticking = steps.click("input.search-for-blank")
    with webapps_hq.project(document) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *opening, {"eval": BLANK_BOX}, *naming, *ticking, {"eval": BLANK_BOX},
                *steps.run_search(), steps.SCREEN,
            ])
    boxes = [run.value(len(opening)), run.value(len(opening) + 1 + len(naming) + len(ticking))]
    requests = _menu_requests(run)
    submitted = [entry["inputs"].get("first_name") for request in requests if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("search-for-blank", {"boxes": boxes, "submitted": submitted})
    assert run.page_errors == []
    assert [[label for _, label, _ in shown] for shown in boxes] == [
        ["Include results where 'Name' is blank"]
    ] * 2
    assert [[checked for _, _, checked in shown] for shown in boxes] == [[False], [True]]
    assert submitted == ["#,#Amina"], requests


DEFAULT_SEARCH = "targeted-search-workflow"
TO_RECENT = steps.path(steps.open_app("Search workflows"), steps.choose("Recent patients"))
TYPED = "Amina"
# Where HQ's case search views answer Formplayer (``ota/urls.py``, under ``/a/<domain>/phone/``).
HQ_SEARCH = "/phone/search/"


@pytest.mark.parametrize("advanced,indexed,retained_survey,retained_order,retained_start", [
    pytest.param(False, False, False, False, False, id="raw-primary-result-choices"),
    pytest.param(True, False, False, False, False, id="raw-all-result-choices"),
    pytest.param(False, True, False, False, False, id="indexed-primary-result-choices"),
    pytest.param(True, True, False, False, False, id="indexed-all-result-choices"),
    pytest.param(True, False, True, False, False, id="active-search-beside-survey-with-hidden-type-settings"),
    pytest.param(False, False, False, True, False, id="keeps-order-without-activating-clear"),
    pytest.param(False, False, False, True, True, id="keeps-disabled-starting-values"),
])
def test_search_requests_additional_types_even_when_its_selection_shows_only_the_primary_type(
    advanced, indexed, retained_survey, retained_order, retained_start, hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from urllib.parse import parse_qsl

    from corehq import privileges
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.formplayer.apps import saved_profile
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits, flags
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.new_app import registration_source

    document = webapps_documents[DEFAULT_SEARCH]
    baseline = casedata.document_case_database(document)
    source_case = next(row for row in baseline.cases if row.case_type == "patient")
    cases = (
        dataclasses.replace(source_case, case_id="mixed-patient", name="Patient", indices=()),
        dataclasses.replace(source_case, case_id="mixed-clinic", name="Clinic", case_type="clinic", indices=()),
    )
    selection_mode = "all" if advanced else "primary"
    delivery_mode = "indexed" if indexed else "raw"
    scenario = f"mixed-{delivery_mode}-{selection_mode}"

    def worker_database(stage):
        # Formplayer caches its installed app by build ID, project and worker.
        # Give each flag/profile variant its own native worker and build operation.
        worker = f"{scenario}-{stage}"
        return dataclasses.replace(
            baseline, user_id=worker, username=worker,
            cases=tuple(dataclasses.replace(case, owner_id=worker) for case in cases),
        )

    with webapps_hq.project(document, "maximum") as project:
        unit, app_id = project.unit, project.app_id
        authored = project.export.configuration.hq()
        configured = dataclasses.replace(authored, flags=authored.flags | {"CASE_SEARCH_ADVANCED", "CUSTOM_PROPERTIES"})
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        with flags(configured, unit.record):
            _pages.new_case_module(author, app_id, name="Clinics", case_type="clinic")
            ops.upload_form_source(author, app_id, 3, 0, registration_source, "clinic-registration")
            _pages.save_case_actions(author, app_id, 3, 0, name_path="/data/full_name")
            _pages.save_module_attributes(author, app_id, 2, [("additional_case_types", "clinic")], "choose clinics")
            saved_profile(project, custom_properties={"cc-index-case-search-results": "yes" if indexed else "no"})
            if retained_survey:
                _pages.new_survey_module(author, app_id, name="Community survey")
                def survey_source(name):
                    source = XFormBuilder(name)
                    source.new_question("note", "Survey note", "string")
                    return source.tostring(encoding="unicode")

                ops.upload_form_source(author, app_id, 4, 0, survey_source, "community-survey")
                with author.step("retained survey case types", b"configured before this menu became a survey"):
                    app = operations.held_app(unit, app_id)
                    survey = app.modules[-1]
                    assert survey.doc_type == "Module" and survey.case_type == ""
                    survey.search_config.additional_case_types = ["clinic", "retired_visit"]
                    app.save()
                saved = pages.fresh_section_save(editor_driver, unit, pages.MODULE_SETTINGS, app_id, survey.unique_id)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
                sent = [value for key, value in parse_qsl(saved.save.body.decode()) if key == "additional_case_types"]
                kept = operations.held_app(unit, app_id).modules[-1].search_config.additional_case_types
                evidence("survey-additional-types-hidden-by-hq", {"sent": sent, "kept": kept})
                assert sent == [] and list(kept) == ["clinic", "retired_visit"]


            if retained_order:
                from corehq.apps.app_manager.models.case_search import CaseSearchCustomSortProperty

                with author.step("retain a descending Search order", b"order by case name"):
                    app = operations.held_app(unit, app_id)
                    app.get_module(2).search_config.custom_sort_properties = [
                        CaseSearchCustomSortProperty(property_name="case_name", direction="descending", sort_type="exact")
                    ]
                    app.save()

            if retained_start:
                with author.step("retain starting values before disabling Advanced Search", b"visible and hidden"):
                    app = operations.held_app(unit, app_id)
                    prompts = app.get_module(2).search_config.properties
                    first = next(row for row in prompts if not row.hidden and not row.is_group)
                    first.default_value = "'unsent text'"
                    prompts.append(CaseSearchProperty(
                        name="native_saved_hint", label={"en": "Saved hint"}, hidden=True,
                        exclude=True, default_value="'unsent hidden'",
                    ))
                    app.save()

        target = configured if advanced else dataclasses.replace(configured, flags=configured.flags - {"CASE_SEARCH_ADVANCED"})
        with flags(target, unit.record):
            menu = operations.held_app(unit, app_id).get_module(2)
            form = menu.get_form(0)
            identity = (menu.unique_id, form.unique_id, form.xmlns)
            if retained_order:
                saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu.unique_id)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
                held = operations.held_app(unit, app_id).get_module(2).search_config.custom_sort_properties
                assert [(p.property_name, p.direction, p.sort_type) for p in held] == [
                    ("case_name", "descending", "exact"),
                ]

            def check(stage):
                with project.released(formplayer_runner, database=worker_database(stage), label=f"{scenario}-{stage}") as release:
                    release.hq.capture_search_fixtures = True
                    run = Session(release, editor_driver).run([*TO_RECENT, steps.SCREEN, *steps.run_search(), steps.SCREEN])
                    assert not run.page_errors and not run.dialogs, run.screens
                    requests = [item for item in release.hq.searches if item.fixture]
                    assert requests
                    request = requests[0]
                    fixture = etree.fromstring(request.fixture)
                    hits = set(fixture.xpath("//*[local-name()='case']/@case_id"))
                    choices = [{row["id"] for row in shown["list"]["rows"]} for shown in run.screens]
                    with zipfile.ZipFile(io.BytesIO(release.archive())) as archive:
                        suite = etree.fromstring(archive.read("suite.xml"))
                    [query] = suite.xpath("//query[data[@key='case_type' and contains(@ref,'clinic')]]")
                    nodesets = query.getparent().xpath(".//*[@nodeset]/@nodeset")
                    archive_downloads = [item.status for item in release.hq.exchanges if item.url_name == "direct_ccz"]
                    evidence(stage, {
                        "parameters": [item.params for item in requests], "hits": sorted(hits),
                        "choices": [sorted(rows) for rows in choices],
                        "responses": [reply.json() for reply in run.answered("navigate_menu")],
                        "datum_nodesets": nodesets,
                        "fixture": request.fixture.decode(),
                        "build": release.build_id,
                        "archive_downloads": archive_downloads,
                        "flags": [(item.via, item.verdict) for item in unit.record.flags if item.symbol == "CASE_SEARCH_ADVANCED"],
                    })
                    assert 200 in archive_downloads, "Formplayer must install this stage’s released build."
                    assert set(request.values("case_type")) == {"clinic", "patient"}
                    assert hits == {"mixed-clinic", "mixed-patient"}
                    if retained_order:
                        assert request.values("commcare_sort") == ("-case_name:exact",)
                    assert any("@case_type='clinic'" in nodeset for nodeset in nodesets) is advanced
                    assert query.get("search_on_clear") == ("true" if advanced else None)
                    if retained_start:
                        assert not query.xpath("./prompt/@default")
                        assert not any("unsent" in value for value in request.values("_xpath_query"))
                        source_prompts = release.doc["modules"][2]["search_config"]["properties"]
                        assert {"'unsent text'", "'unsent hidden'"} <= {p.get("default_value") for p in source_prompts}

                    response_queries = [
                        (reply.json().get("queryResponse") or {}) for reply in run.answered("navigate_menu")
                    ]
                    assert [item["searchOnClear"] for item in response_queries if item] == [advanced] * 2
                    expected = {"row-mixed-patient", "row-mixed-clinic"} if advanced else {"row-mixed-patient"}
                    assert choices == [expected] * 2
                    return choices

            observed = check("original")
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                credential = operations.seed_api_user(unit, "mixed-search@example.invalid", edit_locations=True)
                replies = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(replies, data, media, registry.base("hq-case-lists"), claims="full")
            source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
            evidence("mixed-type-search-source", source)
            request = {"id": "mixed-type-search", "mode": "first-read", "input": source,
                       "holds": [{"key": "app", "pointer": "", "value": None}]}
            [reading] = retain.run_bundle([request])
            assert reading["kind"] == "read", reading.get("findings")
            doc = reading["held"][0]["found"]
            menu_uuid = doc["moduleOrder"][2]
            settings = doc["modules"][menu_uuid].get("caseSearchConfig", {})
            if retained_survey:
                survey_uuid = doc["moduleOrder"][-1]
                survey_doc = doc["modules"][survey_uuid]
                assert survey_doc["caseListConfig"]["additionalCaseTypes"] == ["clinic", "retired_visit"]
            assert settings.get("resultRecordTypes") == (None if advanced else "primary-only")
            assert settings["searchOnClear"] == (True if advanced else "inactive")
            if retained_start:
                inputs = doc["modules"][menu_uuid]["caseListConfig"]["searchInputs"]
                held_starts = {item["name"] for item in inputs if item.get("startingValueInactive")}
                assert "native_saved_hint" in held_starts and len(held_starts) == 2, inputs

            if retained_order:
                assert len(settings["requestOrder"]) == 1
                assert settings["requestOrder"][0]["direction"] == "descending"
            [publication] = retain.run_bundle([{**request, "emitApplication": {
                "appId": app_id, "domain": unit.domain, "mutations": [{
                    "kind": "renameForm", "uuid": doc["formOrder"][menu_uuid][0], "newId": "Review records",
                }],
            }}])
            application = publication["application"]
            with author.step("publish-mixed-type-search"):
                result = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert result.status == 200 and result.response["success"], result
            saved = pages.fresh_section_save(editor_driver, unit, pages.MODULE_SETTINGS, app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            reopened = operations.held_app(unit, app_id).get_module(2)
            current = reopened.get_form(0)
            assert (reopened.unique_id, current.unique_id, current.xmlns) == identity
            assert current.name["en"] == "Review records"
            assert observed == check("reopened")


def _menu_requests(run):
    """Each menu navigation the client asked of Formplayer: its query data, what Formplayer answered, and whether
    Formplayer searched HQ to answer it."""
    found = []
    for exchange in run.answered("navigate_menu"):
        asked = exchange.request_json() or {}
        found.append(
            {
                "selections": asked.get("selections"),
                "queryData": asked.get("query_data") or {},
                "screen": exchange.json().get("type"),
                "searched": any(HQ_SEARCH in path for _, path in exchange.asked),
            }
        )
    return found


def test_web_apps_forces_the_sidebars_search_and_runs_the_default_search_again_after_home(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    with webapps_hq.project(webapps_documents[DEFAULT_SEARCH]) as project:
        with project.released(formplayer_runner) as release:
            run = Session(release, editor_driver).run(
                [
                    *TO_RECENT,
                    steps.SCREEN,
                    *steps.type_prompt(0, TYPED),
                    *steps.run_search(),
                    steps.SCREEN,
                    *steps.click(steps.HOME),
                    *TO_RECENT,
                    steps.SCREEN,
                ]
            )
    requests = _menu_requests(run)
    defaulted, searched, again = run.screens
    evidence(
        "default-search-sidebar",
        {
            "requests": requests,
            "screens": [{key: screen.get(key) for key in ("list", "query")} for screen in run.screens],
        },
    )
    assert run.page_errors == []
    # Each time the menu is entered it runs its default search, with no query data, and the search shows beside
    # the results.
    entered = [request for request in requests if request["selections"] == ["2"] and not request["queryData"]]
    assert [(request["screen"], request["searched"]) for request in entered] == [("entities", True)] * 2, requests
    for screen in (defaulted, again):
        assert screen.get("list") is not None and screen.get("query") is not None, screen
        assert screen["query"]["beside"] is True, screen["query"]
    # The worker's Search beside the results: one request that runs a search, forced to be the worker's, with the
    # answer typed, answered with the results.
    executed = [
        request
        for request in requests
        if any(isinstance(entry, dict) and entry.get("execute") for entry in request["queryData"].values())
    ]
    assert len(executed) == 1, requests
    [entry] = executed[0]["queryData"].values()
    assert entry.get("force_manual_search") is True, entry
    assert TYPED in (entry.get("inputs") or {}).values(), entry
    assert (executed[0]["screen"], executed[0]["searched"]) == ("entities", True)
    assert searched.get("list") is not None, searched
    # Asking whether the typed prompt holds sends HQ no search.
    checked = [
        request
        for request in requests
        if request["queryData"] and request not in executed and request["selections"] == ["2"]
    ]
    assert checked and not any(request["searched"] for request in checked), requests

@pytest.mark.parametrize("enabled", [False, True])
def test_web_apps_case_map_follows_the_project_space_toggle(
    enabled, hq, core_runner, webapps_documents, formplayer_runner, editor_driver, evidence,
):
    document = webapps_documents["targeted-case-map"]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document, case_list_map=enabled) as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Coverage map"), *steps.choose("Places"), steps.SCREEN,
            ])
    assert run.page_errors == []
    listed = run.screens[0]["list"]
    evidence("project-map-enabled" if enabled else "project-map-disabled", listed)
    assert listed["mapOffered"] is enabled
    assert len(listed["rows"]) == 2

def test_clear_search_requests_new_results_only_from_a_desktop_query(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    with webapps_hq.project(webapps_documents[DEFAULT_SEARCH]) as project:
        with project.released(formplayer_runner) as release:
            for width in (991, 992):
                small = steps.open_sidebar() if width < 992 else []
                run = Session(release, editor_driver).run(
                    [
                        *TO_RECENT,
                        *small,
                        *steps.type_prompt(0, TYPED),
                        *steps.run_search(),
                        *small,
                        *steps.clear_prompts(),
                        steps.SCREEN,
                    ],
                    viewport={"width": width, "height": 760},
                )
                searched = [request for request in _menu_requests(run) if request["searched"]]
                evidence(f"clear-search-{width}", {"requests": searched, "screen": run.screens[-1]})
                # One default search as the menu opens, one explicit submission with the named patient,
                # and a separate cleared request only on the wide screen.
                assert len(searched) == (3 if width == 992 else 2), searched
                sent = next(entry for entry in searched[1]["queryData"].values() if entry.get("execute"))
                assert TYPED in sent["inputs"].values(), sent
                if width == 992:
                    cleared = next(entry for entry in searched[2]["queryData"].values() if entry.get("execute"))
                    assert not any((cleared.get("inputs") or {}).values()), cleared
                assert not run.page_errors, run.page_errors

def test_web_apps_opens_the_form_with_both_named_search_answers(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    """The form reads two completed searches. The same prompt key has different answers."""
    document = webapps_documents["search-named-parent"]
    database = casedata.document_case_database(document)
    parent = next(row for row in database.cases if row.case_type == "parent_case")
    child = next(row for row in database.cases if row.case_type == "patient")
    parent = dataclasses.replace(parent, name="North")
    child = dataclasses.replace(child, name="River", properties=(("first_name", "West"),),
                                indices=(("parent", parent.case_type, parent.case_id, "child"),))
    database = dataclasses.replace(database, cases=(parent, child))
    observed = {}
    with webapps_hq.project(document) as project:
        for name, saves in (("published", ()), ("saved", tuple(
            (pages.CASE_LIST, project.module_id(index)) for index in (0, 1)
        ))):
            with project.released(formplayer_runner, database=database, saves=saves, driver=editor_driver, label=name) as release:
                path = [*steps.open_app("Inline"), *steps.choose("Followup")]
                for record, answer in ((parent, "North"), (child, "West")):
                    path.extend([
                        *steps.type_prompt(0, answer), *steps.run_search(), steps.SCREEN,
                        *steps.click(f"#menu-region [id='row-{record.case_id}']"),
                        *steps.click(steps.CONTINUE, visible=True, within=steps.WITHIN_MS),
                    ])
                # A menu with form selection after its cases may still offer the form by name.
                path.extend(steps.click(steps.MENU_ROW, "Untitled Form", visible=True, within=steps.WITHIN_MS))
                run = Session(release, editor_driver).run([*path, steps.SCREEN])
                observed[name] = {
                    "answers": [question["answer"] for question in run.screens[-1]["form"]["questions"]],
                    "caseLists": [[row["id"] for row in screen["list"]["rows"]] for screen in run.screens[:-1]],
                    "names": [menu["search_config"]["instance_name"] for menu in release.doc["modules"]],
                    "pageErrors": run.page_errors,
                }
    evidence("named-search-answers", observed)
    for result in observed.values():
        assert result["pageErrors"] == []
        assert result["caseLists"] == [[f"row-{parent.case_id}"], [f"row-{child.case_id}"]]
        assert result["names"] == ["MemberLookup", "FamilyLookup"]
        assert result["answers"] == ["North/West"]


def test_web_apps_keeps_grouped_search_headings_and_answers_after_hq_save(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents["search-grouped-prompts"]
    headings = """() => [...document.querySelectorAll('.search-query-group-header-label')]
        .map(label => label.textContent.trim())"""
    collapse_second = """async () => {
        const content = document.getElementById('group-group_header_2');
        const closed = new Promise(resolve => content.addEventListener('hidden.bs.collapse', resolve, {once: true}));
        document.querySelector('[data-bs-target="#group-group_header_2"]').click();
        await closed;
        return getComputedStyle(content).display === 'none';
    }"""
    observed = {}
    with webapps_hq.project(document) as project:
        for name, saves in (("published", ()), ("saved", ((pages.CASE_LIST, project.module_id(0)),))):
            with project.released(formplayer_runner, saves=saves, driver=editor_driver, label=name) as release:
                opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
                path = [
                    *opening,
                    {"eval": headings},
                    *steps.type_prompt(0, "North"),
                    *steps.type_prompt(1, "River"),
                    {"eval": collapse_second},
                    *steps.run_search(),
                    steps.SCREEN,
                ]
                run = Session(release, editor_driver).run(path)
                sent = [
                    entry["inputs"]
                    for request in _menu_requests(run)
                    if request["searched"]
                    for entry in request["queryData"].values()
                    if isinstance(entry, dict) and entry.get("execute")
                ]
                observed[name] = {
                    "headings": run.value(len(opening)),
                    "collapsed": run.value(len(opening) + 1 + 2 * len(steps.type_prompt(0, ""))),
                    "inputs": sent,
                    "pageErrors": run.page_errors,
                }
    evidence("grouped-search-headings", observed)
    for side in observed.values():
        assert side["headings"] == ["Personal details", "Case details"]
        assert side["collapsed"] is True
        assert side["inputs"] == [{"first_name": "North", "case_name": "River"}]
        assert side["pageErrors"] == []



@pytest.mark.parametrize("group_key", ["group_header_0", "g"], ids=["current", "saved-legacy"])
def test_web_apps_shows_the_uploaded_search_group_heading_after_hq_save(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, group_key
):
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring

    document = webapps_documents["search-grouped-prompts"]
    current_group = "group_header_0"
    key = f"search_property.m0.{group_key}"
    text = "Find a client"
    with webapps_hq.project(document) as project:
        state = project.unit
        if group_key != current_group:
            # Reopen the same representable saved group shape as the matrix's
            # grouped-fields control, whose legacy name is independent of row order.
            app = operations.held_app(state, project.app_id)
            properties = [prop.to_json() for prop in app.get_module(0).search_config.properties]
            for prop in properties:
                if prop.get("group_key") == current_group:
                    prop["group_key"] = group_key
                    if prop.get("is_group"):
                        prop["name"] = group_key
            authoring = Authoring(state, {}, "saved-legacy-search-group", operation=state.operation)
            ops.set_json(authoring, project.app_id, "/modules/0/search_config/properties", properties)
        with state.operation("search-group-heading-upload", document.id.encode()):
            messages = ops.upload_commcare_translation(state, project.app_id, key, text)
        with project.released(
            formplayer_runner, saves=((pages.CASE_LIST, project.module_id(0)),), driver=editor_driver,
        ) as release:
            app = operations.held_app(state, project.app_id)
            heading = app.get_module(0).search_config.properties[0]
            assert heading.group_key == group_key and heading.name == group_key
            assert heading.label["en"] == "Personal details"
            assert app.translations["en"][key] == text
            opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
            run = Session(release, editor_driver).run([
                *opening,
                {"eval": """() => [...document.querySelectorAll('.search-query-group-header-label')]
                    .map(label => label.textContent.trim())"""},
                *steps.type_prompt(0, "North"),
                *steps.type_prompt(1, "River"),
                *steps.run_search(),
                steps.SCREEN,
            ])
        sent = [
            entry["inputs"]
            for request in _menu_requests(run)
            if request["searched"]
            for entry in request["queryData"].values()
            if isinstance(entry, dict) and entry.get("execute")
        ]
        result = {"groupKey": group_key, "headings": run.value(len(opening)), "inputs": sent,
                  "messages": messages, "errors": run.page_errors}
        evidence("uploaded-search-group-heading", result)
        assert result["headings"] == [text, "Case details"]
        assert sent == [{"first_name": "North", "case_name": "River"}]
        assert run.page_errors == []


@pytest.mark.parametrize(
    "dormant_heading", [None, "Previously saved words", "Find a client"],
    ids=["fallback", "dormant-override", "same-override"],
)
def test_canonical_search_group_save_leaves_the_legacy_override_behind(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, dormant_heading,
):
    from urllib.parse import parse_qsl

    from django.urls import resolve

    from proof.checks import changes, source
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations, requests
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring

    document = webapps_documents["search-grouped-prompts"]
    old_group = "g"
    current_group = "group_header_0"
    old_key = f"search_property.m0.{old_group}"
    current_key = f"search_property.m0.{current_group}"
    old_heading = "Find a client"
    database = casedata.document_case_database(document)
    case = next(row for row in database.cases if row.case_type == "patient")
    wanted = dataclasses.replace(case, name="River", properties=(("first_name", "North"),))
    excluded = dataclasses.replace(
        wanted, case_id="55810dad8a87487bb8f49d3a35e8ce4c", name="Other",
    )
    database = dataclasses.replace(database, cases=(wanted, excluded))

    def worker_search(project, label):
        opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
        with project.released(formplayer_runner, label=label, database=database) as release:
            run = Session(release, editor_driver).run([
                *opening,
                {"eval": """() => [...document.querySelectorAll('.search-query-group-header-label')]
                    .map(label => label.textContent.trim())"""},
                *steps.type_prompt(0, "North"),
                *steps.type_prompt(1, "River"),
                *steps.run_search(),
                steps.SCREEN,
            ])
        assert not run.page_errors and not run.dialogs
        inputs = [
            entry["inputs"]
            for request in _menu_requests(run)
            if request["searched"]
            for entry in request["queryData"].values()
            if isinstance(entry, dict) and entry.get("execute")
        ]
        return {
            "headings": run.value(len(opening)),
            "inputs": inputs,
            "matches": [row["id"] for row in run.screens[-1]["list"]["rows"]],
        }

    with webapps_hq.project(document) as project:
        state, app_id = project.unit, project.app_id
        app = operations.held_app(state, app_id)
        properties = [prop.to_json() for prop in app.get_module(0).search_config.properties]
        assert properties[0]["name"] == properties[1]["group_key"] == current_group
        properties[0].update({"name": old_group, "group_key": old_group})
        properties[1]["group_key"] = old_group
        authoring = Authoring(state, {}, "legacy-search-group-canonical-save", operation=state.operation)
        ops.set_json(authoring, app_id, "/modules/0/search_config/properties", properties)
        with state.operation("upload-legacy-search-heading", document.id.encode()):
            ops.upload_commcare_translation(state, app_id, old_key, old_heading)
        if dormant_heading:
            with state.operation("upload-dormant-search-heading", document.id.encode()):
                ops.upload_commcare_translation(state, app_id, current_key, dormant_heading)
        before_app = operations.held_app(state, app_id)
        before = dict(before_app.translations["en"])
        source_before = before_app.to_json()
        assert before[old_key] == old_heading and before.get(current_key) == dormant_heading
        before_strings = parse_app_strings(before_app.create_app_strings("en"))
        assert before_strings[old_key] == old_heading
        assert before_strings.get(current_key) == dormant_heading
        original = worker_search(project, "legacy-search-heading")

        # Use the actual saved Case List request as the starting point.
        # Apply only the key update its sortable array emits for this group.
        page = pages.CASE_LIST
        stable = pages.fresh_section_save(editor_driver, state, page, app_id, project.module_id(0))
        assert stable.save and stable.save.status == 200 and not stable.refused, stable.alerts
        pairs = parse_qsl(stable.save.body.decode("utf-8"), keep_blank_values=True)
        fields = dict(pairs)
        search = json.loads(fields["search_properties"])
        posted = search["properties"]
        assert posted[0]["name"] == posted[1]["group_key"] == old_group
        posted[0].update({"name": current_group, "group_key": current_group})
        posted[1]["group_key"] = current_group
        save_path = stable.save_path
        body = [(name, json.dumps(search) if name == "search_properties" else value) for name, value in pairs]
        request = requests.form_post(state, save_path, body, lang="en")
        view = resolve(save_path)
        result = view.func(request, *view.args, **view.kwargs)
        assert result.status_code == 200, result.content
        saved = operations.held_app(state, app_id)
        actual = [(row.name, row.group_key, row.is_group) for row in saved.get_module(0).search_config.properties]
        expected = [(row["name"], row["group_key"], row["is_group"]) for row in properties]
        expected[0] = (current_group, current_group, True)
        expected[1] = (expected[1][0], current_group, False)
        assert actual == expected
        assert [(row["name"], row["group_key"], row["is_group"]) for row in posted] == expected
        assert dict(saved.translations["en"]) == before
        saved_heading = worker_search(project, "canonical-search-heading")
        # Keep the live heading's words and remove the old address.
        translations = dict(saved.translations)
        canonical_words = dict(translations["en"])
        canonical_words[current_key] = canonical_words.pop(old_key)
        translations["en"] = canonical_words
        ops.set_json(authoring, app_id, "/translations", translations)
        rekeyed = operations.held_app(state, app_id)
        assert dict(rekeyed.translations["en"]) == canonical_words
        assert old_key not in rekeyed.translations["en"]
        after_strings = parse_app_strings(rekeyed.create_app_strings("en"))
        assert old_key not in after_strings
        assert after_strings[current_key] == old_heading
        migrated_heading = worker_search(project, "rekeyed-search-heading")
        register = changes.load()
        capture = {changes.LEGACY_SEARCH_GROUP_WORDING: (
            "/menu/0/search_config/properties/0/group_key",
            f"/app/translations/en/{old_key}",
            f"/app/translations/en/{current_key}",
        )}
        source_changes = source.compare_sources(document.id, source_before, rekeyed.to_json())
        rekey_differences = [
            row.at for row in source_changes if changes.holders(row, register, capture, siblings=source_changes)
        ]
        if dormant_heading is None:
            assert rekey_differences == [f"/translations/en/{old_key}", f"/translations/en/{current_key}"]
        elif dormant_heading == old_heading:
            assert rekey_differences == [f"/translations/en/{old_key}"]
        else:
            assert rekey_differences == [f"/translations/en/{old_key}", f"/translations/en/{current_key}"]

    evidence("canonical-search-heading", {
        "before": original, "afterStockSave": saved_heading, "afterRekey": migrated_heading, "oldKey": old_key,
        "canonicalKey": current_key, "translations": before, "savedRows": actual, "firstPublishPair": rekey_differences,
    })
    expected_query = {
        "inputs": [{"first_name": "North", "case_name": "River"}],
        "matches": [f"row-{wanted.case_id}"],
    }
    assert original == {**expected_query, "headings": [old_heading, "Case details"]}
    assert saved_heading == {
        **expected_query, "headings": [dormant_heading or "Personal details", "Case details"],
    }
    assert migrated_heading == original


@pytest.mark.parametrize("hidden_member", [False, True], ids=["shown-member", "hidden-only-group"])
def test_a_saved_search_group_and_prompt_can_share_one_generated_locale(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, hidden_member,
):
    from lxml import etree

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring

    document = webapps_documents["search-grouped-prompts"]
    group_name, prop_label = "g", "Account code"
    key = f"search_property.m0.{group_name}"
    with webapps_hq.project(document) as project:
        state, app_id = project.unit, project.app_id
        app = operations.held_app(state, app_id)
        properties = [prop.to_json() for prop in app.get_module(0).search_config.properties]
        properties[0].update({"name": group_name, "group_key": group_name})
        properties[1].update({"group_key": group_name, "hidden": hidden_member})
        properties.append({
            "doc_type": "CaseSearchProperty",
            "name": group_name, "label": {"en": prop_label},
            "group_key": properties[-1]["group_key"], "exclude": True,
        })
        authoring = Authoring(state, {}, "shared-search-group-locale", operation=state.operation)
        ops.set_json(authoring, app_id, "/modules/0/search_config/properties", properties)
        app = operations.held_app(state, app_id)
        assert key not in app.translations.get("en", {})
        assert parse_app_strings(app.create_app_strings("en"))[key] == prop_label
        suite = etree.fromstring(app.create_suite())
        assert suite.xpath(f".//group[@key='{group_name}']/display/text/locale[@id='{key}']")
        assert suite.xpath(f".//prompt[@key='{group_name}']/display/text/locale[@id='{key}']")
        opening = [*steps.open_app("Inline"), *steps.choose("Followup"), steps.SCREEN]
        with project.released(formplayer_runner) as release:
            run = Session(release, editor_driver).run([
                *opening,
                {"eval": """() => {
                    const text = (selector) => [...document.querySelectorAll(selector)]
                        .filter(label => label.getClientRects().length !== 0)
                        .map(label => label.textContent.trim());
                    return {
                        headings: text('#query-list-contents .search-query-group-header-label'),
                        prompts: text('#query-list-contents [id="query-group-content"] .query-caption label'),
                    };
                }"""},
            ])
    read = run.value(len(opening))
    labels, prompts = read["headings"], read["prompts"]
    evidence("shared-search-group-locale", {
        "headings": labels, "prompts": prompts, "locale": key, "hiddenMember": hidden_member,
    })
    assert not run.page_errors and not run.dialogs
    assert labels == [prop_label, "Case details"]
    assert prompts == ([] if hidden_member else ["Name"]) + ["Record name", prop_label]


def test_standalone_search_detail_displays_a_hidden_text_value_when_present(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq import privileges

    from proof.hq import operations
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.variants.expressions_and_data import _calculated_column
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    client = next(case for case in data.cases if case.case_type == "client")
    client = dataclasses.replace(client, name="Fixed detail witness",
                                 properties=(("village", "north"), ("not_offered", "north"),
                                             ("last_visit", "2025-01-01")))
    data = dataclasses.replace(data, cases=(client,))
    for label, expected in (
        ("original", ""), ("fixed", ""), ("hidden-without-default", ""), ("hidden", "north"),
    ):
        with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
            authoring = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
            if label == "original":
                registry.named_change("standalone_search_detail_with_wrong_prompt")(authoring, project.app_id)
            elif label.startswith("hidden"):
                change = (
                    "standalone_search_detail_with_hidden_text_default"
                    if label == "hidden"
                    else "standalone_search_detail_with_hidden_prompt"
                )
                registry.named_change(change)(authoring, project.app_id)
            else:
                app = operations.held_app(project.unit, project.app_id)
                app.cloudcare_enabled = True
                app.save()
                ops.set_json(
                    authoring, project.app_id, "/modules/0/case_details/long/columns/-",
                    _calculated_column(
                        "Submitted village",
                        "if(count(current()/../../results) > 0, 'Entered []', 'Unsearched case')",
                    ),
                )
            with project.released(
                formplayer_runner, database=data, driver=editor_driver,
                saves=((pages.CASE_LIST, project.module_id(0)),), label=label,
            ) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.type_prompt(0, "Fixed detail witness"), *steps.run_search(),
                    *steps.click(f"#menu-region [id='row-{client.case_id}']"),
                    {"until": "webapps/detail", "arg": {"selections": ["0", None]}},
                    steps.SCREEN,
                ])
                requests = [search.values("village") for search in release.hq.searches]
                evidence(label, {"screens": run.screens, "errors": run.page_errors, "village": requests})
                assert not run.page_errors and not run.dialogs, (label, run.page_errors, run.dialogs)
                if label.startswith("hidden"):
                    prompt = release.doc["modules"][0]["search_config"]["properties"][1]
                    assert prompt["name"] == "village" and prompt["hidden"] is True, prompt
                if label == "hidden":
                    assert requests == [("north",)], requests
                assert {"header": "Submitted village", "value": f"Entered [{expected}]"} in run.screens[-1]["detail"]["rows"], (
                    label, run.screens,
                )
            if label != "original":
                continue
            unit = project.unit
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                credential = operations.seed_api_user(unit, "result-key@example.invalid", edit_locations=True)

            def read(stage, **options):
                with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                    reads = retain.app_reads(authoring, project.app_id, credential)
                    project_data, media = retain.project_data_reads(authoring, project.app_id, credential)
                source = retain.reading_input(reads, project_data, media, registry.base(document.id), claims="full")
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                [observed] = retain.run_bundle([{
                    "id": f"missing-search-request-key-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert observed["kind"] == "read", observed.get("findings")
                durable = {key: item for key, item in observed["held"][0]["found"].items()
                           if key != "fieldParent"}
                return durable, observed

            initial, _ = read("original")
            menu = initial["moduleOrder"][0]
            [column] = [column for column in initial["modules"][menu]["caseListConfig"]["columns"]
                        if column.get("searchResultDetail")]
            assert column["searchResultDetail"] == {
                "unboundInputName": "not_offered", "prefix": "Entered [", "suffix": "]",
            }
            app = operations.held_app(unit, project.app_id)
            menu_ids = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.get_forms()])
                        for menu in app.get_modules()]
            _, emitted = read("nova-edit", emitApplication={
                "appId": project.app_id, "domain": unit.domain,
                "mutations": [{"kind": "updateColumn", "moduleUuid": menu, "uuid": column["uuid"], "column": {
                    **{key: column[key] for key in ("kind", "header", "expression")},
                    "searchResultDetail": {**column["searchResultDetail"], "prefix": "Searched ["},
                }}],
            })
            application = emitted["application"]
            with authoring.step("publish-the-unbound-search-key"):
                response = operations.apply_upload(
                    unit, nova_shaped_upload(application, application["name"], app_id=project.app_id),
                )
            assert response.status == 200 and response.response["success"], response

            def worker(stage, value):
                saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, project.app_id, project.module_id(0))
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
                with project.released(formplayer_runner, database=data, label=stage) as release:
                    stored = release.doc["modules"][0]["case_details"]["long"]["columns"]
                    [written] = [column for column in stored if column["header"].get("en") == "Submitted village"]
                    assert "not_offered" in written["field"]
                    observed = Session(release, editor_driver).run([
                        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                        *steps.type_prompt(0, "Fixed detail witness"), *steps.run_search(),
                        *steps.click(f"#menu-region [id='row-{client.case_id}']"),
                        {"until": "webapps/detail", "arg": {"selections": ["0", None]}}, steps.SCREEN,
                    ])
                    assert not observed.page_errors and not observed.dialogs, observed.page_errors
                    assert {"header": "Submitted village", "value": value} in observed.screens[-1]["detail"]["rows"]
                    evidence(stage, {"field": written["field"], "detail": observed.screens[-1]["detail"]["rows"]})

            worker("republished-unbound-key", "Searched []")
            durable, _ = read("after-hq-save")
            app = operations.held_app(unit, project.app_id)
            assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.get_forms()])
                    for menu in app.get_modules()] == menu_ids
            store = app.get_module(0).search_config
            prior_prompt = next(prompt for prompt in store.properties if prompt.name == "village")
            added = type(prior_prompt).wrap(prior_prompt.to_json())
            added.name, added.hidden, added.default_value = "not_offered", True, "'north'"
            store.properties.append(added)
            app.save()
            worker("later-hq-supplies-key", "Searched [north]")
            _, revised = read("later-hq-prompt", expected=durable, reviewChanges=True)
            assert revised["review"]["kind"] == "changes", revised["review"]
            config = revised["review"]["target"]["modules"][menu]["caseListConfig"]
            bound = next(item for item in config["columns"] if item["uuid"] == column["uuid"])
            prompt = next(item for item in config["searchInputs"] if item["name"] == "not_offered")
            assert bound["searchResultDetail"]["inputUuid"] == prompt["uuid"]


@pytest.mark.parametrize("village_answer", ["north", ""], ids=["answered", "missing"])
@pytest.mark.parametrize("variant_id", [
    "search-input-in-the-results-detail", "search-input-wrapped-in-the-results-detail",
], ids=["direct", "wrapped"])
def test_an_unguarded_answer_on_a_search_first_result_list(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, village_answer, variant_id,
):
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    variant = next(row for row in registry.load_variants() if row.id == f"hq-search/{variant_id}")
    data = casedata.document_case_database(document)
    client = next(case for case in data.cases if case.case_type == "client")
    client = dataclasses.replace(client, name="Result details witness", properties=(
        ("village", "north"), ("last_visit", "2025-01-01"),
    ))
    data = dataclasses.replace(data, cases=(client,))
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        authoring = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        ops.set_json(authoring, project.app_id, variant.change["pointer"], variant.change["value"])
        app = operations.held_app(project.unit, project.app_id)
        app.cloudcare_enabled = True
        app.save()
        module = app.modules[0]
        assert module.search_config.auto_launch and not module.search_config.inline_search
        assert module.case_details.short.columns[1].field == variant.change["value"]
        with project.released(
            formplayer_runner, database=data, driver=editor_driver,
            saves=((pages.CASE_LIST, project.module_id(0)),), label="search-first-result-prompt",
        ) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"),
                *steps.choose("Followup Form"), *steps.arrive(any_screen=True),
                steps.SCREEN, *steps.type_prompt(0, "Result details witness"),
                *(steps.type_prompt(1, village_answer) if village_answer else []), *steps.run_search(),
                *steps.arrive(any_screen=True), steps.SCREEN,
            ])
            observed = {
                "stored": release.doc["modules"][0]["case_details"]["short"]["columns"][1],
                "screens": run.screens, "pageErrors": run.page_errors,
                "dialogs": run.dialogs, "outcomes": run.outcomes,
            }
            evidence("search-first-result-prompt", observed)
            assert not run.page_errors and not run.dialogs, observed
            assert observed["stored"]["field"] == variant.change["value"], observed
            row, = run.screens[-1]["list"]["rows"]
            assert row["id"] == f"row-{client.case_id}", observed
            assert row["cells"][1]["text"] == village_answer, observed


@pytest.mark.parametrize("answer", [True, False], ids=["answered", "unanswered"])
@pytest.mark.parametrize("calendar", ["date", "date-range"])
def test_standalone_search_detail_displays_the_submitted_date(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, answer, calendar,
):
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    sample = next(case for case in data.cases if case.case_type == "client")
    day = "2025-03-09"
    date_range = "__range__2025-03-01__2025-03-31"
    prompt = "last_visit" if calendar == "date-range" else "dob"
    submitted_value = date_range if calendar == "date-range" else day
    client = dataclasses.replace(sample, name="Date detail witness", properties=(
        ("village", "north"), ("last_visit", day), ("dob", day),
    ))
    data = dataclasses.replace(data, cases=(client,))
    date_entry = [
        {"mark": True},
        {"eval": """() => {
            const field = document.querySelector('#query-list-contents input.date');
            if (!field) throw new Error('The Search date did not open');
            field.focus();
            field.value = '03/09/2025';
            field.dispatchEvent(new Event('input', {bubbles: true}));
            field.dispatchEvent(new Event('change', {bubbles: true}));
            field.blur();
        }"""},
        {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
        steps.SETTLE,
    ]
    if calendar == "date-range":
        date_entry = [{"eval": """() => {
            const field = document.querySelector('#query-list-contents input.daterange');
            if (!field) throw new Error('The Search date range did not open');
            field.value = '3/1/2025 to 3/31/2025';
            field.dispatchEvent(new Event('change', {bubbles: true}));
        }"""}]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        authoring = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        change = calendar.replace("-", "_")
        registry.named_change(f"standalone_search_detail_with_{change}_prompt")(authoring, project.app_id)
        with project.released(
            formplayer_runner, database=data, driver=editor_driver,
            saves=((pages.CASE_LIST, project.module_id(0)),), label="standalone-date-detail",
        ) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                *steps.type_prompt(0, "Date detail witness"), *(date_entry if answer else []), *steps.run_search(),
                *steps.click(f"#menu-region [id='row-{client.case_id}']"),
                {"until": "webapps/detail", "arg": {"selections": ["0", None]}},
                steps.SCREEN,
            ])
    requests = _menu_requests(run)
    submitted = [entry["inputs"].get(prompt) for request in requests if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    observed = {"screens": run.screens, "requests": requests, "errors": run.page_errors, "dialogs": run.dialogs}
    evidence("standalone-date-result", observed)
    assert not run.page_errors and not run.dialogs, observed
    assert submitted == ([submitted_value] if answer else [None]), observed
    expected = f"Entered [{submitted_value if answer else ''}]"
    assert {"header": "Submitted village", "value": expected} in run.screens[-1]["detail"]["rows"], observed


@pytest.mark.parametrize(("key", "excluded", "include_blank"), [
    ("parent/last_visit", False, False),
    ("parent/last_visit", True, False),
    ("parent//last_visit", False, False),
    ("parent/ last_visit", False, False),
    ("(parent)/last_visit", False, False),
    ("parent/last_visit", False, True),
], ids=["native-range-key", "explicit-parent-filter", "non-csql-key", "spaced-key", "grouped-link", "and-blank"])
def test_hq_date_range_with_a_parent_path_matches_only_through_an_explicit_parent_filter(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, key, excluded, include_blank,
):
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty

    from proof.hq import operations
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "client")
    parent = dataclasses.replace(
        sample, case_id="range-parent", case_type="household", name="Visit location",
        properties=(("last_visit", "2025-03-09"),), indices=(),
    )
    client = dataclasses.replace(
        sample, case_id="range-client", name="Related range witness",
        properties=(("last_visit", "2025-01-01"),),
        indices=(("parent", parent.case_type, parent.case_id, "child"),),
    )
    other_parent = dataclasses.replace(parent, case_id="range-later-parent",
                                        properties=() if include_blank else (("last_visit", "2025-04-09"),))
    other_client = dataclasses.replace(
        client, case_id="range-later-client",
        indices=(("parent", other_parent.case_type, other_parent.case_id, "child"),),
    )
    data = dataclasses.replace(database, cases=(parent, client, other_parent, other_client))
    explicit_filter = "parent/last_visit = '2025-03-09'"
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        app.cloudcare_enabled = True
        module = app.modules[0]
        [prompt] = [row for row in module.search_config.properties if row.name == "last_visit"]
        prompt.input_ = "daterange"
        prompt.name = key
        prompt.allow_blank_value = include_blank
        prompt.exclude = excluded
        if excluded:
            module.search_config.default_properties.append(DefaultCaseSearchProperty(
                property="_xpath_query", defaultValue=f'"{explicit_filter}"',
            ))
        app.save()
        with project.released(
            formplayer_runner, database=data, driver=editor_driver,
            saves=((pages.CASE_SEARCH, project.module_id(0)),), label="dated-parent-range",
        ) as release:
            saved = release.doc["modules"][0]["search_config"]["properties"]
            [saved_range] = [row for row in saved if row["name"] == key]
            assert saved_range["input_"] == "daterange" and saved_range["exclude"] is excluded
            entry = [
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                *steps.type_prompt(0, client.name),
            ]
            control = Session(release, editor_driver).run(
                [*entry, *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN], deadline=55,
            )
            worker = Session(release, editor_driver).run([
                *entry, {"eval": """() => {
                    const range = document.querySelector('#query-list-contents input.daterange');
                    if (!range) throw new Error('The Search date range did not open');
                    range.value = '3/1/2025 to 3/31/2025';
                    range.dispatchEvent(new Event('change', {bubbles: true}));
                }"""},
                *(steps.click("input.search-for-blank") if include_blank else []), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
            ], deadline=55)
            hq_ranges = [search.values(key) for search in release.hq.searches]
            hq_filters = [search.values("_xpath_query") for search in release.hq.searches]
    requests = _menu_requests(worker)
    submitted = [payload["inputs"].get(key) for request in requests if request["searched"]
                 for payload in request["queryData"].values() if isinstance(payload, dict) and payload.get("execute")]
    observed = {"control": control.screens, "filtered": worker.screens, "requests": requests,
                "hqRanges": hq_ranges, "hqFilters": hq_filters}
    evidence("explicit-parent-filter" if excluded else "native-range-key-is-literal", observed)
    assert not control.page_errors and not control.dialogs and not worker.page_errors and not worker.dialogs, observed
    ranged = "__range__2025-03-01__2025-03-31"
    assert submitted == [f"#,#{ranged}" if include_blank else ranged], observed
    assert any(row["id"] == "row-range-client" for row in control.screens[-1]["list"]["rows"]), observed
    visible = [row["id"] for row in (worker.screens[-1].get("list") or {}).get("rows", [])]
    if excluded:
        assert visible == ["row-range-client"], observed
        assert not any(hq_ranges) and any(explicit_filter in terms for terms in hq_filters), observed
    else:
        assert visible == (["row-range-later-client"] if include_blank else []), observed
        assert (("", ranged) if include_blank else (ranged,)) in hq_ranges, observed
    # The same wire key from a default expression reaches the same range
    # matcher. CSQL parsing of the key is irrelevant to both sources.
    if key == "parent//last_visit":
        with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
            app = operations.held_app(project.unit, project.app_id)
            app.cloudcare_enabled = True
            search = app.modules[0].search_config
            search.default_properties.append(DefaultCaseSearchProperty(property=key, defaultValue=f"'{ranged}'"))
            app.save()
            with project.released(formplayer_runner, database=data, driver=editor_driver,
                                  saves=((pages.CASE_SEARCH, project.module_id(0)),), label="default-literal-range") as release:
                assert any(field["property"] == key and field["defaultValue"] == f"'{ranged}'"
                           for field in release.doc["modules"][0]["search_config"]["default_properties"])
                default = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.type_prompt(0, client.name), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                ], deadline=55)
                requests = [query.values(key) for query in release.hq.searches]
            assert not default.page_errors and not default.dialogs, default
            assert (ranged,) in requests and not (default.screens[-1].get("list") or {}).get("rows"), default
            evidence("default-range-on-literal-key", {"requests": requests, "worker": default.screens})



@pytest.mark.parametrize("leaf, answer", [
    ("name", "North household"),
    ("case_name", "North household"),
    ("external_id", "hh-001"),
    ("@case_id", "prompt-key-north"),
    ("@case_type", "household"),
    ("_district_code", "North 07"),
    ("date-opened", "17 March"),
    ("date_opened", "2024-03-10"),
    ("last_modified", "2024-03-10T12:00:00.000Z"),
    ("indices.host/name", "North household"),
    ("parent/ name", "North household"),
    ("(parent)/name", "North household"),
], ids=["name", "name-alias", "external-id", "case-id", "case-type", "underscore", "hyphen",
        "opened-day", "modified-clock", "dotted-link", "spaced-key", "parenthesized-link"])
def test_native_search_keeps_the_indexed_key_of_a_related_record(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, leaf, answer,
):
    """The terminal of an HQ Search parameter can name indexed metadata or a literal case property."""
    from corehq import privileges
    from corehq.form_processor.models import CommCareCase

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.search_address import enable_address_search, save_search_prompts

    document = webapps_documents["hq-search"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "client")
    north = dataclasses.replace(
        sample, case_id="prompt-key-north", case_type="household", name="North household",
        external_id="hh-001", opened_on="2024-03-10T12:00:00.000Z", modified_on="2024-03-10T12:00:00.000Z",
        properties=(("_district_code", "North 07"), ("date-opened", "17 March")), indices=(),
    )
    south = dataclasses.replace(
        north, case_id="prompt-key-south", case_type="clinic", name="South clinic",
        external_id="cl-002", opened_on="2024-03-12T12:00:00.000Z", modified_on="2024-03-12T12:00:00.000Z",
        properties=(("_district_code", "South 19"), ("date-opened", "8 April")),
    )
    key = leaf if "/" in leaf else f"parent/{leaf}"
    connection = "indices.host" if key.startswith("indices.host/") else "parent"
    clients = tuple(
        dataclasses.replace(
            sample, case_id=f"client-at-{location}", name="Shared client name",
            properties=(("last_visit", "2025-01-01"), ("visit_note", f"Original {location}")),
            indices=((connection, record.case_type, record.case_id, "child"),),
        )
        for location, record in (("north", north), ("south", south))
    )
    data = dataclasses.replace(database, cases=(north, south, *clients))

    def configure(config):
        configured = enable_address_search(config)
        return dataclasses.replace(configured, flags=configured.flags | {"CASE_SEARCH_RELATED_LOOKUPS"})

    def set_field(app):
        app["cloudcare_enabled"] = True
        row = app["modules"][0]["search_config"]["properties"][1]
        row.update({"name": key, "label": {"en": "Related record"}, "exclude": False})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation, driver=editor_driver)
        module_id = save_search_prompts(project, set_field)
        visit_id = operations.held_app(unit, app_id).modules[0].forms[1].unique_id
        if leaf == "name":
            _pages.save_case_actions(author, app_id, 0, 1, updates={"visit_note": "/data/visit_note"})
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def worker(stage, label):
            with project.released(formplayer_runner, database=data, label=stage) as release:
                if leaf == "_district_code":
                    record = CommCareCase.objects.get_case(north.case_id, unit.domain)
                    assert record.case_json.get(leaf) == answer, record.case_json
                prompt = release.doc["modules"][0]["search_config"]["properties"][1]
                assert (prompt["name"], prompt["label"]["en"]) == (key, label), prompt
                actions = [
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.type_prompt(0, "Shared client name"), *steps.type_prompt(1, answer), *steps.run_search(),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ]
                session = Session(release, editor_driver)
                write = {}
                if leaf == "name":
                    note = f"Visit after {stage} Search"
                    with release.run(f"submit-related-search-{stage}"):
                        run = session._run([
                            *actions, *steps.select_case("client-at-north"), *steps.arrive(form=True),
                            steps.SCREEN, *steps.answer("0", note), *steps.submit_form(),
                        ], release.acting, deadline=70)
                        [response] = run.answered("submit-all")
                        assert response.json()["status"] == "success", response.json()
                        [submission] = release.hq.submissions
                        submitted = etree.fromstring(submission.instance)
                        case = submitted.find(".//{*}case")
                        assert case is not None and case.get("case_id") == "client-at-north"
                        assert case.findtext("{*}update/{*}visit_note") == note
                        for location in ("north", "south"):
                            record = CommCareCase.objects.get_case(f"client-at-{location}", unit.domain)
                            write[location] = record.case_json["visit_note"]
                        assert write == {"north": note, "south": "Original south"}, write
                else:
                    run = session.run(actions)
                received = [case_query.values(key) for case_query in release.hq.searches]
            evidence(f"related-record-search-key-{stage}", {
                "key": key, "received": received, "screens": run.screens, "caseWrites": write,
            })
            assert not run.page_errors and not run.dialogs, run
            assert (answer,) in received, received
            lists = [screen["list"] for screen in run.screens if screen.get("list")]
            assert lists and [row["id"] for row in lists[0]["rows"]] == ["row-client-at-north"]

        worker("source", "Related record")
        if leaf != "name":
            return

        def identities():
            app = operations.held_app(unit, app_id)
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]

        original = identities()
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("related-key-api-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

        def source_input():
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(answers, project_data, media, registry.base(document.id), claims="full")

        source = source_input()
        evidence("related-record-search-key-hq-source", source)
        read = {"id": "related-record-search-name", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}]}
        [outcome] = retain.run_bundle([read])
        assert outcome["kind"] == "read", outcome.get("findings")
        doc = outcome["held"][0]["found"]
        module = doc["moduleOrder"][0]
        [prompt] = [one for one in doc["modules"][module]["caseListConfig"]["searchInputs"] if one["name"] == key]
        label = "Household name"
        [publication] = retain.run_bundle([{**read, "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateSearchInput", "moduleUuid": module, "uuid": prompt["uuid"],
                "searchInput": {**{k: v for k, v in prompt.items() if k != "uuid"}, "label": label},
            }],
        }}])
        assert publication["kind"] == "read", publication.get("findings")
        app = publication["application"]
        result = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
        case_management = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, visit_id)
        assert case_management.save and case_management.save.status == 200 and not case_management.refused, case_management
        assert identities() == original
        worker("reopened", label)
        [published_read] = retain.run_bundle([{**read, "input": source_input()}])
        assert published_read["kind"] == "read", published_read.get("findings")
        published_doc = {name: value for name, value in published_read["held"][0]["found"].items()
                         if name != "fieldParent"}
        later_label = "Household name confirmed in HQ"
        current = operations.held_app(unit, app_id)
        [saved_prompt] = [row for row in current.modules[0].search_config.properties if row.name == key]
        saved_prompt.label["en"] = later_label
        current.save()
        later_save = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module_id)
        assert later_save.save and later_save.save.status == 200 and not later_save.refused, later_save
        worker("later-hq-edit", later_label)
        [later] = retain.run_bundle([{**read, "input": source_input(), "expected": published_doc, "reviewChanges": True}])
        assert later["kind"] == "read", later.get("findings")
        review = later["review"]
        evidence("related-record-search-later-review", review)
        assert review["kind"] == "changes", review
        [revised] = [row for row in review["target"]["modules"][module]["caseListConfig"]["searchInputs"]
                     if row["uuid"] == prompt["uuid"]]
        assert revised["name"] == key and revised["label"] == later_label
        assert identities() == original


@pytest.mark.parametrize(("widget", "compound"), [
    ("text", False), ("lookup", False), ("multi-select", False), ("checkboxes", False),
    ("text", True), ("multi-select", True),
], ids=["text", "lookup", "multi-select", "checkboxes", "compound-text", "compound-multi-select"])
def test_standalone_search_detail_keeps_the_physical_related_prompt_key(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, widget, compound,
):
    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    property_name, prompt_index, answer, other = (
        ("village", 1, "north", "south") if widget == "text" else ("district", 5, "d1", "different")
    )
    multi_widget = {"multi-select": "select", "checkboxes": "checkbox"}.get(widget)
    chosen = "d1#,#d2" if multi_widget else answer
    submitted_value = "d2#,#d1" if multi_widget else answer
    request_key = f"parent/{property_name}"
    document = webapps_documents["hq-search"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "client")
    parent = dataclasses.replace(
        sample, case_id="detail-parent", case_type="household", name="Upper village",
        properties=((property_name, answer),), indices=(),
    )
    client = dataclasses.replace(
        sample, case_id="detail-client", name="Related village witness",
        properties=((property_name, other), ("last_visit", "2025-01-01")),
        indices=(("parent", parent.case_type, parent.case_id, "child"),),
    )
    data = dataclasses.replace(database, cases=(parent, client))

    def configure(original):
        settings = enable_address_search(original)
        return dataclasses.replace(settings, flags=settings.flags | {"CASE_SEARCH_RELATED_LOOKUPS"})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        variant = ("optional_standalone_search_detail" if widget == "text" else
                   "standalone_search_detail_with_choice_prompt")
        registry.named_change(variant)(author, app_id)
        ops.set_json(author, app_id, f"/modules/0/search_config/properties/{prompt_index}/name", request_key)
        if multi_widget:
            ops.set_json(author, app_id, f"/modules/0/search_config/properties/{prompt_index}/input_", multi_widget)
        module = operations.held_app(unit, app_id).modules[0]
        before = module.case_details.long.columns[-1].field.replace(f"'{property_name}'", f"'{request_key}'")
        if compound:
            before = before.replace("concat('Entered [',", "concat(./case_name, ' Entered [',")
        ops.set_json(author, app_id, f"/modules/0/case_details/long/columns/{len(module.case_details.long.columns)-1}/field", before)
        witness = f"physical-related-prompt-{'compound-' if compound else ''}{widget}"
        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules]

        original_ids = identities()
        menu_id = original_ids[0][0]

        def open_settings():
            for page in (pages.CASE_SEARCH, pages.CASE_LIST, pages.CASE_DETAIL):
                saved = pages.fresh_section_save(editor_driver, unit, page, app_id, menu_id)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def worker(stage, prefix):
            with project.released(formplayer_runner, database=data, label=f"{witness}-{stage}") as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.type_prompt(0, "Related village witness"), *steps.type_prompt(prompt_index, chosen), *steps.run_search(),
                    *steps.click(f"#menu-region [id='row-{client.case_id}']"),
                    {"until": "webapps/detail", "arg": {"selections": ["0", None]}},
                    steps.SCREEN,
                ])
            requests = _menu_requests(run)
            submitted = [entry["inputs"] for request in requests if request["searched"]
                         for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            observed = {"screens": run.screens, "requests": requests, "errors": run.page_errors, "dialogs": run.dialogs}
            evidence(f"{witness}-{stage}", observed)
            assert not run.page_errors and not run.dialogs, observed
            assert len(submitted) == 1 and submitted[0][request_key] == submitted_value, observed
            row_prefix = f"{client.name} " if compound else ""
            assert {"header": "Submitted village", "value": f"{row_prefix}{prefix}{submitted_value}]"} in run.screens[-1]["detail"]["rows"], observed

        open_settings()
        worker("source", "Entered [")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("related-prompt-api-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base(document.id), claims="full")
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                if stage == "source":
                    evidence(f"{witness}-reader-source", source)
                [result] = retain.run_bundle([{
                    "id": f"{witness}-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key != "fieldParent"}, result

            def detail_column(doc):
                config = doc["modules"][doc["moduleOrder"][0]]["caseListConfig"]
                [found] = [column for column in config["columns"] if column["header"] == "Submitted village"]
                [prompt] = [prompt for prompt in config["searchInputs"] if prompt["property"] == property_name]
                if compound:
                    assert prompt["uuid"] in json.dumps(found["searchResultCalculation"]["expression"])
                else:
                    assert prompt["uuid"] == found["searchResultDetail"]["inputUuid"]
                return found

            def prefix_in(column, prefix):
                if not compound:
                    return {"searchResultDetail": {**column["searchResultDetail"], "prefix": prefix}}
                rendered = json.dumps(column["searchResultCalculation"])
                assert " Entered [" in rendered
                return {"searchResultCalculation": json.loads(rendered.replace(" Entered [", f" {prefix}"))}

            def check_prefix(column, prefix):
                if compound:
                    assert f" {prefix}" in json.dumps(column["searchResultCalculation"])
                else:
                    assert column["searchResultDetail"]["prefix"] == prefix

            adopted, _ = read("source")
            detail = detail_column(adopted)
            _, result = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{
                    "kind": "updateColumn", "moduleUuid": adopted["moduleOrder"][0], "uuid": detail["uuid"],
                    "column": {**{key: detail[key] for key in ("kind", "header", "expression")},
                               **prefix_in(detail, "Searched [")},
                }],
            })
            application = result["application"]
            with author.step("related-prompt-nova-upload"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            open_settings()
            assert identities() == original_ids
            published, _ = read("published")
            check_prefix(detail_column(published), "Searched [")
            worker("reopened", "Searched [")

            refreshed = operations.held_app(unit, app_id)
            [held] = [column for column in refreshed.modules[0].case_details.long.columns
                      if column.header.get("en") == "Submitted village"]
            held.field = held.field.replace("Searched [", "Checked in HQ [")
            refreshed.save()
            open_settings()
            _, changed = read("later-hq-edit", expected=published, reviewChanges=True)
            assert changed["review"]["kind"] == "changes", changed["review"]
            check_prefix(detail_column(changed["review"]["target"]), "Checked in HQ [")


@pytest.mark.parametrize("input_type", ["select1", "select", "checkbox"])
def test_hidden_choice_defaults_reach_both_search_result_views(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, input_type,
):
    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    client = dataclasses.replace(
        next(case for case in data.cases if case.case_type == "client"),
        name="Hidden choice detail", properties=(("village", "north"), ("last_visit", "2025-01-01"), ("district", "d1")),
    )
    data = dataclasses.replace(data, cases=(client,))
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        registry.named_change("standalone_search_detail_with_multiple_choices")(author, project.app_id)
        path = "instance('search-input:results')/input/field[@name = 'district']"
        ops.set_json(author, project.app_id, "/modules/0/case_details/short/columns/1/field", f"concat('Choices [', {path}, ']')")
        app = operations.held_app(project.unit, project.app_id)
        prompt = app.modules[0].search_config.properties[5]
        prompt.input_ = input_type
        prompt.hidden = True
        default = "d1" if input_type == "select1" else "d1#,#d2"
        prompt.default_value = f"'{default}'"
        app.save()

        def save():
            for page in (pages.CASE_SEARCH, pages.CASE_LIST):
                saved = pages.fresh_section_save(editor_driver, project.unit, page, project.app_id, project.module_id(0))
                assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(project.unit, project.app_id).modules]

        def worker(release, prefix):
            held = release.doc["modules"][0]["search_config"]["properties"][5]
            assert (held["input_"], held["hidden"], held["default_value"]) == (input_type, True, f"'{default}'")
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                *steps.type_prompt(0, client.name), *steps.run_search(),
                *steps.arrive(any_screen=True), steps.SCREEN,
                *steps.click(f"#menu-region [id='row-{client.case_id}']"),
                {"until": "webapps/detail", "arg": {"selections": ["0", None]}}, steps.SCREEN,
            ])
            requests = _menu_requests(run)
            observed = {"screens": run.screens, "requests": requests, "errors": run.page_errors, "dialogs": run.dialogs}
            evidence(f"hidden-{input_type}-{prefix}-default-and-results", observed)
            assert not run.page_errors and not run.dialogs, observed
            submitted = [entry["inputs"].get("district") for request in requests if request["searched"]
                         for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            assert submitted == [default], observed
            [row] = run.screens[-2]["list"]["rows"]
            assert row["id"] == f"row-{client.case_id}" and row["cells"][1]["text"] == f"Choices [{default}]", observed
            assert {"header": "Submitted village", "value": f"{prefix}{default}]"} in run.screens[-1]["detail"]["rows"], observed

        original_ids = identities()
        save()
        with project.released(formplayer_runner, database=data, label="hidden-choice-source") as release:
            worker(release, "Entered [")
        unit = project.unit
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("hidden-choice-result-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, project.app_id, credential)
                project_data, media = retain.project_data_reads(author, project.app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base(document.id), claims="full")
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                if stage == "source":
                    evidence(f"hidden-{input_type}-choice-result-source", source)
                [result] = retain.run_bundle([{
                    "id": f"hidden-choice-results-{input_type}-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key != "fieldParent"}, result

            original, _ = read("source")
            menu = original["moduleOrder"][0]
            config = original["modules"][menu]["caseListConfig"]
            resolved = [column for column in config["columns"] if column.get("searchResultDetail")]
            assert len(resolved) == 2
            [prompt] = [field for field in config["searchInputs"] if field["name"] == "district"]
            assert prompt["hidden"] and {column["searchResultDetail"]["inputUuid"] for column in resolved} == {prompt["uuid"]}
            [details] = [column for column in resolved if column.get("notOnList")]
            _, edited = read("nova-edit", emitApplication={
                "appId": project.app_id, "domain": unit.domain,
                "mutations": [{"kind": "updateColumn", "moduleUuid": menu, "uuid": details["uuid"], "column": {
                    **{key: details[key] for key in ("kind", "header", "expression")},
                    "searchResultDetail": {**details["searchResultDetail"], "prefix": "Searched ["},
                }}],
            })
            application = edited["application"]
            with author.step("hidden-choice-result-publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=project.app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            save()
            assert identities() == original_ids
            published, _ = read("published")
            with project.released(formplayer_runner, database=data, label="hidden-choice-reopened") as release:
                worker(release, "Searched [")

            app = operations.held_app(unit, project.app_id)
            [column] = [column for column in app.modules[0].case_details.long.columns
                        if column.header.get("en") == "Submitted village"]
            column.field = column.field.replace("Searched [", "Checked in HQ [")
            app.save()
            save()
            _, changed = read("later-hq-edit", expected=published, reviewChanges=True)
            review = changed["review"]
            assert review["kind"] == "changes", review
            revised = review["target"]["modules"][menu]["caseListConfig"]["columns"]
            [updated] = [column for column in revised if column["uuid"] == details["uuid"]]
            assert updated["searchResultDetail"]["prefix"] == "Checked in HQ ["


@pytest.mark.parametrize(("shared_header", "result_only_detail"), [
    (False, False),
    (True, False),
    (False, True),
    (True, True),
], ids=["search-only-list", "distinct-formulas-same-header", "search-only-detail",
        "search-only-list-and-detail-same-header"])
def test_search_result_calculation_combines_the_row_with_two_submitted_fields(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, shared_header, result_only_detail,
):
    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    client = dataclasses.replace(
        next(case for case in data.cases if case.case_type == "client"),
        name="Two Search inputs", properties=(("village", "north"), ("last_visit", "2025-01-01"), ("district", "d1")),
    )
    data = dataclasses.replace(data, cases=(client,))
    village = "instance('search-input:results')/input/field[@name = 'village']"
    district = "instance('search-input:results')/input/field[@name = 'district']"
    result = f"concat(./case_name, ': ', string({village}), ': ', if(count({district}) > 0, string({district}), 'any district'))"
    guarded = f"if(count(current()/../../results) > 0, {result}, concat('Local: ', ./case_name))"
    detail = result if result_only_detail else guarded
    list_formula = detail.replace("': '", "' | '", 1) if shared_header else result
    witness = f"compound-result-formula-{shared_header}-{result_only_detail}"
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        registry.named_change("standalone_search_detail_with_multiple_choices")(author, project.app_id)
        app = operations.held_app(project.unit, project.app_id)
        [column] = [column for column in app.modules[0].case_details.long.columns
                    if column.header.get("en") == "Submitted village"]
        column.header = {"en": "Search inputs"}
        column.field = detail
        if shared_header:
            app.modules[0].case_details.short.columns[1].header = {"en": "Search inputs"}
        app.save()
        ops.set_json(author, project.app_id, "/modules/0/case_details/short/columns/1/field", list_formula)
        unit, app_id = project.unit, project.app_id
        sections = tuple((page, project.module_id(0)) for page in (pages.CASE_SEARCH, pages.CASE_LIST, pages.CASE_DETAIL))

        def worker(release, stage, detail_separator):
            for submitted, shown in (("", "any district"), ("d1", "d1")):
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.type_prompt(0, client.name), *steps.type_prompt(1, "north"),
                    *(steps.type_prompt(5, submitted) if submitted else []), *steps.run_search(),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                    *steps.click(f"#menu-region [id='row-{client.case_id}']"),
                    {"until": "webapps/detail", "arg": {"selections": ["0", None]}}, steps.SCREEN,
                ])
                observed = {"screens": run.screens, "errors": run.page_errors, "dialogs": run.dialogs, "requests": _menu_requests(run)}
                evidence(f"{witness}-{stage}-{submitted or 'absent'}", observed)
                assert not run.page_errors and not run.dialogs, observed
                list_separator = " | " if shared_header else ": "
                wanted = f"{client.name}{list_separator}north: {shown}"
                [row] = run.screens[-2]["list"]["rows"]
                assert row["id"] == f"row-{client.case_id}" and row["cells"][1]["text"] == wanted, observed
                shown_detail = f"{client.name}{detail_separator}north: {shown}"
                assert {"header": "Search inputs", "value": shown_detail} in run.screens[-1]["detail"]["rows"], observed


        def identities():
            app = operations.held_app(unit, app_id)
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]

        original_ids = identities()
        with project.released(
            formplayer_runner, database=data, driver=editor_driver, saves=sections,
            label="result-formula-combines-row-and-prompts",
        ) as release:
            saved = release.doc["modules"][0]["case_details"]
            assert saved["short"]["columns"][1]["field"] == list_formula
            assert any(column["field"] == detail for column in saved["long"]["columns"])
            worker(release, "source", ": ")

        def save():
            for page, menu in sections:
                saved = pages.fresh_section_save(editor_driver, unit, page, app_id, menu)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("result-formula-api-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base(document.id), claims="full")
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                if stage == "source":
                    evidence(f"{witness}-source", source)
                [found] = retain.run_bundle([{
                    "id": f"{witness}-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert found["kind"] == "read", found.get("findings")
                raw = found["held"][0]["found"]
                return {key: value for key, value in raw.items() if key != "fieldParent"}, found

            original, _ = read("source")
            menu = original["moduleOrder"][0]
            config = original["modules"][menu]["caseListConfig"]
            columns = [item for item in config["columns"] if item.get("searchResultCalculation")]
            [column] = [item for item in columns if item.get("visibleInDetail", True)]
            [short] = [item for item in columns if item.get("visibleInList", True) and not item.get("notOnList")]
            assert short["uuid"] != column["uuid"]
            result_branch = column["searchResultCalculation"]
            assert result_branch.get("searchOnly", False) is result_only_detail
            first_separator = result_branch["expression"]["parts"][1]
            assert first_separator["term"]["value"] == ": "
            first_separator["term"]["value"] = " / "
            _, publication = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{
                    "kind": "updateColumn", "moduleUuid": menu, "uuid": column["uuid"],
                    "column": {**{key: column[key] for key in ("kind", "header", "expression")},
                               "searchResultCalculation": result_branch},
                }],
            })
            application = publication["application"]
            with author.step("publish-result-formula-to-original-app"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            save()
            assert identities() == original_ids
            published, _ = read("published")
            with project.released(formplayer_runner, database=data, label="put-result-formula-back") as release:
                worker(release, "published", " / ")
            app = operations.held_app(unit, app_id)
            [in_hq] = [item for item in app.modules[0].case_details.long.columns if item.header.get("en") == "Search inputs"]
            in_hq.field = in_hq.field.replace(" / ", " checked ")
            if not result_only_detail:
                in_hq.field = "cond" + in_hq.field.removeprefix("if")
            app.save()
            save()
            _, later = read("later-hq-edit", expected=published, reviewChanges=True)
            review = later["review"]
            assert review["kind"] == "changes", review
            [after] = [item for item in review["target"]["modules"][menu]["caseListConfig"]["columns"] if item["uuid"] == column["uuid"]]
            assert after["searchResultCalculation"]["expression"]["parts"][1]["term"]["value"] == " checked "


@pytest.mark.parametrize("input_type", ["select", "checkbox"])
def test_standalone_search_detail_displays_the_submitted_multiple_choices(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, input_type,
):
    """The result detail receives the original checked keys as one value."""
    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    sample = next(case for case in data.cases if case.case_type == "client")
    client = dataclasses.replace(sample, name="Choice detail witness", properties=(
        ("village", "north"), ("last_visit", "2025-01-01"), ("district", "d1"),
    ))
    data = dataclasses.replace(data, cases=(client,))
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        unit, app_id = project.unit, project.app_id
        authoring = Authoring(unit, {}, document.id, operation=unit.operation)
        registry.named_change("standalone_search_detail_with_multiple_choices")(authoring, app_id)
        app = operations.held_app(unit, app_id)
        app.modules[0].search_config.properties[5].input_ = input_type
        app.save()

        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules]

        original_ids = identities()
        opened_pages = ((pages.CASE_SEARCH, original_ids[0][0]), (pages.CASE_LIST, original_ids[0][0]))

        def save():
            for page, menu in opened_pages:
                saved = pages.fresh_section_save(editor_driver, unit, page, app_id, menu)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def worker_read(prefix, scenarios):
            with project.released(formplayer_runner, database=data, label=f"choice-detail-{input_type}") as release:
                for value, encoded in scenarios:
                    run = Session(release, editor_driver).run([
                        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                        *steps.type_prompt(0, "Choice detail witness"),
                        *(steps.type_prompt(5, value) if value else []), *steps.run_search(),
                        *steps.click(f"#menu-region [id='row-{client.case_id}']"),
                        {"until": "webapps/detail", "arg": {"selections": ["0", None]}},
                        steps.SCREEN,
                    ])
                    requests = _menu_requests(run)
                    submitted = [entry["inputs"].get("district") for request in requests if request["searched"]
                                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
                    observed = {
                        "screens": run.screens, "requests": requests, "errors": run.page_errors, "dialogs": run.dialogs,
                    }
                    evidence(f"{input_type}-{prefix.strip(' [')}-{value or 'empty'}", observed)
                    assert not run.page_errors and not run.dialogs, observed
                    assert submitted == [encoded or None], observed
                    assert {"header": "Submitted village", "value": f"{prefix}{encoded}]"} in (
                        run.screens[-1]["detail"]["rows"]
                    ), observed

        save()
        worker_read("Entered [", [("d1#,#d2", "d2#,#d1")])
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with authoring.step("choice-detail-api-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(authoring, app_id, credential)
                project_data, media = retain.project_data_reads(authoring, app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base(document.id), claims="full")
                if stage == "source":
                    evidence(f"{input_type}-choice-detail-source", source)
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                [result] = retain.run_bundle([{
                    "id": f"choice-detail-{input_type}-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}],
                    **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key != "fieldParent"}, result

            original, _ = read("source")
            menu = original["moduleOrder"][0]

            def details(doc):
                config = doc["modules"][doc["moduleOrder"][0]]["caseListConfig"]
                [column] = [column for column in config["columns"] if column["header"] == "Submitted village"]
                [prompt] = [prompt for prompt in config["searchInputs"] if prompt["uuid"] == column["searchResultDetail"]["inputUuid"]]
                assert prompt["type"] == ("multi-select" if input_type == "select" else "checkboxes")
                assert prompt["name"] == "district"
                return column

            column = details(original)
            _, publication = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{
                    "kind": "updateColumn", "moduleUuid": menu, "uuid": column["uuid"],
                    "column": {**{key: column[key] for key in ("kind", "header", "expression")},
                               "searchResultDetail": {**column["searchResultDetail"], "prefix": "Searched ["}},
                }],
            })
            application = publication["application"]
            with authoring.step("choice-detail-nova-upload"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            save()
            assert identities() == original_ids
            published, _ = read("published")
            assert details(published)["searchResultDetail"]["prefix"] == "Searched ["
            worker_read("Searched [", [("", ""), ("d1", "d1"), ("d1#,#d2", "d2#,#d1")])

            app = operations.held_app(unit, app_id)
            [held_column] = [column for column in app.modules[0].case_details.long.columns
                             if column.header.get("en") == "Submitted village"]
            held_column.field = held_column.field.replace("Searched [", "Checked in HQ [")
            app.save()
            save()
            _, changed = read("later-hq-edit", expected=published, reviewChanges=True)
            review = changed["review"]
            assert review["kind"] == "changes", review
            assert details(review["target"])["searchResultDetail"]["prefix"] == "Checked in HQ ["
            evidence(f"{input_type}-choice-detail-reopened", {
                "app": app_id, "identities": identities(), "hqEdit": "Checked in HQ [",
            })


@pytest.mark.parametrize("input_type", ["select", "checkbox"])
def test_web_apps_results_list_reads_the_submitted_multiple_choices(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, input_type,
):
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    client = dataclasses.replace(
        next(case for case in data.cases if case.case_type == "client"),
        name="Search Results choices", properties=(("village", "north"), ("last_visit", "2025-01-01"), ("district", "d1")),
    )
    data = dataclasses.replace(data, cases=(client,))
    formula = """concat('Choices [', instance('search-input:results')/input/field[@name = 'district'], ']')"""
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        ops.set_json(author, project.app_id, "/modules/0/case_details/short/columns/1/field", formula)
        app = operations.held_app(project.unit, project.app_id)
        app.cloudcare_enabled = True
        app.modules[0].search_config.properties[5].input_ = input_type
        app.save()
        with project.released(
            formplayer_runner, database=data, driver=editor_driver,
            saves=((pages.CASE_SEARCH, project.module_id(0)), (pages.CASE_LIST, project.module_id(0))),
            label="multiple-choices-on-results",
        ) as release:
            assert release.doc["modules"][0]["case_details"]["short"]["columns"][1]["field"] == formula
            for chosen, expected in (("", ""), ("d1", "d1"), ("d1#,#d2", "d2#,#d1")):
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.type_prompt(0, client.name),
                    *(steps.type_prompt(5, chosen) if chosen else []), *steps.run_search(),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                ], deadline=60)
                observed = {
                    "screens": run.screens, "errors": run.page_errors,
                    "dialogs": run.dialogs, "requests": _menu_requests(run),
                }
                evidence(f"results-{input_type}-{chosen or 'empty'}", observed)
                assert not run.page_errors and not run.dialogs, observed
                rows = run.screens[-1]["list"]["rows"]
                assert len(rows) == 1, observed
                [row] = rows
                assert row["id"] == f"row-{client.case_id}", observed
                assert row["cells"][1]["text"] == f"Choices [{expected}]", observed


@pytest.mark.parametrize("default, expected", [("#,#north", "north"), ("#,#", None), ("north#,#south", None)])
def test_hidden_search_for_blank_preserves_the_workers_actual_request(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, default, expected,
):
    from proof.hq import operations

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A") as project:
        app = operations.held_app(project.unit, project.app_id)
        menu = app.modules[0]
        prompt = next(p for p in menu.search_config.properties if p.name == "village")
        prompt.hidden = True
        prompt.allow_blank_value = True
        prompt.default_value = f"'{default}'"
        app.cloudcare_enabled = True
        app.save()
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        reopened = operations.held_app(project.unit, project.app_id).modules[0]
        held = next(p for p in reopened.search_config.properties if p.name == "village")
        evidence("hidden-blank-editor", {"hidden": held.hidden, "allowBlank": held.allow_blank_value, "default": held.default_value})
        assert held.hidden and held.allow_blank_value and held.default_value == prompt.default_value
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                steps.SCREEN, *steps.type_prompt(0, "Worker entry"), *steps.run_search(), steps.SCREEN,
            ])
            requests = [entry["inputs"] for req in _menu_requests(run) if req["searched"]
                        for entry in req["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            evidence("hidden-blank-worker", {"requests": requests, "screens": run.screens})
            assert run.page_errors == [] and run.dialogs == [], (run.page_errors, run.dialogs)
            assert requests == [{"client_name": "Worker entry", **({"village": expected} if expected is not None else {})}], requests


@pytest.mark.parametrize("starting, guard", [(False, False), (True, False), (False, True)],
                         ids=["blank", "selected", "guarded-blank"])
def test_worker_changes_a_search_answer_that_filters_another_prompts_choices(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, starting, guard,
):
    from proof.hq import operations
    from proof.editors.test_service_visit_journey import _reads

    document = webapps_documents["hq-search"]
    district_state = {"eval": """() => {
        const district = document.querySelector("select.query-field");
        return {chosen: district.value, offered: [...district.options].filter(o => o.value)
            .map(o => [o.value, o.text.trim()])};
    }"""}
    with webapps_hq.authored_project(document, "A") as project:
        app = operations.held_app(project.unit, project.app_id)
        menu = app.modules[0]
        field = next(p for p in menu.search_config.properties if p.name == "district")
        rows = "instance('search-input:results')/input/field"
        answer = f"{rows}[@name='village']"
        if guard:
            answer = f"if(count({rows}) > 0, {answer}, '')"
        field.itemset.nodeset += f"[id = {answer}]"
        if starting:
            next(p for p in menu.search_config.properties if p.name == "village").default_value = "'d1'"
        original = field.itemset.nodeset
        app.cloudcare_enabled = True
        app.save()
        for _ in range(2):
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
            menu = operations.held_app(project.unit, project.app_id).modules[0]
            assert next(p for p in menu.search_config.properties if p.name == "district").itemset.nodeset == original
        evidence("cascading-search-hq-source", _reads(project.unit, project.app_id))
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            walk = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form")]
            opening = Session(release, editor_driver).run([*walk, steps.SCREEN])
            responses = [exchange.json() for exchange in opening.answered("navigate_menu")]
            evidence("cascade-opening", {"responses": responses, "screens": opening.screens})
            if not starting and not guard:
                errors = [r["exception"] for r in responses if r.get("status") == "error"]
                assert len(errors) == 1 and "not a valid question or value" in errors[0] and "village" in errors[0], responses
                assert opening.screens[-1]["alerts"] == errors
                return
            assert any(response.get("type") == "query" for response in responses), responses[-1]
            states = []
            for edit in (None, (1, "d1"), (5, "d1"), (1, "d2"), (5, "d2")):
                if edit:
                    walk.extend(steps.type_prompt(*edit))
                states.append(len(walk))
                walk.append(district_state)
            run = Session(release, editor_driver).run([*walk, *steps.run_search(), steps.SCREEN])
            actual = [run.value(i) for i in states]
            requests = [entry["inputs"] for req in _menu_requests(run) if req["searched"]
                        for entry in req["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            evidence("cascading-search", {"states": actual, "requests": requests, "screens": run.screens})
            assert run.page_errors == [], run.page_errors
            assert actual == [
                {"chosen": "", "offered": [["d1", "Upper valley"]] if starting else []},
                {"chosen": "", "offered": [["d1", "Upper valley"]]},
                {"chosen": "d1", "offered": [["d1", "Upper valley"]]},
                {"chosen": "", "offered": [["d2", "Lower valley"]]},
                {"chosen": "d2", "offered": [["d2", "Lower valley"]]},
            ]
            assert requests == [{"village": "d2", "district": "d2"}], requests


@pytest.mark.parametrize("clear", [False, True], ids=["edit", "clear"])
def test_refreshing_a_sibling_picker_reads_the_hidden_prompt_sent_by_web_apps(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, clear,
):
    from proof.hq import operations

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A") as project:
        app = operations.held_app(project.unit, project.app_id)
        menu = app.modules[0]
        fields = {p.name: p for p in menu.search_config.properties}
        supplier = fields["village"]
        supplier.hidden = True
        supplier.exclude = True
        supplier.allow_blank_value = True
        supplier.default_value = "'#,#d2'"
        picker = fields["district"]
        field = "instance('search-input:results')/input/field[@name='village']"
        picker.itemset.nodeset += f"[if(count({field}) = 1, id = {field}, false())]"
        app.cloudcare_enabled = True
        app.save()
        for _ in range(2):
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        held = operations.held_app(project.unit, project.app_id).modules[0]
        actual = {p.name: p for p in held.search_config.properties}
        assert actual["village"].hidden and actual["village"].exclude and actual["village"].allow_blank_value
        assert actual["village"].default_value == supplier.default_value
        assert actual["district"].itemset.nodeset == picker.itemset.nodeset
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            options = {"eval": """() => [...document.querySelector("select.query-field").options]
                .filter(o => o.value).map(o => [o.value, o.text.trim()])"""}
            walk = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form")]
            initial = len(walk)
            walk.extend([options, *steps.type_prompt(0, "Worker entry")])
            refreshed = len(walk)
            walk.append(options)
            if clear:
                walk.extend([*steps.clear_prompts(), *steps.type_prompt(0, "After clear"), options])
            run = Session(release, editor_driver).run([*walk, *steps.run_search(), steps.SCREEN])
            requests = _menu_requests(run)
            states = [run.value(initial), run.value(refreshed)]
            evidence("hidden-supplier-refresh", {"options": states, "requests": requests, "screens": run.screens})
            assert run.page_errors == [] and run.dialogs == [], (run.page_errors, run.dialogs)
            assert states == [[], [["d2", "Lower valley"]]], states
            submitted = [entry["inputs"] for req in requests if req["searched"]
                         for entry in req["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            if clear:
                assert submitted[-1] == {"client_name": "After clear"}, submitted
                assert run.value(len(walk) - 1) == [], run.value(len(walk) - 1)
            else:
                assert submitted == [{"client_name": "Worker entry", "village": "d2"}], submitted


def test_the_search_editor_and_web_apps_keep_opaque_excluded_request_keys(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """With exclusion set, a key names a form answer, independent of the HQ case property grammar."""
    from corehq import privileges

    from proof.editors.test_service_visit_journey import _reads
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.bases.search import DOB_ROW, NAME_ROW
    from proof.observe.search_address import address_default_database, save_search_prompts

    document = webapps_documents["hq-search"]
    keys = ("1st_zone", "region.name", "region:name", "region name", "region/name", "région", "last_visit:from",
            "visit_" + "code_" * 44 + "answer", " zone", r"zone\#id", 'worker "zone"', "ward\tcode", "ward\x7fcode")
    answers = {key: f"Answer {index}" for index, key in enumerate(keys, 1)}
    names = [f"Field {index}" for index in range(1, len(keys) + 1)]
    rows = "instance('search-input:results')/input/field"
    slash_answer = f"{rows}[@name = 'region/name']"
    test = f"regex(if(count({rows}) > 0, {slash_answer}, ''), '^Answer 5$')"
    native_error = "Use the fifth answer."

    def configure(app):
        app["cloudcare_enabled"] = True
        config = app["modules"][0]["search_config"]
        config["properties"] = [
            {"doc_type": "CaseSearchProperty", "name": key, "label": {"en": f"Field {i}"}, "exclude": True}
            for i, key in enumerate(keys, 1)
        ]
        config["properties"][-1]["validations"] = [
            {"doc_type": "Assertion", "test": test, "text": {"en": native_error}},
        ]
        config["properties"].append({
            "doc_type": "CaseSearchProperty", "name": "last_visit",
            "label": {"en": "Visit period"}, "input_": "daterange", "exclude": True,
        })

    with webapps_hq.authored_project(document, "A") as project:
        menu_id = save_search_prompts(project, configure)
        unit, app_id = project.unit, project.app_id
        held_app = operations.held_app(unit, app_id)
        config = held_app.get_module_by_unique_id(menu_id).search_config
        config.default_properties = [row for row in config.default_properties if row.defaultValue not in {NAME_ROW, DOB_ROW}]
        held_app.save()

        def save():
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
            return operations.held_app(unit, app_id).get_module_by_unique_id(menu_id)

        def saved_names(menu):
            return [(field.name, field.exclude) for field in menu.search_config.properties]

        expected_names = [(key, True) for key in (*keys, "last_visit")]
        held = save()
        forms = [(form.unique_id, form.xmlns) for form in held.forms]
        assert saved_names(held) == expected_names
        evidence("opaque-excluded-search-source", _reads(unit, app_id))
        opened = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form")]
        entered = [step for i, answer in enumerate(answers.values()) for step in steps.type_prompt(i, answer)]
        def worker(stage, expected_labels):
            with project.released(formplayer_runner, database=address_default_database(document)) as release:
                run = Session(release, editor_driver).run([
                    *opened, steps.SCREEN, *entered,
                    *steps.type_prompt(4, "Wrong fifth answer"), steps.SCREEN,
                    *steps.type_prompt(4, answers["region/name"]), steps.SCREEN,
                    {"eval": """() => {
                        const range = document.querySelector('#query-list-contents input.daterange');
                        range.value = '3/1/2025 to 3/31/2025';
                        range.dispatchEvent(new Event('change', {bubbles: true}));
                    }"""},
                    *steps.run_search(), steps.SCREEN,
                ])
                requests = [
                    query["inputs"] for entry in _menu_requests(run) if entry["searched"]
                    for query in entry["queryData"].values() if isinstance(query, dict) and query.get("execute")
                ]
                forwarded = [{key: list(search.values(key)) for key in keys} for search in release.hq.searches]
            evidence(f"opaque-excluded-search-keys-{stage}", {"fields": list(keys), "inputs": requests, "forwarded": forwarded,
                                                   "pageErrors": run.page_errors, "dialogs": run.dialogs})
            assert run.page_errors == [] and run.dialogs == []
            initial, invalid, corrected, _ = run.screens
            assert [prompt["label"] for prompt in initial["query"]["prompts"]] == expected_labels + ["Visit period"]
            assert invalid["query"]["prompts"][len(keys) - 1]["error"] == native_error
            assert not corrected["query"]["prompts"][len(keys) - 1]["error"]
            assert requests == [{**answers, "last_visit": "__range__2025-03-01__2025-03-31"}]
            assert forwarded and all(values == {key: [] for key in keys} for values in forwarded)

        worker("source", names)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            from proof.matrix.authoring import Authoring

            author = Authoring(unit, {}, document.id, operation=unit.operation)
            with author.step("search-opaque-name:api"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                manifests = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                inputs = retain.reading_input(manifests, project_data, media, registry.base("hq-search"), claims="full")
                if stage == "source":
                    evidence("opaque-excluded-search-reader-source", inputs)
                (result,) = retain.run_bundle([{
                    "id": f"search-opaque-fields-{stage}", "mode": "first-read", "input": inputs,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key != "fieldParent"}, result

            original, _ = read("source")
            module = original["moduleOrder"][0]
            fields = original["modules"][module]["caseListConfig"]["searchInputs"]
            selected, = [field for field in fields if field["name"] == "last_visit:from"]
            edit = "Reference from the worker"
            _, update = read("edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{"kind": "updateSearchInput", "moduleUuid": module, "uuid": selected["uuid"],
                               "searchInput": {**{key: value for key, value in selected.items() if key != "uuid"}, "label": edit}}],
            })
            payload = update["application"]
            with author.step("search-opaque-name:publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
            assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
            reopened = save()
            assert [(form.unique_id, form.xmlns) for form in reopened.forms] == forms
            assert saved_names(reopened) == expected_names
            labels = [edit if key == selected["name"] else name for key, name in zip(keys, names)]
            worker("published", labels)
            durable, _ = read("published")
            assert {field["name"]: field["uuid"] for field in durable["modules"][module]["caseListConfig"]["searchInputs"]} == {
                field["name"]: field["uuid"] for field in fields
            }
            saved_rows = [row.to_json() for row in reopened.search_config.properties]
            native = next(row for row in saved_rows if row["name"] == selected["name"])
            native["label"]["en"] = "Worker reference confirmed in HQ"
            ops.set_json(author, app_id, "/modules/0/search_config/properties", saved_rows)
            save()
            _, after = read("later-HQ-edit", expected=durable, reviewChanges=True)
            review = after["review"]
            assert review["kind"] == "changes", review
            updated = review["target"]["modules"][module]["caseListConfig"]["searchInputs"]
            assert next(field for field in updated if field["uuid"] == selected["uuid"])["label"] == "Worker reference confirmed in HQ"


@pytest.mark.parametrize("name", ["worker's zone", 'worker\'s "zone"'], ids=["apostrophe", "both-quotes"])
def test_formplayer_cannot_open_a_search_prompt_with_an_apostrophe(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, name,
):
    from proof.observe.search_address import address_default_database, save_search_prompts

    document = webapps_documents["hq-search"]

    def configure(app):
        app["cloudcare_enabled"] = True
        app["modules"][0]["search_config"]["properties"] = [
            {"doc_type": "CaseSearchProperty", "name": name, "label": {"en": "Zone"}, "exclude": True},
        ]

    with webapps_hq.authored_project(document, "A") as project:
        menu_id = save_search_prompts(project, configure)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        with project.released(formplayer_runner, database=address_default_database(document)) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN,
            ])
        failures = [response for reply in run.answered("navigate_menu") if (response := reply.json()).get("type") == "text"]
        [error] = failures
        assert "Parse error in XPath path" in error["exception"]
        assert f"[@name='{name}']" in error["exception"]
        assert not run.screens[-1].get("query")
        evidence("search-apostrophe-key-native-error", {"name": name, "error": error["exception"]})


@pytest.mark.parametrize(
    "name", [" zone", "zone\\#code", "zone ", "zone\u00a0", "zone=code"],
    ids=["leading-space", "escaped-number-sign", "trailing-space", "trailing-no-break-space", "equals"],
)
def test_search_locale_keys_keep_interior_but_not_trailing_space_or_equals(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, name,
):
    from proof.hq import operations
    from proof.observe.search_address import address_default_database, save_search_prompts

    document = webapps_documents["hq-search"]

    def configure(app):
        app["cloudcare_enabled"] = True
        app["modules"][0]["search_config"]["properties"] = [
            {"doc_type": "CaseSearchProperty", "name": name, "label": {"en": "Zone"}, "exclude": True},
        ]

    with webapps_hq.authored_project(document, "A") as project:
        menu_id = save_search_prompts(project, configure)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        app = operations.held_app(project.unit, project.app_id)
        [field] = app.get_module_by_unique_id(menu_id).search_config.properties
        assert field.name == name
        key = f"search_property.m0.{name}"
        # HQ's app strings and Core's locale reader keep a leading space and a number sign after a backslash.
        works = name in (" zone", "zone\\#code")
        with project.released(formplayer_runner, database=address_default_database(document)) as release:
            opened = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN]
            if works:
                opened.extend([*steps.type_prompt(0, "North"), *steps.run_search(), steps.SCREEN])
            run = Session(release, editor_driver).run(opened)
        replies = [exchange.json() for exchange in run.answered("navigate_menu")]
        evidence("search-key-locale-spelling", {"field": name, "key": key, "replies": replies, "screens": run.screens})
        if works:
            assert not run.dialogs and not run.page_errors
            [initial, _] = run.screens
            assert initial["query"]["prompts"][0]["label"] == "Zone"
            requests = [q["inputs"] for entry in _menu_requests(run) if entry["searched"]
                        for q in entry["queryData"].values() if isinstance(q, dict) and q.get("execute")]
            assert requests == [{name: "North"}]
        else:
            [error] = [reply for reply in replies if reply.get("type") == "text"]
            assert f"The Localizer could not find a definition for ID: {key}" in error["exception"]
            assert not run.screens[-1].get("query")


@pytest.mark.parametrize(
    ("name", "refusal"),
    [("zone#code", "substring not found"), ("zone\ncode", "substring not found"),
     ("zone\x01", "XML compatible"), ("zone\ufffe", "XML compatible")],
    ids=["number-sign", "line-break", "control-character", "noncharacter"],
)
def test_hq_cannot_build_a_search_field_name_its_strings_or_suite_cannot_carry(hq, webapps_documents, evidence, name, refusal):
    """HQ's build writes the field's label key on one line of each language's strings and reads them back
    (``AppStringsBase.create_default_app_strings``, ``commcare_translations.py::load``), which raises on a line holding
    no ``=``: a ``#`` with no backslash before it, or a line break, cuts the key before its ``=``. lxml refuses a control
    character or a noncharacter in the suite's ``prompt`` key. The plausible failure: HQ building the app, so the
    field would reach a worker."""
    from proof.hq import operations
    from proof.observe.search_address import save_search_prompts

    document = webapps_documents["hq-search"]

    def configure(app):
        app["cloudcare_enabled"] = True
        app["modules"][0]["search_config"]["properties"] = [
            {"doc_type": "CaseSearchProperty", "name": name, "label": {"en": "Zone"}, "exclude": True},
        ]

    with webapps_hq.authored_project(document, "A") as project:
        save_search_prompts(project, configure)
        app = operations.held_app(project.unit, project.app_id)
        [field] = app.modules[0].search_config.properties
        assert field.name == name
        with pytest.raises(ValueError) as raised:
            app.create_all_files()
    evidence("search-key-build-refusal", {"field": name, "raised": repr(raised.value)})
    assert refusal in str(raised.value)


@pytest.mark.parametrize("scenario", [
    "explicit-blank", "system-value", "row-only", "restored-count",
    "default-visible", "default-hidden", "default-empty", "default-address",
    "formatted", "translated", "reversed-roster-guard", "inline-default-name", "inline-custom-name",
    "list-first-without-flag", "list-first-casedb", "list-first-results",
    "standalone-result-record", "standalone-result-count", "positive-roster-boundary",
    "standalone-result-property-count", "standalone-result-sum", "standalone-two-results", "standalone-result-order",
    "standalone-other-result",
])
def test_search_calculation_distinguishes_input_and_record_sources(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, scenario,
):
    from corehq import privileges
    from corehq.apps.app_manager.models.case_list import MappingItem

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    data = casedata.document_case_database(document)
    sample = next(case for case in data.cases if case.case_type == "client")
    client = dataclasses.replace(sample, name="Input occurrence witness", properties=(("last_visit", "2025-01-01"),))
    other = dataclasses.replace(client, case_id="another-restored-client", name="Another client")
    if scenario == "default-visible":
        client = dataclasses.replace(client, properties=(("village", "Manually entered"), ("last_visit", "2025-01-01")))
    multiple_matches = scenario in {
        "standalone-result-property-count", "standalone-result-sum", "standalone-two-results", "standalone-result-order",
        "standalone-other-result",
    }
    if multiple_matches:
        client = dataclasses.replace(client, properties=(*client.properties, ("village", "2.5")))
    if scenario == "standalone-result-order":
        other = dataclasses.replace(other, properties=(("last_visit", "2025-03-01"), ("village", "7")))
    data = dataclasses.replace(data, cases=(client, other))
    inline_search = scenario.startswith("inline-")
    query_name = "journey" if scenario == "inline-custom-name" else "inline"
    result_id = f"results:{query_name}" if inline_search else "results"
    field = f"instance('search-input:{result_id}')/input/field[@name = 'village']"
    values = {
        "explicit-blank": f"if(count({field}) > 0, 'Present', 'Missing')",
        "system-value": f"string({field})",
        "row-only": "./case_name",
        "restored-count": "count(instance('casedb')/casedb/case[@case_type = 'client'])",
        "standalone-result-record": "instance('results')/results/case[@case_id = current()/@case_id]/case_name",
        "standalone-result-count": "count(instance('results')/results/case)",
        "positive-roster-boundary": "count(instance('results')/results/case)",
        "standalone-result-property-count": "count(instance('results')/results/case/village)",
        "standalone-result-sum": "sum(instance('results')/results/case/village)",
        "standalone-two-results": "instance('results')/results/case[@case_id = current()/@case_id]/case_name",
        # A leading attribute lookup compares each returned ID with the
        # selected case. Evaluating both operands on each candidate yields 0.
        "standalone-other-result": (
            "if(count(instance('results')/results/case[@case_id != @case_id]) = 1, 'one other', 0)"
        ),
        "standalone-result-order": (
            "concat(instance('results')/results/case[1]/case_name, ' → ', "
            "instance('results')/results/case[@status = 'open'][2]/case_name, ' → ', "
            "count(instance('results')/results/case[3]), ' / ', "
            "join(' → ', instance('results')/results/case[true()]/case_name), ' / ', "
            "min(instance('results')/results/case[true()]/village), '–', "
            "max(instance('results')/results/case[true()]/village), ' / ', "
            "join(' → ', instance('results')/results/case/case_name))"
        ),
        "default-visible": f"string({field})",
        "default-address": f"if(count({field}) > 0, string({field}), 'Missing')",
        "default-hidden": f"string({field})",
        "default-empty": f"if(count({field}) > 0, 'Present', 'Missing')",
        "formatted": f"concat('Note opened', string({field}))",
        "inline-default-name": f"string({field})",
        "inline-custom-name": f"string({field})",
        "translated": f"if(count({field}) > 0, $present, $missing)",
        "reversed-roster-guard": f"string({field})",
        "list-first-without-flag": f"string({field})",
        "list-first-casedb": f"string({field})",
        "list-first-results": f"string({field})",
    }
    formula = f"if(count(current()/../../results) > 0, concat('Found: ', {values[scenario]}), concat('Local: ', ./case_name))"
    if scenario == "translated":
        formula = f"if(count(current()/../../results) > 0, {values[scenario]}, $local)"
    if scenario == "positive-roster-boundary":
        formula = formula.replace("count(current()/../../results) > 0", "count(current()/../../results) >= 1")
    if scenario == "reversed-roster-guard":
        formula = f"if(0 >= count(current()/../../results), concat('Local: ', ./case_name), concat('Found: ', {values[scenario]}))"
    list_first = scenario.startswith("list-first-")
    default_launch = scenario.startswith("default-")
    legacy_flag = list_first and scenario != "list-first-without-flag"

    def configure(config):
        config = enable_address_search(config)
        flag = "CASE_SEARCH_DEPRECATED_NORMAL_CASE_LIST"
        flags = config.flags | {flag} if legacy_flag else config.flags - {flag}
        return dataclasses.replace(config, flags=flags)

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        registry.named_change("optional_standalone_search_detail")(author, app_id)
        app = operations.held_app(unit, app_id)
        menu = app.modules[0]
        if scenario == "standalone-result-order":
            from corehq.apps.app_manager.models import DefaultCaseSearchProperty
            menu.search_config.default_properties.append(DefaultCaseSearchProperty(
                property="commcare_sort", defaultValue="'-last_visit:date'",
            ))
        if inline_search:
            menu.search_config.inline_search = True
            # The ordinary editor default follows the inline query's storage
            # instance, whereas a literal standalone results instance does not.
            menu.case_details.short.instance_name = "casedb"
            menu.case_details.long.instance_name = "casedb"
            if scenario == "inline-custom-name":
                menu.search_config.instance_name = query_name
            for configured in menu.search_config.default_properties:
                if configured.defaultValue:
                    configured.defaultValue = configured.defaultValue.replace(
                        "instance('search-input:results')", f"instance('search-input:{result_id}')",
                    )
        [details] = [item for item in menu.case_details.long.columns if item.header.get("en") == "Submitted village"]
        details.field = formula
        if scenario == "formatted":
            details.format = "markdown"
        if scenario == "translated":
            app.langs = ["en", "fr"]
            app.build_langs = ["en", "fr"]
            details.format = "translatable-enum"
            details.enum = [
                MappingItem.wrap({"key": key, "value": {"en": text, "fr": french}})
                for key, text, french in (("present", "Present note", "Note présente"),
                                          ("missing", "Missing note", "Note absente"),
                                          ("local", "Local note", "Note locale"))
            ]
        [prompt] = [item for item in menu.search_config.properties if item.name == "village"]
        if scenario == "explicit-blank":
            prompt.allow_blank_value = True
        if default_launch:
            menu.search_config.default_search = True
            prompt.default_value = "''" if scenario == "default-empty" else "'Seeded on entry'"
        if scenario == "default-address":
            prompt.appearance = "address"
            prompt.input_ = ""
        if scenario == "formatted":
            prompt.default_value = "''"
        if scenario in ("system-value", "default-hidden", "reversed-roster-guard") or inline_search:
            prompt.hidden = True
            prompt.exclude = True
            prompt.input_ = ""
            prompt.default_value = "'Seeded on entry'"
        if list_first:
            menu.search_config.auto_launch = False
            menu.search_config.default_search = False
            menu.case_list.show = True
            details_screen = menu.case_details.long
            details_screen.instance_name = "results" if scenario == "list-first-results" else "casedb"
        app.save()
        sections = tuple((page, project.module_id(0)) for page in (pages.CASE_SEARCH, pages.CASE_LIST, pages.CASE_DETAIL))
        if list_first:
            for page, module in sections:
                saved = pages.fresh_section_save(editor_driver, unit, page, app_id, module)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
            app = operations.held_app(unit, app_id)
            menu = app.modules[0]
            matching = [item for item in menu.case_details.long.columns if item.header.get("en") == "Submitted village"]
            witness = {
                "autoLaunch": menu.search_config.auto_launch,
                "defaultSearch": menu.search_config.default_search,
                "instance": menu.case_details.long.get_instance_name(menu),
                "formula": [column.field for column in matching],
                "errors": [error["type"] for error in app.validate_app()],
            }
            evidence(f"{scenario}-editor-route", witness)
            assert witness["defaultSearch"] is False and witness["formula"] == [formula], witness
            if not legacy_flag:
                assert witness["autoLaunch"] is True, witness
                assert not witness["errors"], witness
                return
            assert witness["autoLaunch"] is False, witness
            if scenario == "list-first-casedb":
                assert witness["instance"] == "casedb", witness
                assert "case search instance used in casedb case details" in witness["errors"], witness
                with pytest.raises(webapps_hq.ReleaseRefused, match="case search instance used in casedb case details"):
                    with project.released(formplayer_runner, database=data, label=scenario):
                        raise AssertionError("HQ built a casedb detail with a Search instance")
                return
            assert witness["instance"] == "results" and not witness["errors"], witness
            # The deprecated editor flag is outside the roadmap's Web Apps
            # boundary. Keep this distinct from an HQ build refusal.
            with project.released(formplayer_runner, database=data, label=scenario) as release:
                assert release.doc["modules"][0]["search_config"]["auto_launch"] is False
                assert release.doc["modules"][0]["case_details"]["long"]["instance_name"] == "results"
            return
        expected = {
            "explicit-blank": [(False, "Missing"), (True, "Present")],
            "system-value": [(False, "Seeded on entry")],
            "reversed-roster-guard": [(False, "Seeded on entry")],
            "row-only": [(False, client.name)],
            "restored-count": [(False, "2")],
            "standalone-result-record": [(False, client.name)],
            "standalone-result-count": [(False, "1")],
            "positive-roster-boundary": [(False, "1")],
            "standalone-result-property-count": [(False, "1")],
            "standalone-result-sum": [(False, "2.5")],
            "standalone-two-results": [(False, client.name)],
            "standalone-other-result": [(False, "one other")],
            "standalone-result-order": [(False, f"{other.name} → {client.name} → 0 / {other.name} → {client.name} / 2.5–7 / {client.name}")],
            "default-visible": [(False, "Seeded on entry"), (True, "Manually entered")],
            "default-address": [(False, "Seeded on entry"), (True, "Missing")],
            "default-hidden": [(False, "Seeded on entry")],
            "default-empty": [(False, "Present")],
            "formatted": [(False, "Note opened")],
            "inline-default-name": [(False, "Seeded on entry")],
            "inline-custom-name": [(False, "Seeded on entry")],
            "translated": [(False, "Missing note")],
        }[scenario]
        def run_worker(release, stage, header):
            if inline_search:
                registration = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"),
                    *steps.choose("Registration Form"), steps.SCREEN,
                ])
                ordinary_entry = {
                    "screen": registration.screens[-1],
                    "requests": _menu_requests(registration),
                    "errors": registration.page_errors,
                    "dialogs": registration.dialogs,
                }
                evidence(f"result-calculation-{scenario}-{stage}-registration", ordinary_entry)
                assert ordinary_entry["screen"].get("form") and not ordinary_entry["screen"].get("query"), ordinary_entry
                assert not any(row["searched"] for row in ordinary_entry["requests"]), ordinary_entry
                assert not ordinary_entry["errors"] and not ordinary_entry["dialogs"], ordinary_entry
            [persisted] = [item for item in release.doc["modules"][0]["case_details"]["long"]["columns"]
                           if item["header"].get("en") == header]
            assert persisted["field"]
            languages = ("en", "fr") if scenario == "translated" else (None,)
            for language, (checked, value) in (
                (language, expectation) for language in languages for expectation in expected
            ):
                if not default_launch:
                    before_detail = [
                        *([] if multiple_matches else steps.type_prompt(0, client.name)),
                        *(steps.click("input.search-for-blank") if checked else []),
                        *steps.run_search(),
                    ]
                elif checked:
                    before_detail = [
                        steps.SCREEN, *steps.type_prompt(0, client.name),
                        *(steps.type_prompt(1, value) if scenario != "default-address" else []),
                        *steps.run_search(),
                    ]
                else:
                    before_detail = [steps.SCREEN]
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"),
                    *(steps.choose_language(language, steps.arrive(any_screen=True)) if language == "fr" else []),
                    *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *before_detail, steps.SCREEN,
                    *steps.click(f"#menu-region [id='row-{client.case_id}']", within=steps.WITHIN_MS,
                                 or_skip_to="search-journey-finish"),
                    {"until": "webapps/detail", "arg": {"selections": ["0", None]}, "within": steps.WITHIN_MS,
                     "orSkipTo": "search-journey-finish"}, steps.SCREEN,
                    {"label": "search-journey-finish"},
                ])
                locales = [(exchange.request_json() or {}).get("locale") for exchange in run.answered("navigate_menu")]
                observed = {"screens": run.screens, "requests": _menu_requests(run), "errors": run.page_errors,
                            "dialogs": run.dialogs, "locales": locales,
                            "answers": [exchange.json() for exchange in run.answered("navigate_menu")]}
                evidence(f"result-calculation-{scenario}-{stage}-{checked}-{language or 'default'}", observed)
                assert not run.page_errors and not run.dialogs, observed
                if language is not None:
                    assert locales[-1] == language, observed
                shown = "Note absente" if language == "fr" else value if language == "en" else f"Found: {value}"
                if multiple_matches:
                    roster = {row["id"] for screen in run.screens if screen.get("list") for row in screen["list"]["rows"]}
                    assert {f"row-{client.case_id}", f"row-{other.case_id}"} <= roster, observed
                details = [screen["detail"]["rows"] for screen in run.screens if screen.get("detail")]
                assert details and {"header": header, "value": shown} in details[0], observed

        identities = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]
        with project.released(formplayer_runner, database=data, driver=editor_driver, saves=sections,
                              label=f"result-calculation-{scenario}") as release:
            [source_column] = [item for item in release.doc["modules"][0]["case_details"]["long"]["columns"]
                               if item["header"].get("en") == "Submitted village"]
            assert source_column["field"] == formula
            run_worker(release, "source", "Submitted village")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("related-result-source-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)
        def source_input():
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                responses = retain.app_reads(author, app_id, credential)
                data_reads, media = retain.project_data_reads(author, app_id, credential)
            captured = retain.reading_input(responses, data_reads, media, registry.base(document.id), claims="full")
            captured["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
            return captured

        source = source_input()
        evidence(f"result-calculation-{scenario}-reader-source", source)
        request = {"id": f"result-calculation-{scenario}", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading.get("findings")
        doc = reading["held"][0]["found"]
        menu_uuid = doc["moduleOrder"][0]
        [column] = [item for item in doc["modules"][menu_uuid]["caseListConfig"]["columns"]
                    if item["header"] == "Submitted village"]
        [published] = retain.run_bundle([{**request, "id": f"result-calculation-{scenario}-edit", "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateColumn", "moduleUuid": menu_uuid, "uuid": column["uuid"],
                "column": {
                    **{key: column[key] for key in ("kind", "expression", "searchResultCalculation", "showAs", "texts") if key in column},
                    "header": "Search calculation checked",
                },
            }],
        }}])
        application = published["application"]
        with author.step("publish-result-constructor"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        reloaded = operations.held_app(unit, app_id)
        assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in reloaded.modules] == identities
        with project.released(formplayer_runner, database=data, driver=editor_driver, saves=sections,
                              label=f"result-calculation-{scenario}-reopened") as release:
            run_worker(release, "reopened", "Search calculation checked")
        if scenario in {"standalone-result-count", "standalone-result-record", "standalone-other-result"}:
            [published_read] = retain.run_bundle([{
                **request, "id": f"result-calculation-{scenario}-published", "input": source_input(),
            }])
            assert published_read["kind"] == "read", published_read.get("findings")
            finished = published_read["held"][0]["found"]
            published_doc = {key: value for key, value in finished.items() if key != "fieldParent"}
            current = operations.held_app(unit, app_id)
            [native] = [item for item in current.modules[0].case_details.long.columns
                        if item.header.get("en") == "Search calculation checked"]
            native.header["en"] = "Search roster confirmed in HQ"
            current.save()
            with project.released(formplayer_runner, database=data, driver=editor_driver, saves=sections,
                                  label=f"result-calculation-{scenario}-later") as release:
                run_worker(release, "later-hq-edit", "Search roster confirmed in HQ")
            [updated] = retain.run_bundle([{
                **request, "id": f"result-calculation-{scenario}-later", "input": source_input(),
                "expected": published_doc, "reviewChanges": True,
            }])
            assert updated["kind"] == "read", updated.get("findings")
            review = updated["review"]
            evidence(f"result-calculation-{scenario}-later-review", review)
            assert review["kind"] == "changes", review
            [revised] = [item for item in review["target"]["modules"][menu_uuid]["caseListConfig"]["columns"]
                         if item["uuid"] == column["uuid"]]
            assert revised["header"] == "Search roster confirmed in HQ"
            assert revised["searchResultCalculation"] == column["searchResultCalculation"]


@pytest.mark.parametrize("exclude_owner", [False, True], ids=["plain-position", "joint-owner-bracket"])
def test_inline_case_list_position_reads_the_delivered_search_roster(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, exclude_owner,
):
    from lxml import etree

    from proof.hq import operations
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.webapps.test_tiles import _edit_case_list_filter

    document = webapps_documents["hq-search"]
    seed = casedata.document_case_database(document)
    template = next(case for case in seed.cases if case.case_type == "client")
    records = tuple(dataclasses.replace(
        template, case_id=f"inline-position-{index}", name=name,
        properties=tuple({**dict(template.properties), "village": "north", "standing": "open"}.items()),
    ) for index, name in enumerate(("Zulu", "Juniper", "Ada")))
    data = dataclasses.replace(seed, cases=records)
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        registry.named_change("visits_list_shows_a_search_field")(author, app_id)
        app = operations.held_app(unit, app_id)
        app.cloudcare_enabled = True
        app.save()
        clause = "2"
        if exclude_owner:
            clause += " and ('not-a-worker' = '' or not(selected('not-a-worker', @owner_id)))"
        _edit_case_list_filter(project, editor_driver, clause, module_index=2)
        with project.released(formplayer_runner, database=data) as release:
            assert release.doc["modules"][2]["case_details"]["short"]["filter"] == clause
            release.hq.capture_search_fixtures = True
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Visits"), steps.SCREEN,
                *steps.type_prompt(0, "north"), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
            ])
            assert not run.page_errors and not run.dialogs, run.screens
            [request] = release.hq.searches
            assert request.fixture, request.params
            delivered = etree.fromstring(request.fixture).xpath(".//*[local-name()='case']/@case_id")
            assert set(delivered) == {record.case_id for record in records}, delivered
            rows = [row["id"] for row in run.screens[-1]["list"]["rows"]]
            if exclude_owner:
                assert set(rows) == {f"row-{case_id}" for case_id in delivered}, (delivered, rows)
            else:
                assert rows == [f"row-{delivered[1]}"], (delivered, rows)
            evidence("inline-search-case-position", {"clause": clause, "delivered": delivered, "rows": rows})


@pytest.mark.parametrize("long_tabs", [False, True], ids=["prompt-value", "result-with-long-tabs"])
def test_inline_list_directly_reads_the_prompt_answer_after_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, long_tabs,
):
    """Keep either short-list source alongside its native empty-answer behavior."""
    from proof.formplayer.test_restored_case_name_search import _republish_search
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.variants.expressions_and_data import INLINE_VILLAGE_ANSWER

    document = webapps_documents["hq-search"]
    seed = casedata.document_case_database(document)
    template = next(case for case in seed.cases if case.case_type == "client")
    client = dataclasses.replace(
        template, case_id="inline-short-answer", name="Juniper",
        properties=tuple({**dict(template.properties), "village": "north", "standing": "open"}.items()),
    )
    data = dataclasses.replace(seed, cases=(client,))
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        registry.named_change("visits_list_shows_a_search_field")(author, app_id)
        if long_tabs:
            registry.named_change("visits_list_reads_the_inline_results")(author, app_id)
            ops.set_json(author, app_id, "/modules/2/case_details/long/tabs", [{
                "doc_type": "DetailTab", "starting_index": 0, "isTab": True,
                "has_nodeset": False, "header": {"en": "Visit details"},
            }])
        app = operations.held_app(unit, app_id)
        app.cloudcare_enabled = True
        app.save()
        menu = app.modules[2]
        sections = [(page, menu.unique_id) for page in (pages.CASE_SEARCH, pages.CASE_LIST)]
        if long_tabs:
            sections.append((pages.CASE_DETAIL, menu.unique_id))

        def worker(release, stage, title):
            for answer in ("north", ""):
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose(title), steps.SCREEN,
                    *(steps.type_prompt(0, answer) if answer else []),
                    *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
                ])
                observed = {"screens": run.screens, "errors": run.page_errors,
                            "dialogs": run.dialogs, "requests": _menu_requests(run),
                            "responses": [exchange.json() for exchange in run.answered("navigate_menu")]}
                evidence(f"inline-short-answer-{stage}-{answer or 'absent'}", observed)
                assert not run.page_errors and not run.dialogs, observed
                [search] = [request for request in observed["requests"] if request["searched"]]
                if stage == "source" and not answer and not long_tabs:
                    assert search["screen"] == "text", observed
                    assert not any(row["id"] == f"row-{client.case_id}"
                                   for row in run.screens[-1]["list"]["rows"]), observed
                    continue
                assert search["screen"] == "entities", observed
                [row] = run.screens[-1]["list"]["rows"]
                assert row["id"] == f"row-{client.case_id}", observed
                assert row["cells"][1]["text"] == ("north" if long_tabs else answer), observed

        with project.released(formplayer_runner, database=data, driver=editor_driver,
                              saves=sections, label="plain-inline-answer-source") as release:
            details = release.doc["modules"][2]["case_details"]
            [column] = [row for row in details["short"]["columns"]
                        if row["header"].get("en") == ("Found in" if long_tabs else "Village searched")]
            if long_tabs:
                assert column["field"] == (
                    "instance('results:inline')/results/case[not(commcare_is_related_case = true())]"
                    "[@case_id = current()/@case_id]/village"
                )
                assert details["long"]["tabs"][0]["header"]["en"] == "Visit details"
            else:
                assert column["field"] == INLINE_VILLAGE_ANSWER
            worker(release, "source", "Visits")
        title = "Visits by village"
        _republish_search(unit, editor_driver, app_id, menu, 2, title, evidence=evidence, review_prompt="village")
        with project.released(formplayer_runner, database=data, driver=editor_driver,
                              saves=sections, label="plain-inline-answer-republished") as release:
            worker(release, "reopened", title)
            if long_tabs:
                assert release.doc["modules"][2]["case_details"]["long"]["tabs"][0]["header"]["en"] == "Visit details"


@pytest.mark.parametrize(("key", "dates"), [
    ("_x", False), ("date-opened", False), ("external-id", False), ("date-opened", True),
], ids=["underscore", "hyphenated-date", "hyphenated-external-id", "range-with-default"])
def test_hq_search_reads_exact_stored_property_names_outside_nova_simple_fields(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, key, dates,
):
    from xml.etree import ElementTree

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.formplayer.test_restored_case_name_search import _republish_search
    from proof.hq import operations
    from proof.observe.search_address import address_default_database, save_search_prompts

    document = webapps_documents["hq-search"]
    database = address_default_database(document)
    [seed] = database.cases
    target = dataclasses.replace(seed, case_id="exact-search-key")
    control = dataclasses.replace(seed, case_id="different-search-key")
    database = dataclasses.replace(database, cases=(target, control))
    case_values = ((target, "2025-03-31"), (control, "2025-04-01")) if dates else (
        (target, "Match me"), (control, "Different"),
    )
    sent = "__range__2025-03-01__2025-03-31" if dates else "Match me"

    def add_literal_case_property(_held):
        cases = []
        for record, value in case_values:
            block = CaseBlock(
                case_id=record.case_id, user_id=database.user_id,
                update={"literal_search_property": value},
            ).as_xml()
            [leaf] = block.findall("{*}update/{*}literal_search_property")
            namespace, _, _ = leaf.tag.rpartition("}")
            leaf.tag = f"{namespace}}}{key}" if namespace else key
            cases.append(ElementTree.tostring(block, encoding="unicode"))
        submit_case_blocks(cases, project.unit.domain, user_id=database.user_id)
        for record, value in case_values:
            stored = CommCareCase.objects.get_case(record.case_id, project.unit.domain)
            assert stored.get_case_property(key) == value


    def configure(app):
        app["cloudcare_enabled"] = True
        app["modules"][0]["search_config"]["properties"] = [
            {
                "doc_type": "CaseSearchProperty", "name": key, "label": {"en": "Reference"},
                **({"input_": "daterange", "default_value": "'2025-03-01 to 2025-03-31'"} if dates else {}),
            },
        ]

    from proof.observe.search_address import enable_address_search

    with webapps_hq.authored_project(document, "A", configure=enable_address_search if dates else None) as project:
        menu_id = save_search_prompts(project, configure)
        app = operations.held_app(project.unit, project.app_id)
        menu = app.get_module_by_unique_id(menu_id)
        menu.search_config.default_properties = []
        app.save()
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts

        def run_worker(release, stage, menu_name):
            release.hq.capture_search_fixtures = True
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose(menu_name),
                *steps.choose("Followup Form"), steps.SCREEN,
                *([] if dates else steps.type_prompt(0, "Match me")), *steps.run_search(), steps.SCREEN,
            ])
            [request] = release.hq.searches
            assert not run.page_errors and not run.dialogs, run.screens
            assert request.values(key) == (sent,), request.params
            fixture = etree.fromstring(request.fixture)
            evidence("worker-search-exact-stored-property", {
                "key": key, "stage": stage, "request": request.params, "fixture": request.fixture.decode(),
                "screens": run.screens,
            })
            assert fixture.xpath("case/@case_id") == [target.case_id]

        with project.released(formplayer_runner, database=database, change=add_literal_case_property) as release:
            run_worker(release, "source", "Clients")
        _republish_search(project.unit, editor_driver, project.app_id, menu, 0, "Clients by stored reference",
                          evidence=evidence, review_prompt=key)
        with project.released(formplayer_runner, database=database, change=add_literal_case_property) as release:
            run_worker(release, "reopened", "Clients by stored reference")


def test_hq_case_list_editor_removes_later_validation_seen_by_web_apps(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """The later validation matters before HQ itself drops it on an editor save."""
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring

    doc = webapps_documents["hq-search"]
    path = "instance('search-input:results')/input/field[@name = 'client_name']"
    first = {
        "test": f"string-length({path}) >= 3",
        "text": {"en": "Use three letters."},
        "doc_type": "Assertion",
    }
    last = {
        "test": f"regex({path}, '^[a-z]+$')",
        "text": {},
        "doc_type": "Assertion",
    }
    database = casedata.database_of_restore(
        (Path(__file__).with_name("fixtures") / "restore-search-filter.xml").read_bytes(),
    )
    observations = {}
    with webapps_hq.authored_project(doc, "A") as project:
        author = Authoring(project.unit, {}, doc.id, operation=project.unit.operation)
        ops.set_json(
            author, project.app_id, "/modules/0/search_config/properties/0/validations",
            [first, last],
        )
        app = operations.held_app(project.unit, project.app_id)
        app.cloudcare_enabled = True
        app.save()
        for mode in ("before-editor-save", "after-editor-save"):
            if mode == "after-editor-save":
                saved = pages.fresh_section_save(
                    editor_driver, project.unit, pages.CASE_LIST, project.app_id, project.module_id(0),
                )
                assert saved.save and saved.save.status == 200 and not saved.refused
            with project.released(formplayer_runner, database=database, label=mode) as release:
                trace = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.arrive(any_screen=True), *steps.type_prompt(0, "a"), steps.SCREEN,
                    *steps.type_prompt(0, "AMINA"), steps.SCREEN,
                    *steps.type_prompt(0, "A"), steps.SCREEN,
                ])
                assertions = release.doc["modules"][0]["search_config"]["properties"][0]["validations"]
                assert not trace.page_errors and not trace.dialogs
                observations[mode] = {
                    "tests": [rule["test"] for rule in assertions],
                    "fieldErrors": [screen["query"]["prompts"][0]["error"] for screen in trace.screens],
                }
    evidence("native-search-later-validation-editor-save", observations)
    assert observations["before-editor-save"] == {
        "tests": [first["test"], last["test"]],
        "fieldErrors": [None, "Sorry, this response is invalid!", "Sorry, this response is invalid!"],
    }
    assert observations["after-editor-save"] == {
        "tests": [first["test"]],
        "fieldErrors": ["Use three letters.", None, "Use three letters."],
    }


# A Search answer read (``search-input:results``) on a menu whose search is not inline, in a slot no detail of the
# search holds: HQ writes the case list filter only into the menu's own case list
# (``entries.py::EntriesHelper.get_filter_xpath``), the search button's condition only into the case list's search
# action (``details.py::DetailContributor._get_relevant_expression``), and a menu's display condition and badge into
# the menu (``suite_xml/sections/menus.py``); the search results details are copies of the case list's two details
# (``models/modules.py::Module.search_detail``) whose list is the results (``remote_requests.py::_build_datum_nodeset``).
SEARCH_READ = "instance('search-input:results')/input/field[@name = 'village']"
# Core names the instance in its message without the quotes around its id.
NOT_LOADED = "Instance referenced by instance(search-input:results)/input/field[@name = 'village'] has not been loaded"
SLOTS_READING_SEARCH = {
    "filter": lambda menu: menu["case_details"]["short"].update(filter=f"village = {SEARCH_READ}"),
    "menu-condition": lambda menu: menu.update(module_filter=f"count({SEARCH_READ}) = 0"),
    "search-button-condition": lambda menu: menu["search_config"].update(
        search_button_display_condition=f"count({SEARCH_READ}) = 0",
    ),
    "badge": lambda menu: menu.update(custom_icons=[
        {"doc_type": "CustomIcon", "form": "badge", "text": {}, "xpath": f"count({SEARCH_READ})"},
    ]),
    "context-line": lambda menu: menu["case_details"]["short"].update(
        persist_case_context=True, persistent_case_context_xml=f"concat(name, count({SEARCH_READ}))",
    ),
}


def _search_read_outside_the_results(document, slot, search_first):
    seed = casedata.document_case_database(document)
    sample = next(case for case in seed.cases if case.case_type == "client")
    clients = tuple(
        dataclasses.replace(sample, case_id=f"{village}-client", name=f"{village.title()} client", properties=(
            ("village", village), ("last_visit", "2025-01-01"),
        ))
        for village in ("north", "south")
    )
    database = dataclasses.replace(seed, cases=clients)

    def apply(app):
        app["cloudcare_enabled"] = True
        menu = app["modules"][0]
        assert not menu["search_config"]["inline_search"]
        menu["case_details"]["short"]["filter"] = ""
        menu["search_config"]["auto_launch"] = search_first
        SLOTS_READING_SEARCH[slot](menu)

    return database, apply


SEARCH_READ_WALKS = [
    pytest.param("filter", True, id="filter-search-first"),
    *(pytest.param(slot, False, id=f"{slot}-list-first") for slot in SLOTS_READING_SEARCH),
]


@pytest.mark.parametrize(("slot", "search_first"), SEARCH_READ_WALKS)
def test_formplayer_reads_search_answers_outside_the_results_detail(
    hq, formplayer_runner, webapps_documents, evidence, slot, search_first,
):
    from proof.formplayer import apps
    from proof.formplayer.test_search import _query_data
    from proof.formplayer.walk import screen_kind
    from proof.formplayer.webapps import FormplayerRefused
    from proof.observe.search_address import enable_address_search

    document = webapps_documents["hq-search"]
    database, apply = _search_read_outside_the_results(document, slot, search_first)
    observed = {}

    def step(name, request):
        try:
            observed[name] = request()
        except FormplayerRefused as refused:
            observed[name] = {"refused": refused.exchange.response.status,
                              "exception": refused.exchange.response.body.decode("utf-8", "replace")[:3000]}
        return observed[name]

    def opened(screen, label):
        if screen_kind(screen) != "commands":
            return None
        chosen = [str(i) for i, item in enumerate(screen["commands"]) if item["displayText"] == label]
        return [*map(str, screen.get("selections", ())), *chosen] if chosen else None

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        with project.released(formplayer_runner, change=apply, database=database, label="search-read") as release:
            with release.run("search-read"):
                web = apps.web(formplayer_runner, release)
                home = step("home", web.navigate)
                menu = opened(home, "Clients")
                menu = step("menu", lambda: web.navigate(menu)) if menu is not None else None
                follow = opened(menu, "Followup Form")
                follow = step("followup", lambda: web.navigate(follow)) if follow is not None else None
                query = None
                if screen_kind(follow) == "query":
                    query = _query_data(follow["queryKey"], {"village": "north"})
                    follow = step("results", lambda: web.navigate(follow["selections"], query_data=query))
                if screen_kind(follow) == "entities":
                    step("chosen", lambda: web.navigate(
                        [*map(str, follow["selections"]), "north-client"], query_data=query,
                    ))
    shown = {
        name: {"kind": screen_kind(screen), "rows": [row.get("id") for row in screen.get("entities") or []],
               "exception": screen.get("exception") or "", "title": screen.get("title"),
               "commands": [item.get("displayText") for item in screen.get("commands") or []]}
        for name, screen in observed.items()
    }
    evidence("search-read", {"slot": slot, "searchFirst": search_first, "shown": shown})
    if slot == "filter":
        # The menu's own case list fails where the answers were never loaded, and after a search the case chosen
        # from the results is held to that list's filter and fails there.
        stop = shown["chosen"] if search_first else shown["followup"]
        if search_first:
            assert shown["results"]["rows"] == ["north-client"], shown
        assert stop["kind"] == "notification" and NOT_LOADED in stop["exception"], shown
    elif slot == "search-button-condition":
        # The case list's search action asks its condition before the list shows.
        assert shown["followup"]["kind"] == "notification", shown
        assert "does not exist in the form" in shown["followup"]["exception"], shown
    elif slot == "context-line":
        # The list shows; the line is read when the case is chosen, and the form does not open.
        assert shown["followup"]["rows"] == ["north-client", "south-client"], shown
        assert shown["chosen"]["kind"] == "notification" and NOT_LOADED in shown["chosen"]["exception"], shown
    else:
        # A menu's display condition and badge are read as Web Apps lists the app's menus, and it lists none.
        assert shown["home"]["kind"] == "notification" and NOT_LOADED in shown["home"]["exception"], shown
        assert "menu" not in shown, shown
