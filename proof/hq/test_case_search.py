"""HQ's case search compiler, in the context HQ's search builds.

Contract: ``operations.compile_case_search`` compiles CSQL the way HQ's case
search does, so HQ's own refusals apply: related-case lookups need
``CASE_SEARCH_RELATED_LOOKUPS`` there (``filter_dsl.py::_require_related_lookups_flag``,
which checks only when the context's helper is a case search helper), and a
blank or numeric value compared with a date property is refused (defect 6).
The plausible failure: compiling with only a domain (``build_filter_from_xpath(domain=...)``),
whose helper is not a case search helper, so the flag refusal never happens.

Past the flag's gate a related lookup queries HQ's case search index while
it compiles (``xpath_functions/ancestor_functions.py::_get_case_ids_from_ast_filter``),
over the unit's own Elasticsearch (``proof.hq.elasticsearch``): that query
is the observation that the gate let the filter through.

HQ's query builder (``case_search/utils.py::CaseSearchQueryBuilder``) is
also what decides two things Nova writes for it: the zero-input
``_xpath_query`` of ``'match-all()'``, which both export paths send because
HQ builds no search for a menu with neither a property nor a default
property, adds one ``match_all`` filter and nothing else (finding 53); and a
request key HQ reads as part of the request never queries a case property
of its name, so Nova refuses a Search question that would send one
(``CASE_LIST_SEARCH_INPUT_NAME_RESERVED``, read from the generated
surface's ``csql-key`` family as Nova's set is).
"""

from __future__ import annotations

import pytest

from proof.checks.manifest_usage import load_manifest
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration

RELATED = [
    "ancestor-exists(parent, name = 'x')",
    "parent/name = 'x'",
    "subcase-exists('parent', name = 'x')",
    "subcase-count('parent', name = 'x') > 1",
]


@pytest.mark.parametrize("xpath", RELATED)
def test_a_related_case_filter_needs_the_flag_in_a_case_search_context(hq, core_runner, xpath):
    from corehq.apps.case_search.exceptions import XPathFunctionException

    def lookups(record):
        return [read for read in record.elasticsearch_reads if read[1] == "_search"]

    configuration = Configuration()
    with hq_check(configuration) as (state, record):
        with pytest.raises(XPathFunctionException, match="You cannot query related cases here"):
            operations.compile_case_search(state, xpath, ["person"])
        assert not lookups(record)

        # The same filter with only a domain passes the gate and runs its lookup in HQ's case search index.
        operations.compile_domain_filter(state, xpath)
        assert lookups(record) and not record.elasticsearch_refusals

        # A related filter on the parent's id needs no lookup, and compiles.
        operations.compile_case_search(state, "parent/@case_id = 'abc'", ["person"])

    gate_reads = [r.verdict for r in record.flags if r.symbol == "CASE_SEARCH_RELATED_LOOKUPS"]
    assert gate_reads and not any(gate_reads)


