"""Pinned HQ receipt for when a literal default order changes the capped result set."""

from lxml import etree
import pytest

from proof.editors import pages
from proof.editors.conftest import corpus_document, publish_hq_app, save_section, write_evidence
from proof.formplayer import apps
from proof.formplayer.walk import screen_kind
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration


def test_the_case_list_save_keeps_literal_sort_terms_the_receiver_interprets(hq, editor_driver):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.app_manager.models import CaseSearch, DefaultCaseSearchProperty
    from corehq.apps.app_manager.tests.util import patch_get_xform_resource_overrides
    from corehq.apps.case_search.utils import CaseSearchQueryBuilder, _get_helper
    from corehq.apps.es.exceptions import ESError
    from corehq.apps.hqcase.utils import submit_case_blocks

    with hq_check(Configuration(case_search_enabled=True, privileges={"CLOUDCARE"})) as (state, _):
        app_id = publish_hq_app(state)
        original_module = operations.held_app(state, app_id).modules[0]
        case_type = original_module.case_type
        assert case_type
        records = [
            ("a", "2", "2025-01-01"),
            ("b", "2", "2024-01-01"),
            ("c", "10", "2026-01-01"),
        ]
        with hq_redis.shared(None), state.committing(), state.operation("sort-probe:cases", b"cases"):
            blocks = [CaseBlock(case_id=case_id, create=True, case_name=case_id, case_type=case_type,
                                owner_id="worker", update={"priority": priority, "visit": visit}).as_text()
                      for case_id, priority, visit in records]
            submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        def saved_query(terms, match_positions=()):
            app = operations.held_app(state, app_id)
            module = app.get_module(0)
            request_rows = [("commcare_sort", term) for term in terms]
            for pos in match_positions:
                request_rows.insert(pos, ("_xpath_query", "match-all()"))
            module.search_config = CaseSearch(default_properties=[
                DefaultCaseSearchProperty(property=key, defaultValue=f"'{value}'") for key, value in request_rows
            ])
            app.save()
            run = save_section(editor_driver, state, pages.CASE_SEARCH, app_id, module.unique_id)
            assert run.save and run.save.status == 200 and not run.refused, (run.save, run.unsent)
            held = operations.held_app(state, app_id)
            saved = [(row.property, row.defaultValue) for row in held.get_module(0).search_config.default_properties]
            assert saved == [(key, f"'{value}'") for key, value in request_rows], saved
            with patch_get_xform_resource_overrides():
                suite = etree.fromstring(held.create_suite())
            query, = suite.xpath("//query[data[@key='commcare_sort']]")
            values = [(datum.get("key"), datum.get("ref")) for datum in query.xpath("data[@key='commcare_sort' or @key='_xpath_query']")]
            assert values == saved, values
            config = operations.search_request_config(
                state, app_id, [("case_type", case_type), *((key, value[1:-1]) for key, value in values)]
            )
            helper = _get_helper(None, state.domain, config.case_types, None)
            built = CaseSearchQueryBuilder(helper, config.case_types).build_query(config.criteria, config.commcare_sort)
            return saved, built.size(2)

        saved, canonical = saved_query(["-visit:date", "+priority:exact"])
        canonical_ids = [hit["_id"] for hit in canonical.run().raw_hits]
        suffix_saved, suffix = saved_query(["-visit:date:discarded", "+priority:exact:obsolete"])
        suffix_ids = [hit["_id"] for hit in suffix.run().raw_hits]
        assert suffix_ids == canonical_ids == ["c", "a"]
        assert suffix.es_query["sort"] == canonical.es_query["sort"]
        neutral_saved, neutral = saved_query(["-visit:date", "+priority:exact"], match_positions=(0, 2, 4))
        assert [hit["_id"] for hit in neutral.run().raw_hits] == canonical_ids

        reset_saved, reset = saved_query(["-visit:date", "+priority::ignored", "-visit:date"])
        reset_ids = [hit["_id"] for hit in reset.run().raw_hits]
        assert reset_ids == ["a", "b"]
        reset_columns = [next(iter(term)) for term in reset.es_query["sort"]]
        assert [column.rsplit(".", 1)[-1] for column in reset_columns] == ["numeric", "date", "exact", "date"]

        # The receiver splits every comma group and reads only the first
        # comparison after the signs. Each empty comparison replaces all
        # preceding sort terms, including a previous reset.
        for terms in (
            ["priority:", "-visit:date"],
            ["+status:exact,+priority:", "-visit:date"],
            ["+location_id:missing", "+priority:", "-visit:date"],
            ["+status", "+priority:", "-visit:date"],
            ["---visit:date,+-priority::arbitrary:extra,-visit:date:again:ignored"],
            ["-visit::one", "++priority:", "-visit:date"],
            ["++priority:unknown", "priority::", "-visit:date"],
        ):
            actual_saved, query = saved_query(terms)
            assert query.es_query["sort"] == reset.es_query["sort"], actual_saved
            assert [hit["_id"] for hit in query.run().raw_hits] == reset_ids, actual_saved

        for key in ("@case_id", "name", "case_name"):
            meta_saved, meta_query = saved_query([f"+priority:unknown,---{key}:"])
            assert [hit["_id"] for hit in meta_query.run().raw_hits] == ["c", "b"], meta_saved

        # The receiver filters nested values by the literal key, even for a
        # name absent from the index. A missing sort value ties all three
        # cases and leaves the following date term to choose the capped set.
        missing_key_results = {}
        for key in ("location_id", "owner_id", "status", "unused.child", "part/name", "x" * 130, ""):
            actual_saved, query = saved_query([f"+{key}:exact,-visit:date"])
            ids = [hit["_id"] for hit in query.run().raw_hits]
            assert ids == ["c", "a"], (actual_saved, ids)
            missing_key_results[key] = ids

        failed_comparisons = {}
        for key, comparison, expected_error in [
            ("case_name", "missing", r"(?i)No mapping found.+value\.missing"),
            ("location_id", "phonetic", r"(?i)(fielddata|text fields).+phonetic"),
        ]:
            term = f"-{key}:{comparison}"
            actual_saved, query = saved_query([f"priority:exact,{term}:unused"])
            with pytest.raises(ESError, match=expected_error) as error:
                query.run()
            failed_comparisons[term] = str(error.value)
            _, recovered = saved_query([term, "priority:", "-visit:date"])
            assert [hit["_id"] for hit in recovered.run().raw_hits] == reset_ids

        single_saved, single = saved_query(["++priority:exact"])
        single_ids = [hit["_id"] for hit in single.run().raw_hits]
        assert len(single_ids) == 2 and single_ids[0] == "c" and single_ids[1] in {"a", "b"}

        invalid_saved, invalid = saved_query(["++priority:unknown"])
        with pytest.raises(ESError, match=r"(?i)No mapping found.+value\.unknown") as refused:
            invalid.run()

        masked_saved, masked = saved_query(["++priority:unknown", "+priority::ignored", "-visit:date"])
        masked_ids = [hit["_id"] for hit in masked.run().raw_hits]
        assert masked.es_query["sort"] == reset.es_query["sort"]
        assert masked_ids == reset_ids

    write_evidence("search-default-control-probe", {
        "canonical": {"saved": saved, "caseIds": canonical_ids},
        "matchAllBesideOrder": {"saved": neutral_saved, "caseIds": canonical_ids},
        "ignoredSuffix": {"saved": suffix_saved, "caseIds": suffix_ids},
        "reset": {"saved": reset_saved, "caseIds": reset_ids, "sortColumns": reset_columns},
        "validSingle": {"saved": single_saved, "caseIds": single_ids},
        "missingKeys": missing_key_results,
        "failedComparisons": failed_comparisons,
        "invalid": {"saved": invalid_saved, "response": str(refused.value)},
        "maskedByReset": {"saved": masked_saved, "caseIds": masked_ids},
    })



