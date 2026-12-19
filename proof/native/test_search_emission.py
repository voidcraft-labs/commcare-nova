"""HQ's entries and remote requests for Nova's search, prompt, CSQL, quote, link and composition corpora equal Nova's.

Contract: for every scenario of the seven corpora, every ``<entry>`` and
``<remote-request>`` HQ's suite contributors build equals Nova's, compared
whole (every attribute, leaf text and child, in order), with known XPath
carriers compared as HQ's parser's complete expression trees. An unprompted,
unfiltered search (``automatic``) sends the same ``match-all()`` ``_xpath_query`` on both
paths, so it is compared whole. The family's Core class then runs both paths
(``SearchRuntimeTest``, ``SearchPromptRuntimeTest``,
``CsqlFunctionRuntimeTest``, ``CsqlQuoteRuntimeTest``,
``StaticQuoteRuntimeTest``, ``FormLinkRuntimeTest``,
``CsqlCompositionRuntimeTest``). The plausible failures:
a query, prompt, claim or stack frame HQ builds differently, and a scenario
missing from a corpus.
"""

import json

import pytest
from lxml import etree

from proof.native.hq_support import hq_commit, parse_xml_xpaths, sha256, shape, write_evidence

FAMILIES = ("search", "prompt", "function", "quote", "static-quote", "form-link", "csql")
CORPORA = {
    "search": {
        "inline",
        "browse",
        "multiple",
        "parent",
        "named-parent",
        "mixed-records",
        "grouped-prompts",
        "remote-grouped-prompts",
        "remote-address-picker",
        "registration-link",
        "hidden-link",
        "automatic",
        "hidden",
        "advanced",
        "remote",
        "remote-multiple",
        "remote-defaults",
    },
    "prompt": {"prompt-checkboxes", "prompt-widgets", "prompt-guards", "prompt-dataflow", "prompt-periods", "prompt-period-fallback", "prompt-period-spellings", "prompt-period-held", "prompt-worker-place"},
    "function": {"nested-lookup", "function-arguments"},
    "quote": {"runtime-quotes"},
    "static-quote": {"static-quotes"},
    "form-link": {
        "else",
        "module",
        "home",
        "previous",
        "unconditional",
        "overlap",
        "manual",
        "chain",
        "this-form",
        "carried-held",
    },
    "csql": {
        "datetime-equality",
        "closed-on",
        "case-types",
        "epoch-days",
        "value-list",
        "runtime-selected",
        "distance-units",
        "runtime-choice",
        "chosen-case",
        "chosen-blank",
        "worker-day",
        "worker-values",
    },
}


def compare_entries(local, native, scenario, parsed):
    for tag in ["entry", "remote-request"]:
        assert [shape(e, parsed) for e in local.findall(tag)] == [shape(e, parsed) for e in native.findall(tag)], (
            scenario,
            tag,
        )


@pytest.mark.parametrize("family", sorted(CORPORA))
def test_hq_entries_and_remote_requests_equal_novas(native, family):
    result = native.step(family)
    assert set(result["sources"]) == CORPORA[family]
    suites = [
        (record, etree.fromstring(record["local"]), etree.fromstring(record["native"])) for record in result["records"]
    ]
    parsed = parse_xml_xpaths(
        *(
            element
            for _, local, hq in suites
            for root in (local, hq)
            for tag in ("entry", "remote-request")
            for element in root.findall(tag)
        )
    )
    scenarios = []
    for record, local, hq in suites:
        compare_entries(local, hq, record["scenario"], parsed)
        scenarios.append(
            {
                "scenario": record["scenario"],
                "sourceSha256": record["sourceSha256"],
                "suiteSha256": sha256(record["local"]),
                "nativeSuiteSha256": sha256(record["native"]),
            }
        )
    write_evidence(
        native.family(family),
        "search-emission",
        {
            "hqCommit": hq_commit(),
            "scenarios": scenarios,
            "limits": "Native HQ Application import and detail/entry/menu contributors, remote request/workflow/"
            "instance post-processing. Complete entry and remote-request trees compared, retaining leaf text and "
            "child order, comparing known XPath carriers through HQ's parser. Build version and URL origin from the "
            "check's configuration; no resource install, full HQ build or network. Advanced Search on; every other "
            "flag off.",
        },
    )