def test_flag_free_search_compares_written_ancestor_ids_before_looking_up_cases(hq):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.es.case_search import case_search_adapter
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from proof.hq import redis as hq_redis

    with hq_check(Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_ADVANCED"}))) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("seed ancestor identifier search", b"ancestor ID"):
            submit_case_blocks([
                CaseBlock(case_id="one", create=True, case_type="region", case_name="One", owner_id="worker").as_text(),
                CaseBlock(case_id="two", create=True, case_type="region", case_name="Two", owner_id="worker").as_text(),
                CaseBlock(case_id="1970-01-02", create=True, case_type="region", case_name="Epoch day",
                          owner_id="worker").as_text(),
                CaseBlock(case_id="true", create=True, case_type="region", case_name="True",
                          owner_id="worker").as_text(),
                CaseBlock(case_id="house", create=True, case_type="household", case_name="House",
                          owner_id="worker", index={"district": ("region", "one")}).as_text(),
                CaseBlock(case_id="member", create=True, case_type="patient", case_name="Member",
                          owner_id="worker", index={"parent": ("household", "house")}).as_text(),
                CaseBlock(case_id="visitor", create=True, case_type="patient", case_name="Visitor",
                          owner_id="worker", index={"parent": ("region", "two")}).as_text(),
                CaseBlock(case_id="date", create=True, case_type="patient", case_name="Date",
                          owner_id="worker", index={"parent": ("region", "1970-01-02")}).as_text(),
                CaseBlock(case_id="boolean", create=True, case_type="patient", case_name="Boolean",
                          owner_id="worker", index={"parent": ("region", "true")}).as_text(),

            ], state.domain, user_id="worker", device_id="proof")
            # Leave the case receiver's real edges intact. A terminal may be
            # absent from the Search index even though the related case is.
            case_search_adapter.bulk_index(
                [CommCareCase.objects.get_case(case_id, state.domain)
                 for case_id in ["house", "member", "visitor", "date", "boolean"]],
                refresh=True,
            )
        with state.operation("observe terminal cases outside Search", b"unindexed ancestors"):
            for terminal in ("one", "two", "1970-01-02", "true"):
                assert CommCareCase.objects.get_case(terminal, state.domain).case_id == terminal
                if case_search_adapter.exists(terminal):
                    case_search_adapter.delete(terminal, refresh=True)
                assert not case_search_adapter.exists(terminal)
        def found(expression):
            return {hit["_id"] for hit in _built_search(state, (("_xpath_query", expression),)).run().raw_hits}

        assert found("parent/district/@case_id = 'one'") == {"member"}
        assert found("""parent/@case_id = unwrap-list('["one", "two"]')""") == {"visitor"}
        assert found("""parent/@case_id = unwrap-list('{"two":1}')""") == {"visitor"}
        assert found("parent/district/@case_id = 'two'") == set()
        assert found("parent/@case_id = date(1)") == {"date"}
        assert found("parent/@case_id = unwrap-list('[true]')") == {"boolean"}



def test_unqualified_ancestor_search_reads_any_case_type_and_written_ids(hq):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.es.case_search import case_search_adapter
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from proof.hq import redis as hq_redis

    config = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(config) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("write unqualified ancestor cases", b"unqualified ancestors"):
            definitions = [
                ("listed-parent", "household", "Clinic", None),
                ("other-parent", "site", "Clinic", None),
                ("absent-parent", "household", "Clinic", None),
                ("listed-child", "patient", "Amir", ("household", "listed-parent")),
                ("other-child", "patient", "Amina", ("site", "other-parent")),
                ("absent-child", "patient", "Amara", ("household", "absent-parent")),
            ]
            submit_case_blocks([
                CaseBlock(case_id=case_id, create=True, case_type=case_type, case_name=name,
                          owner_id="worker", index={"parent": link} if link else None).as_text()
                for case_id, case_type, name, link in definitions
            ], state.domain, user_id="worker", device_id="proof")
            case_search_adapter.bulk_index([
                CommCareCase.objects.get_case(case_id, state.domain)
                for case_id, *_ in definitions if case_id != "absent-parent"
            ], refresh=True)
        with state.operation("keep the terminal outside Search", b"unqualified ancestor terminal"):
            if case_search_adapter.exists("absent-parent"):
                case_search_adapter.delete("absent-parent", refresh=True)
            assert not case_search_adapter.exists("absent-parent")

        def found(expression):
            return {hit["_id"] for hit in _built_search(state, (("_xpath_query", expression),)).run().raw_hits
                    if hit["_id"].endswith("-child")}

        assert found("ancestor-exists(parent, (name = 'Clinic'))") == {"listed-child", "other-child"}
        assert found("ancestor-exists(parent, (@case_type = 'household' and (name = 'Clinic')))") == {"listed-child"}
        assert found("ancestor-exists(parent, (match-all()))") == {"listed-child", "other-child"}
        assert found("ancestor-exists(parent, (@case_id = 'absent-parent'))") == {"absent-child"}
        assert found("not(ancestor-exists(parent, (@case_id = 'absent-parent')))") == {"listed-child", "other-child"}


def test_subcase_count_coerces_bounds_and_preserves_the_zero_bucket(hq, monkeypatch):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.case_search.exceptions import CaseFilterError, TooManyRelatedCasesError
    from corehq.apps.case_search.xpath_functions import subcase_functions
    from corehq.apps.es.case_search import case_search_adapter
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from proof.hq import redis as hq_redis

    config = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_ADVANCED", "CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(config) as (state, _):
        cases = ("count-zero", "count-one", "count-two", "child-1", "child-2", "child-3")
        with hq_redis.shared(None), state.committing(), state.operation("write parent counts", b"subcase count bounds"):
            links = {"child-1": "count-one", "child-2": "count-two", "child-3": "count-two"}
            submit_case_blocks([
                CaseBlock(case_id=case_id, create=True, case_type="patient", case_name=case_id, owner_id="worker",
                          index={"parent": ("person", links[case_id])} if case_id in links else {}).as_text()
                for case_id in cases
            ], state.domain, user_id="worker", device_id="proof")
            case_search_adapter.bulk_index([CommCareCase.objects.get_case(case_id, state.domain) for case_id in cases],
                                           refresh=True)

        def found(comparison):
            query = (("_xpath_query", f"subcase-count('parent') {comparison}"),)
            return {hit["_id"] for hit in _built_search(state, query).run().raw_hits
                    if hit["_id"].startswith("count-")}

        zero, one, two = "count-zero", "count-one", "count-two"
        assert found(">= 0") == {one, two}
        assert found("< 0") == {zero}
        assert found("<= 0") == {zero}
        assert found("= 0") == {zero}
        assert found("!= 0") == {one, two}
        assert found("> 0") == {one, two}
        assert found("= 1.9") == {one}
        assert found(">= .9") == {one, two}
        assert found("= '+١'") == {one}
        assert found("> '-1'") == {one, two}
        assert found("< '-1'") == {zero}
        assert found("!= '-1'") == {zero, one, two}
        assert found("< '1_0'") == {zero, one, two}
        assert found("< 9007199254740993") == {zero, one, two}
        assert found("= ' ١ '") == {one}
        assert found("> '+٠'") == {one, two}
        assert found("= 0001.90") == {one}
        assert found("= '+1'") == {one}
        assert found("= 2") == {two}
        # Core's number() accepts this date. HQ reads the original token as arithmetic.
        with pytest.raises(CaseFilterError, match="must be compared to a positive integer"):
            found("= 2026-01-01")
        with pytest.raises(CaseFilterError):
            found("= +1")

        # Exercise HQ's exact cap against the served index with a small
        # window. Two children share one parent in this population.
        monkeypatch.setattr(subcase_functions, "MAX_RELATED_CASES", 2)
        assert found("> 0") == {one, two}
        monkeypatch.setattr(subcase_functions, "MAX_RELATED_CASES", 1)
        for expression in (
            "subcase-count('parent') > 99",
            "subcase-exists('parent') and @case_id = 'count-one'",
        ):
            with pytest.raises(TooManyRelatedCasesError):
                _built_search(state, (("_xpath_query", expression),))
        filtered = "subcase-exists('parent', @case_id = 'child-2' or @case_id = 'child-3')"
        assert {hit["_id"] for hit in _built_search(state, (("_xpath_query", filtered),)).run().raw_hits} == {two}


@pytest.mark.parametrize("prop", ["date_opened", "closed_on", "last_modified"])
def test_a_blank_or_numeric_date_comparison_is_refused(hq, core_runner, prop):
    from corehq.apps.case_search.exceptions import CaseFilterError

    configuration = Configuration()
    with hq_check(configuration) as (state, _):
        operations.compile_case_search(state, f"{prop} = '2026-01-01'", ["person"])
        with pytest.raises(CaseFilterError, match="is not a correctly formatted date or datetime"):
            operations.compile_case_search(state, f"{prop} = ''", ["person"])
        with pytest.raises(CaseFilterError, match="Malformed search query"):
            operations.compile_case_search(state, f"{prop} < 5", ["person"])


def test_an_ordering_on_a_time_is_refused(hq, core_runner):
    from corehq.apps.case_search.exceptions import CaseFilterError

    configuration = Configuration()
    with hq_check(configuration) as (state, _):
        operations.compile_case_search(state, "visit_date < '2026-01-01'", ["person"])
        with pytest.raises(CaseFilterError, match="15:00 is not a correctly formatted date or datetime"):
            operations.compile_case_search(state, "visit_time < '15:00'", ["person"])


def test_each_string_a_sessions_search_sends_is_compiled_as_hq_compiles_a_search(hq, core_runner):
    """The intent check holds every CSQL string proof 3's sessions send to HQ's compiler
    (``sessions.search_compiles``): each search step's ``_xpath_query`` and each request's, once, with the case
    types the request names, a refusal named by its class and where HQ raised it, and a related lookup past its
    gate compiled, its own lookup run in the unit's index. The plausible failures: a string a request sent left
    out, the case types lost (a related lookup compiles against no type), or a harness failure recorded as HQ's
    refusal."""
    from proof.observe import sessions

    related = "ancestor-exists(parent, name = 'x')"
    trace = {
        "runs": [
            {
                "trace": [
                    {"screen": "menu"},
                    {
                        "params": {"case_type": ["person"], "_xpath_query": ["visit_time < '15:00'", "name = 'x'"]},
                        "requests": [{"params": {"case_type": ["person"], "_xpath_query": [related, "name = 'x'"]}}],
                    },
                ]
            }
        ]
    }
    for flags, gate in ((frozenset(), "raised"), (frozenset({"CASE_SEARCH_RELATED_LOOKUPS"}), "compiled")):
        with hq_check(Configuration(flags=flags)) as (state, _):
            found = sessions.search_compiles(state, trace, state.operation)
        by_query = {compiled["query"]: compiled for compiled in found}
        assert sorted(by_query) == sorted([related, "name = 'x'", "visit_time < '15:00'"])
        assert by_query["name = 'x'"] == {"query": "name = 'x'", "caseTypes": ["person"], "compiled": True}
        assert by_query["visit_time < '15:00'"]["raised"]["class"] == "CaseFilterError"
        assert by_query["visit_time < '15:00'"]["raised"]["site"].startswith("apps/case_search/")
        assert gate in by_query[related]
        if gate == "raised":
            assert by_query[related]["raised"] == {
                "class": "XPathFunctionException",
                "site": "apps/case_search/filter_dsl.py::_require_related_lookups_flag",
                "message": "You cannot query related cases here",
            }
    assert sessions.search_compiles(None, {"runs": [{"trace": [{"screen": "menu"}]}]}, None) == []


def test_a_suites_literal_csql_is_what_its_search_sends_whatever_the_run_gives_it(core_runner):
    """A query's ``_xpath_query`` that Core parses as one string literal is sent as its value on every run, so
    the intent check compiles it even where no session searches; one that reads anything at run time, or chooses
    between strings, is left to what the sessions send. The plausible failure: compiling every string an
    expression could make, including branches no run takes (a quote guard's own refusal)."""
    from proof.observe import sessions

    suite = (
        b"<suite><remote-request><session><query url='https://x' storage-instance='results'>"
        b"<data key='case_type' ref=\"'person'\"/>"
        b"<data key='_xpath_query' ref='\"name = &apos;y&apos;\"'/>"
        b"<data key='_xpath_query' ref=\"if(1 = 1, 'a = 1', 'b = 2')\"/>"
        b"</query></session></remote-request></suite>"
    )
    assert sessions.literal_queries(core_runner, suite) == {("name = 'y'", ("person",))}


def test_a_search_request_is_read_as_hq_reads_formplayers_post(hq, core_runner):
    """Formplayer posts a search's parameters form-encoded, a name repeated
    for each of its values, and HQ's view reads every value as a list. The
    plausible failure: handing HQ's reader a flat dictionary, whose string
    values it keeps as a string (case types) or takes apart character by
    character (a sort)."""
    from corehq.apps.case_search.exceptions import CaseSearchUserError

    with hq_check(Configuration()) as (state, _):
        config = operations.search_request_config(
            state,
            "search-app",
            [
                ("case_type", "person"),
                ("case_type", "household"),
                ("name", "x"),
                ("commcare_sort", "-name,dob:date"),
                ("x_commcare_tag_module_name", "Menu"),
            ],
        )
        with pytest.raises(CaseSearchUserError, match="Search request must specify case_types"):
            operations.search_request_config(state, "search-app", [("name", "x")])

    assert config.case_types == ["person", "household"]
    assert [(c.key, c.value) for c in config.criteria] == [("name", "x")]
    assert [(s.property_name, s.sort_type, s.is_descending) for s in config.commcare_sort] == [
        ("name", "exact", True),
        ("dob", "date", False),
    ]


def _built_queries(domain, default_properties):
    """The ``<query>`` elements of HQ's suite for one list-first case menu whose search holds no property."""
    from corehq.apps.app_manager.models import CaseSearch
    from corehq.apps.app_manager.tests.app_factory import AppFactory
    from corehq.apps.app_manager.tests.util import patch_get_xform_resource_overrides
    from corehq.apps.app_manager.util import module_offers_search
    from lxml import etree

    factory = AppFactory(domain=domain, build_version="2.54.0")
    module, form = factory.new_basic_module("patients", "patient")
    factory.form_requires_case(form, "patient")
    module.search_config = CaseSearch(default_properties=default_properties)
    with patch_get_xform_resource_overrides():
        suite = etree.fromstring(factory.app.create_suite())
    return bool(module_offers_search(module)), list(suite.iter("query"))


def _built_search(state, pairs):
    """HQ's case search for a request of ``pairs``, read as HQ's view reads Formplayer's post."""
    from corehq.apps.case_search.utils import CaseSearchQueryBuilder, _get_helper

    config = operations.search_request_config(state, "search-app", [("case_type", "patient"), *pairs])
    helper = _get_helper(None, state.domain, config.case_types, None)
    return CaseSearchQueryBuilder(helper, config.case_types).build_query(config.criteria, commcare_sort=config.commcare_sort)


def test_the_zero_input_filter_makes_hq_build_a_search_that_matches_every_case(hq, core_runner):
    """A search with no input and no filter sends ``_xpath_query`` ``'match-all()'`` on both export paths
    (``lib/commcare/suite/case-search/xpathQuery.ts::ZERO_INPUT_SEARCH_SENTINEL``). HQ builds no search for a
    menu with neither a search property nor a default property (``util.py::module_offers_search``), so the
    sentinel is what makes HQ's build hold the query; and HQ's query builder turns the request that carries it
    into the request without it plus one ``match_all`` filter, so a worker finds the same cases. The plausible
    failures: HQ building a search with no default property, so the sentinel would be needless, and the
    sentinel narrowing or widening what the search finds."""
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty

    with hq_check(Configuration()) as (state, _):
        offered, queries = _built_queries(state.domain, [])
        assert not offered and queries == []
        sentinel = DefaultCaseSearchProperty(property="_xpath_query", defaultValue="'match-all()'")
        offered, queries = _built_queries(state.domain, [sentinel])
        assert offered and len(queries) == 1
        data = {element.get("key"): element.get("ref") for element in queries[0].iter("data")}
        assert data["_xpath_query"] == "'match-all()'"

        without = _built_search(state, []).filters
        matching_all = _built_search(state, [("_xpath_query", "match-all()")]).filters
    assert matching_all == [*without, {"match_all": {}}]


def _request_keys():
    """Every request key HQ reads as part of a search request, from the generated surface's ``csql-key``
    family: the exact keys but ``case_id`` and ``owner_id``, which HQ searches as the case's id and its owner,
    and one name under each prefix."""
    names = []
    for key in load_manifest().family("csql-key"):
        if key in ("case_id", "owner_id"):
            continue
        names.append(f"{key[:-1]}parent" if key.endswith(".*") else key)
    return names


def _queries_property(query, name):
    """Whether an Elasticsearch query names the case property ``name`` in a term on the property's key. HQ's
    query builders hold a clause's parts in a list or, from ``filters.AND`` and its kind, a tuple."""
    from corehq.apps.es.case_search import PROPERTY_KEY

    if isinstance(query, dict):
        term = query.get("term")
        if isinstance(term, dict) and term.get(PROPERTY_KEY) == name:
            return True
        return any(_queries_property(value, name) for value in query.values())
    if isinstance(query, (list, tuple)):
        return any(_queries_property(value, name) for value in query)
    return False


@pytest.mark.parametrize("name", _request_keys())
def test_a_request_key_hq_reads_never_searches_the_case_property_it_names(hq, core_runner, name):
    """Nova refuses a Search question that reaches HQ as its own request key under a name HQ reads as part of
    the request (``CASE_LIST_SEARCH_INPUT_NAME_RESERVED``), and refuses one named ``_xpath_query`` on every
    route (``CASE_LIST_SEARCH_INPUT_NAME_IS_DEFAULT_FILTER``). HQ takes such a key out of the request as a
    setting, ignores it, filters by owner or project space with it, compiles it as a query, or searches a
    case index with it (``case_search/models.py::extract_search_request_config``,
    ``case_search/utils.py::CaseSearchQueryBuilder._apply_filter``); in no case does it query a case property
    of that name, where ``first_name`` does. The names come from the surface's ``csql-key`` family, so a key
    HQ adds is run the week it appears. The plausible failure: a key HQ reads as a case property after all,
    which Nova would refuse for nothing."""
    from corehq.apps.case_search.exceptions import CaseFilterError

    def queried(state, key):
        return _queries_property(_built_search(state, [(key, "x")]).raw_query, key)

    with hq_check(Configuration()) as (state, _):
        assert queried(state, "first_name")
        if name == "_xpath_query":
            # Compiled as a query, and a plain value is no query.
            with pytest.raises(CaseFilterError, match="at least one boolean operator"):
                queried(state, name)
        else:
            assert not queried(state, name)


@pytest.mark.parametrize("key", ["1st", "_x", "région", "office.name", "zone code"])
def test_native_search_matches_nonreserved_request_keys_as_literal_properties(hq, key):
    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        query = _built_search(state, [(key, "North")]).raw_query
        assert _queries_property(query, key), query


@pytest.mark.parametrize("increased,limit", [(False, 500), (True, 1500)])
def test_project_space_search_limit_and_literal_matchers(hq, increased, limit):
    """The cap and optional native matching come from the selected project space,
    with overrides scoped to the requested types and property. A literal period
    is removed as text; a rule on another type does not remove the letter B."""
    from corehq.apps.case_search.models import CaseSearchConfig
    from corehq.apps.es.case_search import case_property_query

    def includes(node, expected):
        if node == expected:
            return True
        children = node.values() if isinstance(node, dict) else node if isinstance(node, list) else []
        return any(includes(child, expected) for child in children)

    flags = frozenset(["INCREASED_MAX_SEARCH_RESULTS"]) if increased else frozenset()
    with hq_check(Configuration(case_search_enabled=True, flags=flags)) as (state, _):
        config = CaseSearchConfig.objects.get(domain=state.domain)
        config.fuzzy_properties.create(domain=state.domain, case_type="patient", properties=["badge_code"])
        config.ignore_patterns.create(domain=state.domain, case_type="patient", case_property="badge_code", regex=".")
        config.ignore_patterns.create(domain=state.domain, case_type="doctor", case_property="badge_code", regex="B")
        config.ignore_patterns.create(domain=state.domain, case_type="patient", case_property="other", regex="A")
        query = _built_search(state, [("badge_code", "A.B")]).raw_query
        assert query["size"] == limit
        assert includes(query["query"], case_property_query("badge_code", "AB", fuzzy=True))
        exact = _built_search(state, [("patient_number", "A.B")]).raw_query
        assert includes(exact["query"], case_property_query("patient_number", "A.B", fuzzy=False))


def test_literal_removal_preserves_all_requested_types_in_configuration_order(hq):
    from corehq.apps.case_search.models import CaseSearchConfig
    from corehq.apps.case_search.utils import CaseSearchQueryBuilder, _get_helper
    from corehq.apps.es.case_search import case_property_query

    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        config = CaseSearchConfig.objects.get(domain=state.domain)
        config.fuzzy_properties.create(domain=state.domain, case_type="doctor", properties=["badge"])
        for kind, text in [("patient", "ab"), ("doctor", "bc"), ("patient", "c")]:
            config.ignore_patterns.create(domain=state.domain, case_type=kind, case_property="badge", regex=text)

        def query(types, value):
            post = [*(("case_type", name) for name in types), ("badge", value)]
            request = operations.search_request_config(state, "search-app", post)
            helper = _get_helper(None, state.domain, request.case_types, None)
            builder = CaseSearchQueryBuilder(helper, request.case_types)
            assert request.case_types == types
            criterion, = request.criteria
            assert criterion.key == "badge"
            return builder._get_query(criterion)

        # These two results together distinguish A/B/A from both possible
        # per-type bucket orders. In the single-type control B is untouched.
        for value in ("abc", "bc"):
            assert query(["patient", "doctor"], value) == case_property_query("badge", "", fuzzy=True)
        assert query(["patient"], "bc") == case_property_query("badge", "b", fuzzy=False)


def test_search_expansion_below_the_result_cap_depends_on_hqs_index(hq):
    """All 150 near terms meet the edit distance. The native index admits only a
    subset, while its separate exact-token branch returns the exact record."""
    import hashlib
    import string

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.case_search.exceptions import CaseFilterError
    from corehq.apps.case_search.models import CaseSearchConfig, FuzzyProperties, IgnorePatterns
    from corehq.apps.es.case_search import RELEVANCE_SCORE, wrap_case_search_hit
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    needle = "xxaaaaaa"
    near_terms = sorted({
        needle[:position] + letter + needle[position + 1:]
        for position in range(2, len(needle))
        for letter in string.ascii_lowercase[1:]
    })
    assert len(near_terms) == 150
    near = {f"near-{index}": term for index, term in enumerate(near_terms)}
    # The terms on the field are shared by every key in nested case_properties.
    # Put the vocabulary on each shard, independently of the routing of case ids.
    vocabulary = " ".join([needle, *near_terms])
    values = {**near, "exact": "XXAAAAAA", "different-prefix": "zyaaaaaa"}

    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        with hq_redis.shared(None), state.committing():
            with state.operation("indexed near terms", hashlib.sha256(b"indexed near terms").digest()):
                blocks = [
                    CaseBlock(case_id=key, create=True, case_name=key, case_type="patient",
                              owner_id="worker", update={"alias": value, "lexicon": vocabulary,
                                                         RELEVANCE_SCORE: "stored"}).as_text()
                    for key, value in values.items()
                ]
                submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        # The baseline matches the precise stored property including case.
        assert [hit["_id"] for hit in _built_search(state, [("alias", "XXAAAAAA")]).run().raw_hits] == ["exact"]
        assert not _built_search(state, [("alias", needle)]).run().raw_hits
        config = CaseSearchConfig.objects.get(domain=state.domain)
        config.fuzzy_properties.add(FuzzyProperties.objects.create(
            domain=state.domain, case_type="patient", properties=["alias"],
        ))
        config.ignore_patterns.add(IgnorePatterns.objects.create(
            domain=state.domain, case_type="patient", case_property="alias", regex=".*",
        ))
        # A literal is removed on the incoming query, not from each stored term.
        hits = _built_search(state, [("alias", "xx.*aaaaaa")]).run().raw_hits
        by_id = {hit["_id"]: hit for hit in hits}
        assert "exact" in by_id
        assert "different-prefix" not in by_id
        assert set() < near.keys() & by_id.keys() < near.keys()
        exact = by_id["exact"]
        assert wrap_case_search_hit(exact).case_json[RELEVANCE_SCORE] == "stored"
        assert wrap_case_search_hit(exact, include_score=True).case_json[RELEVANCE_SCORE] == exact["_score"]
        assert exact["_score"] > 0
        assert any(hit["_score"] != exact["_score"] for key, hit in by_id.items() if key in near)
        with pytest.raises(CaseFilterError, match="Fuzzy search is not supported with multiple values"):
            _built_search(state, [("alias", needle), ("alias", "another")])


def test_a_case_submission_assigns_an_unassigned_dependency_to_its_worker(hq):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from proof.hq import redis as hq_redis

    with hq_check(Configuration()) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("unassigned dependency", b"unassigned dependency"):
            def send(blocks):
                submit_case_blocks([block.as_text() for block in blocks], state.domain, user_id="current-worker", device_id="proof")

            send([
                CaseBlock(case_id="parent", create=True, case_type="household", case_name="Parent", owner_id="former-worker"),
                CaseBlock(case_id="child", create=True, case_type="patient", case_name="Child", owner_id="current-worker",
                          index={"parent": ("household", "parent")}),
            ])
            parent = CommCareCase.objects.get_case("parent", state.domain)
            parent.owner_id, parent.modified_by = "", "former-worker"
            parent.save(update_fields=["owner_id", "modified_by"])
            send([CaseBlock(case_id="parent", update={"notes": "Visited"}), CaseBlock(case_id="child", close=True)])
            parent = CommCareCase.objects.get_case("parent", state.domain)
            assert (parent.owner_id, parent.modified_by, parent.closed) == ("current-worker", "current-worker", False)
            child = CommCareCase.objects.get_case("child", state.domain)
            assert child.closed
            child.owner_id, child.modified_by = "", "former-worker"
            child.save(update_fields=["owner_id", "modified_by"])
            send([CaseBlock(case_id="child", close=True)])
            closed = CommCareCase.objects.get_case("child", state.domain)
            assert (closed.closed, closed.owner_id, closed.modified_by) == (True, "current-worker", "current-worker")


def test_hq_keeps_the_later_modified_time_across_an_older_update_and_close(hq):
    from datetime import datetime, timezone

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase

    from proof.hq import redis as hq_redis

    later = datetime(2026, 10, 2, 10, tzinfo=timezone.utc)
    earlier = datetime(2026, 9, 30, 10, tzinfo=timezone.utc)

    def utc_stamp(stored):
        return stored.replace(tzinfo=timezone.utc) if stored.tzinfo is None else stored.astimezone(timezone.utc)

    with hq_check(Configuration()) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("out-of-order case actions", b"case clocks"):
            def send(block):
                submit_case_blocks([block.as_text()], state.domain, user_id="worker", device_id="proof")

            send(CaseBlock(case_id="case", date_modified=later, create=True, case_type="patient", case_name="Patient"))
            send(CaseBlock(case_id="case", date_modified=earlier, update={"notes": "Earlier form"}))
            updated = CommCareCase.objects.get_case("case", state.domain)
            assert utc_stamp(updated.modified_on) == later and updated.case_json["notes"] == "Earlier form"
            send(CaseBlock(case_id="case", date_modified=earlier, close=True))
            closed = CommCareCase.objects.get_case("case", state.domain)
            assert closed.closed and utc_stamp(closed.closed_on) == earlier and utc_stamp(closed.modified_on) == later


def test_hq_restores_the_opening_timestamp_as_a_calendar_day(hq):
    from datetime import datetime, timezone
    from lxml.etree import Element

    from casexml.apps.case.mock import CaseBlock
    from casexml.apps.case.xml.generator import V2CaseXMLGenerator
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from proof.hq import redis as hq_redis

    opening_time = datetime(2026, 1, 2, 3, tzinfo=timezone.utc)
    with hq_check(Configuration()) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("restore opening day", b"opening day"):
            created = CaseBlock(case_id="case", date_modified=opening_time, create=True,
                                case_type="patient", case_name="Patient")
            submit_case_blocks([created.as_text()], state.domain, user_id="worker", device_id="proof")
            case = CommCareCase.objects.get_case("case", state.domain)
            case.opened_on = opening_time
            case.modified_on = opening_time
            case.save(update_fields=["opened_on", "modified_on"])
            generator = V2CaseXMLGenerator(case)
            restored = Element("update")
            generator.add_custom_properties(restored)
            assert restored.findtext("date_opened") == "2026-01-02"
            assert generator.get_root_element().get("date_modified") == "2026-01-02T03:00:00.000000Z"


def test_native_filters_distinguish_missing_cleared_and_current_values(hq):
    """An update clears a previously indexed parent on the real case receiver.
    The blank reverse-index criterion and the blank ordinary property in a
    multivalue request read different facts about exactly the same cases."""
    import hashlib

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    configuration = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(configuration) as (state, _):
        def write(operation, blocks):
            with hq_redis.shared(None), state.committing():
                with state.operation(operation, hashlib.sha256(operation.encode()).digest()):
                    submit_case_blocks([block.as_text() for block in blocks], state.domain,
                                       user_id="worker", device_id="proof")

        write("create parent and three children", [
            CaseBlock(case_id="house", create=True, case_type="household", case_name="Upper", owner_id="worker",
                      update={"district": "Upper"}),
            CaseBlock(case_id="linked", create=True, case_type="patient", case_name="Linked", owner_id="worker",
                      index={"parent": ("household", "house")}, update={"status": "waiting", "meds": "rifampin"}),
            CaseBlock(case_id="cleared", create=True, case_type="patient", case_name="Cleared", owner_id="worker",
                      index={"parent": ("household", "house")}, update={"status": "booked", "meds": "isoniazid"}),
            CaseBlock(case_id="never", create=True, case_type="patient", case_name="Never", owner_id="other"),
        ])
        write("clear one real index and the last medication", [
            CaseBlock(case_id="cleared", index={"parent": ("household", "")}, update={"meds": ""}),
        ])

        def matches(*pairs):
            return {hit["_id"] for hit in _built_search(state, pairs).run().raw_hits}

        everyone = {"linked", "cleared", "never"}
        assert matches(("indices.parent", "house")) == {"linked"}
        assert matches(("indices.parent", "")) == {"cleared"}
        assert matches(("indices.parent", "house"), ("indices.parent", "")) == everyone
        assert matches(("parent/district", "Upper")) == {"linked"}
        assert matches(("owner_id", "")) == everyone
        assert matches(("owner_id", "other")) == {"never"}
        assert matches(("commcare_project", state.domain)) == everyone
        assert not matches(("commcare_project", "another-space"))
        assert matches(("case_id", "never"), ("case_id", "linked")) == {"never", "linked"}
        # A simple case ID field contributes an explicit comparison. An empty
        # starting answer tests doc_id for a missing value. Clearing that
        # answer removes the comparison (comparison.py::_create_system_query).
        assert matches(("_xpath_query", '@case_id = ""')) == set()
        assert matches(("_xpath_query", "match-all()")) == everyone
        assert matches(("_xpath_query", '@case_id = "linked"')) == {"linked"}
        assert matches(("status", "")) == {"never"}
        assert matches(("status", "booked"), ("status", "")) == {"cleared", "never"}
        assert matches(("name", "Linked")) == {"linked"}
        assert matches(("meds", "")) == {"cleared", "never"}
        assert matches(("_xpath_query", "meds = unwrap-list('[\"\"]')")) == {"cleared"}


def test_hq_matches_similar_words_and_status_on_the_parent_path(hq):
    import hashlib

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.case_search.exceptions import CaseFilterError
    from corehq.apps.case_search.models import CaseSearchConfig
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    configuration = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(configuration) as (state, _):
        with hq_redis.shared(None), state.committing():
            with state.operation("related lookup matching", hashlib.sha256(b"related lookup matching").digest()):
                blocks = [
                    CaseBlock(case_id=parent, create=True, case_type="household", case_name=name or parent,
                              owner_id="worker", update={"district": name} if name is not None else {}, close=closed)
                    for parent, name, closed in [("open-parent", "Upper", False), ("closed-parent", "Low", True),
                                                 ("blank-parent", None, False), ("empty-parent", "", False)]
                ] + [
                    CaseBlock(case_id=child, create=True, case_type="patient", case_name=child,
                              owner_id="worker", index={"parent": ("household", parent)})
                    for child, parent in [("open-child", "open-parent"), ("closed-child", "closed-parent"),
                                          ("blank-child", "blank-parent"), ("empty-child", "empty-parent")]
                ]
                submit_case_blocks([block.as_text() for block in blocks], state.domain,
                                   user_id="worker", device_id="proof")

        def matches(*pairs):
            return {hit["_id"] for hit in _built_search(state, pairs).run().raw_hits}

        assert matches(("parent/district", "Upper")) == {"open-child"}
        assert matches(("parent/district", "upper")) == set()
        config = CaseSearchConfig.objects.get(domain=state.domain)
        config.ignore_patterns.create(domain=state.domain, case_type="patient", case_property="parent/district",
                                      regex="skip")
        assert matches(("parent/district", "skip"), ("parent/district", "Upper")) == {"open-child", "empty-child"}
        assert matches(("parent/district", "skip")) == {"blank-child", "empty-child"}
        config.fuzzy_properties.create(domain=state.domain, case_type="patient", properties=["parent/district"])
        config.ignore_patterns.create(domain=state.domain, case_type="patient", case_property="parent/district",
                                      regex=".")
        assert matches(("parent/district", "up.per")) == {"open-child"}
        assert matches(("parent/district", "uppar")) == {"open-child"}
        assert matches(("parent/district", "up.per"), ("parent/district", "")) == {"open-child", "blank-child", "empty-child"}
        with pytest.raises(CaseFilterError, match="Fuzzy search is not supported with multiple values"):
            matches(("parent/district", "upper"), ("parent/district", "low"))
        assert matches(("parent/@status", "closed")) == {"closed-child"}
        for second in ("closed", "open"):
            assert matches(("parent/@status", "closed"), ("parent/@status", second)) == {"open-child", "blank-child", "empty-child"}


def test_legacy_search_date_uses_the_year_the_native_formatter_started(hq, tmp_path):
    """Use the date pattern HQ supplies and the Joda library on its pinned index."""
    import os
    from pathlib import Path
    import subprocess

    from corehq.pillows.core import DATE_FORMATS_ARR

    pattern, = [value for value in DATE_FORMATS_ARR if value.startswith("mm/dd/yy")]
    joda, = sorted((Path(os.environ["PROOF_ELASTICSEARCH"]) / "lib").glob("joda-time-*.jar"))
    source = tmp_path / "LegacySearchDate.java"
    source.write_text("""\
import org.joda.time.DateTime;
import org.joda.time.DateTimeUtils;
import org.joda.time.DateTimeZone;
import org.joda.time.format.DateTimeFormat;

class LegacySearchDate {
    public static void main(String[] args) {
        int year = Integer.parseInt(args[0]);
        DateTimeUtils.setCurrentMillisFixed(
            new DateTime(year, 12, 31, 0, 0, DateTimeZone.UTC).getMillis());
        DateTimeZone.setDefault(DateTimeZone.UTC);
        var formatter = DateTimeFormat.forPattern(args[1]).withZoneUTC();
        for (int i = 2; i < args.length; i++) {
            System.out.println(formatter.parseDateTime(args[i]));
        }
    }
}
""", encoding="utf-8")
    values = ["03/12/46 10:15:30", "59/12/45 10:15:30", "3/12/47 10:15:30",
              "03/12/+46 10:15:30", "03/12/046 10:15:30"]
    for start_year, expected_years in (
        (2026, ["1946", "2045", "1947", "0046", "0046"]),
        (2027, ["2046", "2045", "1947", "0046", "0046"]),
    ):
        observed = subprocess.run(
            ["java", "-cp", str(joda), str(source), str(start_year), pattern, *values],
            check=True, capture_output=True, text=True, timeout=20,
        )
        assert observed.stdout.splitlines() == [
            f"{date_year}-01-12T10:15:30.000Z" for date_year in expected_years
        ]


def test_destination_day_and_native_range_read_the_index_at_a_dst_boundary(hq):
    """On the short New York day, HQ's equality includes a piece of the
    following local day. Strict greater-than starts after the following
    midnight. The raw date range reads the indexed property's UTC calendar."""
    import hashlib
    from datetime import datetime

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks
    from time_machine import travel

    from proof.hq import redis as hq_redis
    from proof.hq.state import domain_document

    configuration = Configuration(case_search_enabled=True)
    with hq_check(configuration) as (state, _):
        bounds = {
            "before": "2024-03-10T04:59:59",
            "start": "2024-03-10T05:00:00",
            "next-midnight": "2024-03-11T04:00:00",
            "overlap": "2024-03-11T04:30:00",
            "end": "2024-03-11T05:00:00",
        }
        with hq_redis.shared(None), state.committing():
            with state.operation("New York date searches", hashlib.sha256(b"New York date searches").digest()):
                state.couch.seed({**domain_document(configuration), "default_timezone": "America/New_York"})
                blocks = [
                    CaseBlock(case_id=key, create=True, case_type="patient", case_name=key, owner_id="worker",
                              date_opened=datetime.fromisoformat(value), update={"visit": value + "Z"}).as_text()
                    for key, value in bounds.items()
                ]
                submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        def matches(key, value):
            return {hit["_id"] for hit in _built_search(state, [(key, value)]).run().raw_hits}

        equal = {"start", "next-midnight", "overlap"}
        assert matches("_xpath_query", "date_opened = '2024-03-10'") == equal
        assert matches("_xpath_query", "date_opened > '2024-03-10'") == {"overlap", "end"}
        assert matches("_xpath_query", "date_opened <= '2024-03-10'") == {"before", "start", "next-midnight"}
        with travel("2024-03-11T03:30:00Z", tick=False):
            assert matches("_xpath_query", "date_opened = today()") == equal
        assert matches("visit", "__range__2024-03-10__2024-03-10") == {"before", "start"}


def test_hq_orders_cases_against_native_compact_clocks_and_offsets(hq):
    from datetime import datetime

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.case_search.exceptions import CaseFilterError
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    opened = {
        "early": "2026-12-07T01:23:45.677Z",
        "threshold": "2026-12-07T01:23:45.678Z",
        "before-noon": "2026-12-07T11:59:59Z",
        "noon": "2026-12-07T12:00:00Z",
    }
    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("compact search clocks", b"clock bounds"):
            blocks = [CaseBlock(
                case_id=key, create=True, case_type="patient", case_name=key, owner_id="worker",
                date_opened=datetime.fromisoformat(value),
            ).as_text() for key, value in opened.items()]
            submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        def matches(bound):
            condition = f"date_opened >= '{bound}'"
            return {hit["_id"] for hit in _built_search(state, [("_xpath_query", condition)]).run().raw_hits}

        for spelling in ("01:23:45.678Z", "012345678Z", "01:23:47.178+000001500"):
            assert matches(f"2026-12-07T{spelling}") == {"threshold", "before-noon", "noon"}
        for spelling in ("12:00:00Z", "12Z", "12:00,0Z"):
            assert matches(f"2026-12-07T{spelling}") == {"noon"}
        for spelling in ("12.Z", "12:00,Z"):
            with pytest.raises(CaseFilterError, match="is not a correctly formatted date or datetime"):
                matches(f"2026-12-07T{spelling}")


def test_numeric_search_equality_reads_the_exact_stored_custom_property(hq):
    """Distinguish a literal number from a numeric range or a calendar day."""
    import hashlib
    import os
    from pathlib import Path

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis
    from proof.native.hq_support import write_evidence

    cases = {
        "untyped": "3",
        "padded": "003",
        "decimal": "3.0",
        "at-fraction": "3.50",
        "exact-fraction": "3.5",
        "over-fraction": "3.6",
        "four": "4",
        "epoch-day": "1970-01-04",
        "ordinary-day": "2024-03-10",
        "large-exact": "2147483648",
        "large-padded": "02147483648",
        "large-decimal": "2147483648.0",
        "large-exponent": "2.147483648E9",
        "negative-decimal": "-3.0",
        "plain-zero": "0",
        "float-zero": "0.0",
        "negative-float-zero": "-0.0",
        "float-notation-boundary": "1.0E7",
        "safe-integer-boundary-float": "9.007199254740992E15",
        "unsafe-integer": "9007199254740993",
        "wider-than-long-integer": "100000000000000000000",
        "wider-than-long-float": "1.0E20",
        "present-blank": "",
        "clock": "10:00:00.000",
        "clock-short": "10:00",
        "clock-zone": "10:00:00.000Z",
        "missing": None,
    }
    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        with hq_redis.shared(None), state.committing():
            label = "lexical equality of a stored custom date property"
            with state.operation(label, hashlib.sha256(label.encode()).digest()):
                blocks = [CaseBlock(
                    case_id=key, create=True, case_type="patient", case_name=key, owner_id="worker",
                    update={"dob": value} if value is not None else {},
                ).as_text() for key, value in cases.items()]
                submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        def match(expression):
            source = f'"{expression}"'
            datum = DefaultCaseSearchProperty(property="_xpath_query", defaultValue=source)
            offered, queries = _built_queries(state.domain, [datum])
            assert offered and len(queries) == 1
            values = [element.get("ref") for element in queries[0].iter("data")
                      if element.get("key") == "_xpath_query"]
            assert values == [source]
            query = _built_search(state, [("_xpath_query", values[0][1:-1])])
            return {"expression": expression, "matches": sorted(hit["_id"] for hit in query.run().raw_hits)}

        cases_seen = [match(expression) for expression in (
            "dob = 3", "dob = '3'", "dob = '003'", "dob = '3.0'", "dob = '1970-01-04'", "dob != 3",
            "dob > 3", "dob > 3.5", "dob >= 3.5",
            "dob = 3.5", "dob = 3.50", "dob = '3.50'", "dob != 3.5",
            "dob = 2147483648", "dob != 2147483648", "dob = 2147483648.0",
            """dob = unwrap-list('["003", "3.50"]')""", """dob = unwrap-list('["3", "3.5"]')""",
            """dob = unwrap-list('[""]')""", """dob = unwrap-list('["10:00:00.000"]')""",
            """dob = unwrap-list('["10:00", "10:00:00.000Z"]')""",
            "dob = '10:00:00.000'", "dob = '10:00'", "dob = '10:00:00.000Z'",
        )]
        large_spellings = {
            "dob = 3.0": "decimal",
            "dob = -3.0": "negative-decimal",
            "dob = 0": "plain-zero",
            "dob = 0.0": "float-zero",
            "dob = -0.0": "negative-float-zero",
            "dob = 10000000.0": "float-notation-boundary",
            "dob = 9007199254740991.6": "safe-integer-boundary-float",
            "dob = 9007199254740993": "unsafe-integer",
            "dob = 100000000000000000000": "wider-than-long-integer",
            "dob = 100000000000000000000.0": "wider-than-long-float",
        }
        large_seen = [match(expression) for expression in large_spellings]
        if out := os.environ.get("PROOF_OUT"):
            directory = Path(out, "hq")
            directory.mkdir(parents=True, exist_ok=True)
            write_evidence(directory, "numeric-custom-date-equality", {"results": cases_seen + large_seen})
        added_above_threshold = {
            "float-notation-boundary", "safe-integer-boundary-float", "unsafe-integer",
            "wider-than-long-integer", "wider-than-long-float",
        }
        below_four = {"at-fraction", "exact-fraction", "over-fraction"}
        at_least_four = {
            "four", "large-decimal", "large-exact", "large-exponent", "large-padded",
        } | added_above_threshold
        assert [case["matches"] for case in cases_seen] == [
            ["untyped"], ["untyped"], ["padded"], ["decimal"], ["epoch-day"],
            sorted(set(cases) - {"untyped"}),
            sorted(at_least_four | below_four),
            sorted(at_least_four | {"over-fraction"}),
            sorted(at_least_four | below_four),
            ["exact-fraction"], ["exact-fraction"], ["at-fraction"],
            sorted(set(cases) - {"exact-fraction"}),
            ["large-exact"], sorted(set(cases) - {"large-exact"}), ["large-exponent"],
            ["at-fraction", "padded"], ["exact-fraction", "untyped"],
            ["present-blank"], ["clock"], ["clock-short", "clock-zone"],
            ["clock"], ["clock-short"], ["clock-zone"],
        ]
        assert [case["matches"] for case in large_seen] == [[key] for key in large_spellings.values()]


def test_ordered_server_keys_choose_matches_after_excluding_named_owners(hq):
    """Run HQ's actual index and request parser. A string property can be
    sorted as text, a number or a date. The second datum breaks ties left by
    the first, and a single exclusion value can name two owners."""
    import hashlib

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.app_manager.models import DefaultCaseSearchProperty
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    cases = [
        ("none", "blue", "absent", "2024-06-12"),
        ("two-early", "blue", "2", "2024-01-03"),
        ("two-late", "blue", "2", "2024-09-03"),
        ("ten", "blue", "10", "2023-01-03"),
        ("excluded-a", "red", "1", "2024-01-01"),
        ("excluded-b", "gold", "3", "2024-01-02"),
    ]
    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        with hq_redis.shared(None), state.committing():
            with state.operation("sort and exclusion", hashlib.sha256(b"sort and exclusion").digest()):
                blocks = [CaseBlock(case_id=key, create=True, case_name=key, case_type="patient",
                                    owner_id=owner, update={"priority": value, "visit": date}).as_text()
                          for key, owner, value, date in cases]
                submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        def ordered(*controls):
            query = _built_search(state, controls)
            return [hit["_id"] for hit in query.run().raw_hits]

        exclude = ("commcare_blacklisted_owner_ids", "red gold")
        first = ("commcare_sort", "+priority:numeric")
        second = ("commcare_sort", "-visit:date")
        assert ordered(first, second, exclude) == ["none", "two-late", "two-early", "ten"]
        assert ordered(second, first, exclude) == ["two-late", "none", "two-early", "ten"]
        assert ordered(("commcare_sort", "+priority:exact,-visit:date"), exclude) == [
            "ten", "two-late", "two-early", "none",
        ]
        # HQ strips both leading signs before looking up the property, while
        # keeping the first sign's direction, even when the following sign
        # requests the opposite order.
        def build_order(text):
            value = f"'{text}'"
            held = DefaultCaseSearchProperty(property="commcare_sort", defaultValue=value)
            offered, queries = _built_queries(state.domain, [held])
            assert offered and len(queries) == 1
            refs = [datum.get("ref") for datum in queries[0].iter("data") if datum.get("key") == "commcare_sort"]
            assert refs == [value]
            return ("commcare_sort", refs[0][1:-1])

        for spelling, canonical in [
            ("++priority:exact,-visit:date", "+priority:exact,-visit:date"),
            ("+-priority:exact,-visit:date", "+priority:exact,-visit:date"),
            ("-+priority:exact,-visit:date", "-priority:exact,-visit:date"),
        ]:
            assert ordered(build_order(spelling), exclude) == ordered(build_order(canonical), exclude)
        assert set(ordered(first, second)) == {case[0] for case in cases}


def test_mixed_search_keeps_only_its_requested_paths_and_searchable_child_types(hq):
    """Run HQ's form-encoded request, search index and related-case reader against
    real submissions. A closed supporting parent supplies the sibling detail's
    terminal. A child can join the fixture independently of the tab's visibility."""
    import hashlib

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.app_manager.models import Application, CaseSearchProperty, DetailColumn, DetailTab, Module
    from corehq.apps.case_search.const import IS_RELATED_CASE
    from corehq.apps.case_search.utils import _get_helper, get_unconfigured_endpoint_results
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("mixed search", hashlib.sha256(b"mixed search").digest()):
            app = Application.new_app(state.domain, "Outreach")
            for record_type, tab_type in [("household", "visit"), ("referral", "task"), ("patient", "ignored")]:
                menu = app.add_module(Module.new_module(record_type, "en"))
                menu.case_type = record_type
                if tab_type != "ignored":
                    menu.search_config.properties = [CaseSearchProperty(name="note", label={"en": "Note"})]
                menu.case_details.short.columns = [DetailColumn(header={"en": "Name"}, model="case", field="name", format="plain")]
                if record_type == "household":
                    menu.case_details.short.columns[0].field = "parent/parent/name"
                menu.case_details.long.columns = [DetailColumn(header={"en": "Name"}, model="case", field="name", format="plain")]
                menu.case_details.long.tabs = [DetailTab(starting_index=0, has_nodeset=True, nodeset_case_type=tab_type,
                                                        nodeset="instance('casedb')/casedb/case", relevant="false()")]
            app.save()
            blocks = []
            for case_id, kind, parent, target_type in [
                ("terminal", "region", None, None), ("middle", "group", "terminal", "region"),
                ("dynamic", "care", "middle", "group"), ("patient", "patient", None, None),
                ("home", "household", None, None), ("referral", "referral", None, None),
                ("visit", "visit", "dynamic", "care"), ("task", "task", "home", "household"),
                ("ignored", "ignored", "patient", "patient"),
            ]:
                blocks.append(CaseBlock(case_id=case_id, create=True, case_type=kind, case_name=case_id, owner_id="another-worker",
                                        index={"parent": (target_type, parent)} if parent else {},
                                        update={"care_record": "dynamic"} if case_id == "patient" else {}))
            blocks.extend([
                CaseBlock(case_id="extension-host", create=True, case_type="care", case_name="Extension host", owner_id="another-worker"),
                CaseBlock(case_id="extension-seed", create=True, case_type="care", case_name="Explicit extension", owner_id="another-worker",
                          index={"host": ("care", "extension-host", "extension")}),
                CaseBlock(case_id="extension-leaf", create=True, case_type="care", case_name="Nested extension", owner_id="another-worker",
                          index={"host": ("care", "extension-seed", "extension")}),
                CaseBlock(case_id="referral", update={"care_record": "extension-seed"}),
            ])
            blocks.extend(CaseBlock(case_id=case_id, close=True) for case_id in [
                "dynamic", "middle", "terminal", "visit", "task", "extension-seed",
            ])
            submit_case_blocks([block.as_text() for block in blocks], state.domain, user_id="worker", device_id="proof")

        def returned(*include):
            pairs = [("case_type", kind) for kind in ["patient", "household", "referral"]]
            pairs.append(("x_commcare_custom_related_case_property", "care_record"))
            pairs.extend(("x_commcare_include_all_related_cases", value) for value in include)
            request = operations.search_request_config(state, app._id, pairs)
            results = get_unconfigured_endpoint_results(_get_helper(None, state.domain, request.case_types, None), request, app._id)
            return {case.case_id: (case.case_json.get(IS_RELATED_CASE), case.closed) for case in results}

        details = returned()
        assert {case_id for case_id, (tag, _) in details.items() if not tag} == {"patient", "home", "referral"}
        assert {case_id for case_id, value in details.items() if value == ("true", True)} == {
            "dynamic", "extension-seed", "terminal", "task", "visit"
        }
        assert {"middle", "ignored", "extension-host", "extension-leaf"}.isdisjoint(details)
        assert returned("") == details
        # HQ tests truthiness after unwrapping only a singleton. It preserves
        # the separate choices of a dedicated setting and ordered defaults.
        for values in [("false",), ("", ""), ("true", "")]:
            hierarchy = returned(*values)
            assert hierarchy["ignored"][0] == "true"
            # The explicitly fetched record is a hierarchy root even though
            # it is closed. Its closed parent and grandparent are still tagged.
            assert hierarchy["dynamic"] == ("true", True)
            assert hierarchy["middle"] == ("true", True)
            assert hierarchy["terminal"] == ("true", True)
            assert hierarchy["extension-host"] == ("true", False)
            assert hierarchy["extension-seed"] == ("true", True)
            assert hierarchy["extension-leaf"] == ("true", False)

def test_hq_restores_the_exact_submitted_decimal_and_a_present_empty_child(hq):
    from lxml.etree import Element

    from casexml.apps.case.mock import CaseBlock
    from casexml.apps.case.xml.generator import V2CaseXMLGenerator
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from proof.hq import redis as hq_redis

    with hq_check(Configuration()) as (state, _):
        with hq_redis.shared(None), state.committing(), state.operation("restore submitted properties", b"case leaves"):
            create = CaseBlock(case_id="case", create=True, case_type="patient", case_name="Patient",
                               update={"seen_at": "2026-04-17T18:00:00.000000Z"})
            update = CaseBlock(case_id="case", update={"weight": "21", "seen_at": ""})
            for block in (create, update):
                submit_case_blocks([block.as_text()], state.domain, user_id="worker", device_id="proof")
            case = CommCareCase.objects.get_case("case", state.domain)
            assert case.case_json["weight"] == "21" and case.case_json["seen_at"] == ""
            restored = Element("update")
            V2CaseXMLGenerator(case).add_custom_properties(restored)
            assert restored.findtext("weight") == "21"
            assert restored.findtext("seen_at") == ""


def test_raw_prompts_and_sorts_use_all_indexed_entries_but_primary_result_uses_headers(hq):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.es.case_search import case_search_adapter, wrap_case_search_hit
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase
    from proof.hq import redis as hq_redis

    configuration = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(configuration) as (state, _), hq_redis.shared(None), state.committing():
        names = {"alpha": "Zulu", "middle": "Middle", "blank": "Ordinary"}
        with state.operation("case header and index shadow", b""):
            submit_case_blocks([
                CaseBlock(case_id=key, create=True, case_type="patient", case_name=name, owner_id="worker").as_text()
                for key, name in names.items()
            ], state.domain, user_id="worker", device_id="proof")
        with state.operation("index legacy values with identical metadata keys", b""):
            cases = {key: CommCareCase.objects.get_case(key, state.domain) for key in names}
            cases["alpha"].case_json.update({
                "name": "Alpha", "case_name": "2026-04-07", "external_id": "9", "stops": "red blue",
            })
            cases["middle"].external_id = "5"
            cases["blank"].external_id = "2"
            cases["blank"].case_json["name"] = ""
            case_search_adapter.bulk_index(list(cases.values()), refresh=True)

        def matches(*pairs):
            return [hit["_id"] for hit in _built_search(state, pairs).run().raw_hits]

        assert matches(("name", "Alpha")) == ["alpha"]
        assert not matches(("_xpath_query", "name = 'Alpha'"))
        assert matches(("name", "")) == ["blank"]
        assert matches(("name", ""), ("name", "")) == ["blank"]
        assert set(matches(("name", ""), ("name", "Alpha"))) == {"alpha", "blank"}
        assert matches(("case_name", "__range__2026-04-07__2026-04-07")) == ["alpha"]
        assert matches(("stops", "red blue")) == ["alpha"]
        assert matches(("commcare_sort", "+name:exact")) == ["blank", "alpha", "middle"]
        assert matches(("commcare_sort", "-name:exact")) == ["alpha", "blank", "middle"]
        assert matches(("commcare_sort", "-external_id:numeric")) == ["alpha", "middle", "blank"]
        [primary_hit] = _built_search(state, [("name", "Alpha")]).run().raw_hits
        primary = wrap_case_search_hit(primary_hit)
        assert primary.name == "Zulu"
        assert "name" not in primary.case_json and "case_name" not in primary.case_json
        assert primary.case_json["stops"] == "red blue"


def test_hq_follows_a_related_record_property_by_its_saved_name_and_refuses_it_sent_twice(hq):
    """HQ reads the related record property from the request (``case_search/models.py::CaseSearchRequestConfig``)
    and follows the ID each match saved under that exact name among its own saved properties
    (``utils.py::get_expanded_case_results``, ``get_case_property(..., dynamic_only=True)``), only for a nonempty
    value (``get_and_tag_related_cases``). Two values of the key, which two default filters always send since Core
    sends a blank value too (``ValueQueryData.getValues``), are refused before any search. The plausible failure:
    HQ reading the record's own name or ID as a saved property, or taking the first of two values."""
    import hashlib

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.case_search.exceptions import CaseSearchUserError
    from corehq.apps.case_search.utils import _get_helper, get_expanded_case_results
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    key = "x_commcare_custom_related_case_property"
    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        with hq_redis.shared(None), state.committing():
            with state.operation("related record names", hashlib.sha256(b"related record names").digest()):
                blocks = [
                    CaseBlock(case_id="supporting", create=True, case_name="supporting", case_type="support_record",
                              owner_id="worker").as_text(),
                    # The match's name and saved properties under three spellings all hold the supporting ID.
                    CaseBlock(case_id="primary", create=True, case_name="supporting", case_type="patient",
                              owner_id="worker", external_id="supporting",
                              update={"care_record": "supporting", "date-opened": "supporting"}).as_text(),
                ]
                submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        helper = _get_helper(None, state.domain, ["patient"], None)
        matches = [helper.wrap_case(hit) for hit in _built_search(state, []).run().hits]
        assert [case.case_id for case in matches] == ["primary"]

        def followed(*values):
            config = operations.search_request_config(
                state, "search-app", [("case_type", "patient"), *((key, value) for value in values)],
            )
            name = config.custom_related_case_property
            return sorted(case.case_id for case in get_expanded_case_results(helper, name, matches)) if name else []

        assert followed("care_record") == ["supporting"]
        assert followed("date-opened") == ["supporting"]
        for unsaved in ("name", "external_id", "case_name", "", " ", "5"):
            assert followed(unsaved) == [], unsaved
        for pair in (("care_record", "care_record"), ("care_record", ""), ("", "")):
            with pytest.raises(CaseSearchUserError, match="custom_related_case_property must be a string"):
                followed(*pair)


def test_hq_matches_the_records_own_detail_under_a_bare_at_key(hq):
    """HQ's search index keeps a record's ID, type, owner and status beside its properties under ``@`` keys
    (``case_search/const.py::INDEXED_METADATA_BY_KEY``, ``pillows/case_search.py``), and a request key holding no
    ``/`` is matched as a property (``utils.py::CaseSearchQueryBuilder._get_query``, ``case_property_query``), so a
    Search field named ``@case_id``, ``@case_type``, ``@owner_id`` or ``@status`` matches that detail of the searched
    record, which Nova holds as the field's literal key. The plausible failure: HQ keeping no such key beside the
    properties, so the field would match nothing."""
    import hashlib

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        with hq_redis.shared(None), state.committing():
            with state.operation("record detail keys", hashlib.sha256(b"record detail keys").digest()):
                blocks = [
                    CaseBlock(case_id=case_id, create=True, case_name=case_id, case_type="patient",
                              owner_id="worker").as_text()
                    for case_id in ("first", "second")
                ]
                submit_case_blocks(blocks, state.domain, user_id="worker", device_id="proof")

        def found(key, value):
            return sorted(hit["_id"] for hit in _built_search(state, ((key, value),)).run().raw_hits)

        assert found("@case_id", "second") == ["second"]
        assert found("@case_type", "patient") == ["first", "second"]
        assert found("@owner_id", "worker") == ["first", "second"]
        assert found("@status", "open") == ["first", "second"]
        for key, other in (("@case_id", "unknown"), ("@owner_id", "another-owner"), ("@status", "closed")):
            assert found(key, other) == [], key


@pytest.mark.parametrize(
    "key", ["parent//village", "/village", "parent/village + 1", "(parent/village or x)", "parent/village < 5",
            "parent/siteÀ", 'subcase-exists("parent", parent/age > 1)', 'subcase-count("parent", parent/age > 1) > 2'],
    ids=["descendant-step", "absolute-path", "sum", "grouped-alternative", "ordering", "unlexed-letter",
         "related-records-exist", "compared-count"],
)
def test_hq_refuses_any_answer_to_a_related_key_its_search_cannot_read(hq, key):
    """HQ compiles ``<key> = "<answer>"`` for a request key holding ``/`` (``utils.py::CaseSearchQueryBuilder._get_query``,
    ``SearchCriteria.is_ancestor_query``) and, for a key it reads as no related property, raises the error its search
    view answers with 400 (``filter_dsl.py::build_filter_from_xpath``, ``comparison.py::property_comparison_query``;
    ``ota/views.py::app_aware_search``), whatever the answer. A Date Range answer alone reaches the range matcher by
    the literal key (``_get_daterange_query``); a blank beside it compiles ``<key> = ""`` and raises the same way
    (``_get_case_property_or_missing_query``). The lane's classifier names each such key. The plausible failures: HQ
    reading the key's last step as a property anyway, or leaving the key out, so the field would search."""
    from corehq.apps.case_search.exceptions import CaseFilterError

    from proof.checks.manifest_value_classes import (
        _key_counts_related_records,
        _key_joins_conditions,
        _reads_related_request_path,
    )

    assert not _reads_related_request_path(key) and not _key_joins_conditions(key)
    assert not _key_counts_related_records(key)
    ranged = "__range__2025-01-01__2025-01-31"
    configuration = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(configuration) as (state, _):
        # The controls: a path HQ reads, and the range alone under this key.
        _built_search(state, (("parent/village", "north"),))
        _built_search(state, ((key, ranged),))
        for answers in (("north",), ("North clinic",), ("", ranged)):
            with pytest.raises(CaseFilterError):
                _built_search(state, tuple((key, answer) for answer in answers))


def test_hq_compiles_a_related_key_joining_conditions_as_a_query_of_its_own(hq):
    """A key holding ``/`` that joins conditions with ``and`` or ``or`` is the top of the query HQ compiles from
    ``<key> = "<answer>"``, the answer completing only its last condition, so HQ searches by it rather than raising.
    Nova keeps this class held-new. The plausible failure: HQ raising for it, which would make it a refusal."""
    from proof.checks.manifest_value_classes import _key_joins_conditions

    configuration = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(configuration) as (state, _):
        for key in ("parent/visits > 5 or village", "parent/visits < 5 and village"):
            assert _key_joins_conditions(key)
            _built_search(state, ((key, "north"),))


def test_hq_compiles_a_related_key_counting_related_records_against_its_answer(hq):
    """A key holding ``/`` that is one ``subcase-count`` call is the left side of the query HQ compiles from
    ``<key> = "<answer>"`` (``utils.py::CaseSearchQueryBuilder._get_query``), which HQ compiles as a count of related
    records before any property comparison (``filter_dsl.py::build_filter_from_ast``, ``_is_subcase_count``): a whole
    number answer searches, and any other answer raises (``subcase_functions.py::_extract_subcase_query_parts``:
    ``int(case_count)``). Nova keeps this class held-new. The plausible failures: HQ raising for every answer, which
    would make it a refusal, or searching by any answer."""
    from corehq.apps.case_search.exceptions import CaseFilterError

    from proof.checks.manifest_value_classes import _key_counts_related_records

    configuration = Configuration(case_search_enabled=True, flags=frozenset({"CASE_SEARCH_RELATED_LOOKUPS"}))
    with hq_check(configuration) as (state, _):
        for key in ('subcase-count("parent", parent/age > 1)', '(subcase-count("parent", parent/age > 1))'):
            assert _key_counts_related_records(key)
            for count in ("3", "0"):
                _built_search(state, ((key, count),))
            for answer in ("north", "2.5"):
                with pytest.raises(CaseFilterError):
                    _built_search(state, ((key, answer),))