def test_a_worker_sort_prompt_can_reset_the_competing_default(hq, core_runner, formplayer_runner):
    """Exercise an imported app before its first editor save. The editor refuses this name collision."""
    document = corpus_document("targeted-searched-shared-visit")
    key = "commcare_sort"
    answer = "+priority::ignored"

    def competing_prompt(stored):
        search = stored["modules"][0]["search_config"]
        prompt, = search["properties"]
        prompt.update(name=key, label={"en": "Order override", "fra": "Ordre"})
        search["default_properties"] = [{"property": key, "defaultValue": "'++priority:unknown'"}]

    with apps.published(document, core_runner) as published:
        with apps.served(published, formplayer_runner, change=competing_prompt) as served:
            with served.run("competing-sort-prompt"):
                web = apps.web(formplayer_runner, served)
                path = ["0"]
                prompt = web.navigate(path)
                assert screen_kind(prompt) == "query", prompt
                assert [(control["id"], control["text"]) for control in prompt["displays"]] == [(key, "Order override")]
                assert not served.hq.searches
                result = web.navigate(path, query_data={prompt["queryKey"]: {
                    "inputs": {key: answer},
                    "execute": True,
                }})
                request, = served.hq.searches
                assert request.values(key) == ("++priority:unknown", answer), request.params
                assert screen_kind(result) == "entities", result
                returned = [row["id"] for row in result["entities"]]
                assert returned and all(row.startswith("household-") for row in returned), returned
    write_evidence("search-order-competing-worker-prompt", {
        "prompt": key,
        "sent": request.params,
        "caseIds": returned,
    })