def test_formplayer_compares_the_modified_time_its_search_instance_holds(native, core_runner, formplayer_runner):
    """The released Results column compares with 06:59 UTC on September 30.

    Even October 1 fails that instant comparison when the index has lost
    the clock. Treating its day as midnight would take the other branch.
    """
    from proof.formplayer import apps
    from proof.formplayer.hq import serve
    from proof.formplayer.walk import screen_kind
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.hq.configuration import Configuration
    from proof.hq.conftest import nova_shaped_upload
    from proof.observe.casedata import CaseDatabase, CaseRecord, USER_ID, USERNAME

    stamps = {
        "early": "2026-09-30T06:57:00.000000Z",
        "late": "2026-09-30T07:57:00.000000Z",
        "tomorrow": "2026-10-01T07:57:00.000000Z",
    }
    database = CaseDatabase(USER_ID, USERNAME, (), tuple(
        CaseRecord(key, "patient", key, USER_ID, stamp, stamp, None, (("first_name", "Ada"),))
        for key, stamp in stamps.items()
    ))
    configuration = Configuration(
        flags={"CUSTOM_PROPERTIES", "CASE_SEARCH_ADVANCED", "SYNC_SEARCH_CASE_CLAIM"},
        privileges={"CLOUDCARE"}, case_search_enabled=True,
    )
    exports = native.family("search")
    observed = {}
    with hq_check(configuration) as (unit, _):
        for mode in ("unindexed", "indexed"):
            body = json.loads((exports / "result-clocks" / f"{mode}.json").read_bytes())
            app_id, _ = operations.publish(unit, [nova_shaped_upload(body, mode)])
            with (
                serve(unit, None, app_id, runner=formplayer_runner, label=mode, database=database) as served,
                served.run(mode),
            ):
                web = apps.web(formplayer_runner, served)
                opening = web.navigate(["0"])
                assert screen_kind(opening) == "query", opening
                query = {opening["queryKey"]: {"inputs": {"first_name": "Ada"}, "execute": True}}
                results = web.navigate(["0"], query_data=query)
                write_evidence(exports, f"result-clocks-{mode}", results)
                assert screen_kind(results) == "entities", results
                assert results["headers"] == ["Name", "Ordinary", "Modified", "Window", "Search equality"], results
                assert len(results["entities"]) == len(stamps), results
                observed[mode] = {row["id"]: row["data"][1:] for row in results["entities"]}
                assert not served.hq.failures(), served.hq.failures()
    assert observed["unindexed"] == {
        "early": ["same", stamps["early"], "9", "same"],
        "late": ["same", stamps["late"], "after", "same"],
        "tomorrow": ["same", stamps["tomorrow"], "after", "same"],
    }
    assert observed["indexed"] == {
        key: ["same", stamp[:10], "9", "different"] for key, stamp in stamps.items()
    }


def test_hq_build_requires_every_search_field_to_belong_to_a_heading(hq):
    from corehq.apps.app_manager.helpers.validators import ModuleBaseValidator
    from corehq.apps.app_manager.models import Application, CaseSearchProperty, Module

    from proof.hq.check import hq_check
    from proof.hq.configuration import Configuration

    with hq_check(Configuration(case_search_enabled=True)) as (state, _):
        app = Application.new_app(state.domain, "Outreach")
        menu = app.add_module(Module.new_module("Clients", "en"))
        menu.case_type = "patient"
        key = "group_header_0"
        menu.search_config.properties = [
            CaseSearchProperty(name=key, label={"en": "Identity"}, group_key=key, is_group=True),
            CaseSearchProperty(name="village", label={"en": "Village"}, group_key=key),
            CaseSearchProperty(name="region", label={"en": "Region"}, group_key=key),
        ]
        validator = ModuleBaseValidator(menu)
        assert list(validator.validate_search_config()) == []

        menu.search_config.properties[2].group_key = None
        assert [(error["type"], error["property"]) for error in validator.validate_search_config()] == [
            ("invalid grouping from ungrouped search property", "region"),
        ]