def household_fixture_results(document, request, display):
    """Check both parts of the HQ response: ordered matches and the cases returned with them."""
    from proof.observe import casedata

    # This search returns every seeded household and its district and member records.
    # The worker's separate profile belongs to the restore, outside these families.
    cases = casedata.document_case_database(document).cases
    expected = {row.case_id: row.case_type for row in cases if row.case_type != casedata.USERCASE_TYPE}
    assert {row.case_id for row in cases} - expected.keys() == {casedata.USERCASE_ID}
    fixture = etree.fromstring(request.fixture)
    received = {row.get("case_id"): row.get("case_type") for row in fixture.findall("case")}
    assert received == expected, (received, expected)
    households = fixture.xpath("case[@case_type='household']/@case_id")
    assert len(households) >= 2 and set(households) == {row["id"] for row in display["entities"]}, display
    return households


@pytest.mark.parametrize("reset_last", [True, False], ids=["last-reset", "last-unmapped"])
def test_a_calculated_sort_resets_only_earlier_comparisons(hq, core_runner, formplayer_runner, editor_driver, reset_last):
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty
    from corehq.apps.es.exceptions import ESError
    from corehq.apps.case_search.utils import CaseSearchQueryBuilder, QueryHelper

    document = corpus_document("targeted-searched-shared-visit")
    terms = ["'+case_name:unknown'", "concat('-case_name', ':')"]
    if not reset_last:
        terms.reverse()
    with apps.published(document, core_runner) as published:
        app = operations.held_app(published.unit, published.app_id)
        menu = app.modules[0]
        menu.search_config.default_properties = [DefaultCaseSearchProperty(property="commcare_sort", defaultValue=v) for v in terms]
        app.save()
        saved = pages.fresh_section_save(editor_driver, published.unit, pages.CASE_SEARCH, published.app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        held = operations.held_app(published.unit, published.app_id).modules[0].search_config
        assert [v.defaultValue for v in held.default_properties] == terms
        with apps.served(published, formplayer_runner) as served, served.run("mixed-sort-order"):
            web = apps.web(formplayer_runner, served)
            served.hq.capture_search_fixtures = True
            query = web.navigate(["0"])
            results = web.navigate(["0"], query_data={query["queryKey"]:{"inputs":{}, "execute":True}})
            request, = served.hq.searches
            expected = ["+case_name:unknown", "-case_name:"]
            if not reset_last:
                expected.reverse()
            assert list(request.values("commcare_sort")) == expected
            config = operations.search_request_config(published.unit, published.app_id, [("case_type", "household"), *(("commcare_sort", v) for v in expected)])
            helper = QueryHelper(published.unit.domain)
            comparison = CaseSearchQueryBuilder(helper, config.case_types).build_query(config.criteria, config.commcare_sort)
            if reset_last:
                ids = household_fixture_results(document, request, results)
                assert ids == [hit["_id"] for hit in comparison.run().raw_hits], ids
            else:
                with pytest.raises(ESError) as error:
                    comparison.run()
                assert "unknown" in str(error.value), error.value
                assert b"unknown" in request.fixture or any(row.status >= 400 for row in served.hq.exchanges)
            write_evidence("mixed-search-sort", {"editor":saved.save.status,"expressions":terms,"request":request.params,
                "result":results,"hq":request.fixture.decode()[:1200]})


def test_standalone_sort_prompt_sends_the_workers_order(hq, core_runner, formplayer_runner, editor_driver):
    document = corpus_document("targeted-searched-shared-visit")
    with apps.published(document, core_runner) as published:
        app = operations.held_app(published.unit, published.app_id)
        menu = app.modules[0]
        field, = menu.search_config.properties
        field.name = "commcare_sort"
        field.exclude = False
        field.label = {"en": "Sort households"}
        menu.search_config.default_properties = []
        app.save()
        saved = pages.fresh_section_save(editor_driver, published.unit, pages.CASE_SEARCH, published.app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        with apps.served(published, formplayer_runner) as served, served.run("standalone-sort"):
            web = apps.web(formplayer_runner, served)
            served.hq.capture_search_fixtures = True
            orders = {}
            for direction in ["+", "-"]:
                query = web.navigate(["0"])
                assert [(p["id"], p["text"]) for p in query["displays"]] == [("commcare_sort", "Sort households")]
                value = direction + "case_name"
                results = web.navigate(["0"], query_data={query["queryKey"]:{"inputs":{"commcare_sort":value}, "execute":True}})
                request = served.hq.searches[-1]
                assert request.values("commcare_sort") == (value,), request.params
                orders[value] = household_fixture_results(document, request, results)
            assert orders["+case_name"] == list(reversed(orders["-case_name"])), orders
            write_evidence("worker-request-order", {"editor":saved.save.status, "fixtures":orders})


@pytest.mark.parametrize("key", ["commcare_sort", "x_commcare_endpoint_id", "x_commcare_data_registry"])
def test_an_excluded_search_answer_leaves_the_calculated_sort_on_the_builtin_receiver(
    hq, core_runner, formplayer_runner, editor_driver, key,
):
    from corehq.apps.app_manager.models.case_search import CaseSearchCustomSortProperty, DefaultCaseSearchProperty

    document = corpus_document("targeted-searched-shared-visit")
    order = "concat('-case', '_name')"
    with apps.published(document, core_runner) as published:
        app = operations.held_app(published.unit, published.app_id)
        menu = app.modules[0]
        prompt, = menu.search_config.properties
        prompt.name = key
        prompt.exclude = True
        prompt.label = {"en": "Local answer", "fra": "Réponse locale"}
        menu.search_config.default_properties = [
            DefaultCaseSearchProperty(property="commcare_sort", defaultValue=order),
        ]
        app.save()
        version = app.version
        expected_request = "-case_name"
        saved = pages.fresh_section_save(editor_driver, published.unit, pages.CASE_SEARCH, published.app_id, menu.unique_id)
        if key == "commcare_sort":
            assert saved.save is None and saved.unsent["type"] == "alert", saved
            assert "can't have common properties" in saved.unsent["message"] and key in saved.unsent["message"]
            write_evidence("excluded-prompt-conflicts-with-default", {"field": key, "editor": saved.unsent})
            app = operations.held_app(published.unit, published.app_id)
            assert app.version == version
            menu = app.modules[0]
            menu.search_config.default_properties = []
            menu.search_config.custom_sort_properties = [
                CaseSearchCustomSortProperty(property_name="case_name", sort_type="exact", direction="descending"),
            ]
            app.save()
            saved = pages.fresh_section_save(editor_driver, published.unit, pages.CASE_SEARCH, published.app_id, menu.unique_id)
            expected_request = "-case_name:exact"
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        after = operations.held_app(published.unit, published.app_id).modules[0].search_config
        held, = after.properties
        assert (held.name, held.exclude) == (key, True)
        if key == "commcare_sort":
            dedicated, = after.custom_sort_properties
            assert not after.default_properties
            assert (dedicated.property_name, dedicated.sort_type, dedicated.direction) == ("case_name", "exact", "descending")
        else:
            held_order, = after.default_properties
            assert (held_order.property, held_order.defaultValue) == ("commcare_sort", order)
        with apps.served(published, formplayer_runner) as served, served.run("local-prompt-with-order"):
            web = apps.web(formplayer_runner, served)
            served.hq.capture_search_fixtures = True
            query = web.navigate(["0"])
            assert screen_kind(query) == "query" and [p["id"] for p in query["displays"]] == [key], query
            results = web.navigate(["0"], query_data={query["queryKey"]: {
                "inputs": {key: "other-receiver-or-order"}, "execute": True,
            }})
            request, = served.hq.searches
            ids = [row["id"] for row in results.get("entities", [])]
            assert request.values("commcare_sort") == (expected_request,), request.params
            assert not request.values("x_commcare_endpoint_id") and not request.values("x_commcare_data_registry"), request.params
            assert screen_kind(results) == "entities" and len(ids) > 1, results
            from proof.observe import casedata
            names = {row.case_id: row.name for row in casedata.document_case_database(document).cases}
            fixture_ids = etree.fromstring(request.fixture).xpath("case[@case_type='household']/@case_id")
            # Without a colon the HQ receiver compares exact text. The suite's
            # list sorts the received cases independently for the worker.
            assert [names[i] for i in fixture_ids] == ["proof text", "2", "10"], fixture_ids
            assert [names[i] for i in ids] == ["10", "2", "proof text"], results
            assert set(ids) == set(fixture_ids)
            write_evidence("excluded-prompt-calculated-order-" + key, {
                "editorStatus": saved.save.status, "workerPrompt": key, "order": expected_request,
                "request": request.params, "resultIds": ids, "hqFixtureIds": fixture_ids,
            })

def test_search_computes_an_additional_type_and_the_property_with_a_related_id(
    hq, core_runner, formplayer_runner, editor_driver,
):
    from dataclasses import replace
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty
    from proof.observe import casedata

    document = corpus_document("targeted-searched-shared-visit")
    database = casedata.document_case_database(document)
    primary = next(row for row in database.cases if row.case_type == "household")
    added = replace(primary, case_id="extra-primary", case_type="paper_record", name="Extra primary", properties=(), indices=())
    supporting = replace(added, case_id="related-only", case_type="support_record", name="Supporting record")
    database = replace(database, cases=(replace(primary, indices=(), properties=(*primary.properties, ("care_record", supporting.case_id))), added, supporting))
    values = {"case_type": "concat('paper', '_record')", "x_commcare_custom_related_case_property": "concat('care', '_record')"}
    with apps.published(document, core_runner) as published:
        app = operations.held_app(published.unit, published.app_id)
        menu = app.modules[0]
        prompt, = menu.search_config.properties
        prompt.exclude = True
        menu.search_config.default_properties = [DefaultCaseSearchProperty(property=k, defaultValue=v) for k,v in values.items()]
        app.save()
        saved = pages.fresh_section_save(editor_driver, published.unit, pages.CASE_SEARCH, published.app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        after = operations.held_app(published.unit, published.app_id).modules[0].search_config
        assert {p.property:p.defaultValue for p in after.default_properties} == values
        with apps.served(published, formplayer_runner, database=database) as served, served.run("calculated-primary-and-support"):
            from corehq.apps.case_search.utils import QueryHelper
            from corehq.form_processor.models import CommCareCase
            helper = QueryHelper(published.unit.domain)
            expected_ids = [primary.case_id, added.case_id, supporting.case_id]
            records = {case.case_id: case.type for case in CommCareCase.objects.get_cases(expected_ids)}
            hits = [helper.wrap_case(hit) for hit in helper.get_base_queryset().case_ids(expected_ids).run().hits]
            write_evidence("calculated-search-cases-before-request", {
                "saved": records, "indexed": {case.case_id: case.type for case in hits},
                "properties": dict(primary.properties),
            })
            assert records == {row.case_id:row.case_type for row in database.cases}, records
            assert {case.case_id:case.type for case in hits} == records, [(case.case_id, case.type) for case in hits]
            web = apps.web(formplayer_runner, served)
            served.hq.capture_search_fixtures = True
            query = web.navigate(["0"])
            assert screen_kind(query) == "query", query
            results = web.navigate(["0"], query_data={query["queryKey"]: {"inputs": {}, "execute":True}})
            request, = served.hq.searches
            fixture = etree.fromstring(request.fixture)
            ids = set(fixture.xpath("case/@case_id"))
            offered = [row["id"] for row in results.get("entities", [])]
            write_evidence("calculated-search-types-and-related-property", {
                "editor": saved.save.status, "saved": values, "params": request.params, "fixture": sorted(ids), "offered": offered,
            })
            assert set(request.values("case_type")) == {primary.case_type, added.case_type}
            assert request.values("x_commcare_custom_related_case_property") == ("care_record",)
            assert ids == {primary.case_id, added.case_id, supporting.case_id}
            assert offered == [primary.case_id]


@pytest.mark.parametrize(("value", "sent", "follows"), [
    ("'date-opened'", "date-opened", True),
    ("'name'", "name", False),
    ("''", "", False),
])
def test_search_follows_a_literal_related_record_property_only_where_the_match_saved_it(
    hq, core_runner, formplayer_runner, editor_driver, value, sent, follows,
):
    """A literal related record property Nova keeps as the value the device sends, through HQ's Case List save
    and a Web Apps search. HQ follows the ID each match saved under that exact name among its own saved properties
    (``case_search/utils.py::get_expanded_case_results``, ``get_case_property(..., dynamic_only=True)``): a saved
    property under a spelling Nova keeps another way is followed, while the record's own name and a blank add no
    record. The plausible failure: HQ reading the record's name, or a blank value, as a property it follows."""
    from dataclasses import replace

    from corehq.apps.app_manager.models import DefaultCaseSearchProperty
    from proof.observe import casedata

    key = "x_commcare_custom_related_case_property"
    document = corpus_document("targeted-searched-shared-visit")
    database = casedata.document_case_database(document)
    primary = next(row for row in database.cases if row.case_type == "household")
    supporting = replace(
        primary, case_id="related-only", case_type="support_record", name="Supporting record", properties=(), indices=(),
    )
    # The match's own name and its saved `date-opened` both hold the supporting record's ID.
    primary = replace(
        primary, name=supporting.case_id, indices=(),
        properties=(*primary.properties, ("date-opened", supporting.case_id)),
    )
    database = replace(database, cases=(primary, supporting))
    with apps.published(document, core_runner) as published:
        app = operations.held_app(published.unit, published.app_id)
        menu = app.modules[0]
        prompt, = menu.search_config.properties
        prompt.exclude = True
        menu.search_config.default_properties = [DefaultCaseSearchProperty(property=key, defaultValue=value)]
        app.save()
        saved = pages.fresh_section_save(editor_driver, published.unit, pages.CASE_SEARCH, published.app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        after = operations.held_app(published.unit, published.app_id).modules[0].search_config
        assert [(row.property, row.defaultValue) for row in after.default_properties] == [(key, value)]
        with apps.served(published, formplayer_runner, database=database) as served, served.run(f"literal-related-{sent or 'blank'}"):
            web = apps.web(formplayer_runner, served)
            served.hq.capture_search_fixtures = True
            query = web.navigate(["0"])
            assert screen_kind(query) == "query", query
            results = web.navigate(["0"], query_data={query["queryKey"]: {"inputs": {}, "execute": True}})
            request, = served.hq.searches
            ids = set(etree.fromstring(request.fixture).xpath("case/@case_id"))
            offered = [row["id"] for row in results.get("entities", [])]
            write_evidence(f"literal-related-record-property-{sent or 'blank'}", {
                "editor": saved.save.status, "saved": value, "params": request.params, "fixture": sorted(ids),
                "offered": offered,
            })
            assert request.values(key) == (sent,), request.params
            assert primary.case_id in ids and (supporting.case_id in ids) is follows, sorted(ids)
            assert offered == [primary.case_id], offered
