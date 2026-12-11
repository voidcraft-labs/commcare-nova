"""HQ's case search finds, over cases HQ's own receiver saved, exactly the cases each csql scenario means.

Contract: for each scenario of the ``csql`` family
(``lib/commcare/__tests__/csqlCompositionFixture.ts``), its cases are saved
through HQ's receiver (``hqcase/utils.py::submit_case_blocks``), so every
stored date and time is HQ's own spelling, and HQ's case search pillow
indexes them into the unit's Elasticsearch. Each sending's queries, as Core
builds them from the scenario's searches in the sending's session
(``CsqlCompositionRuntimeTest``, both suites, in each of its zones), are then
sent through HQ's own search (``case_search/utils.py::CaseSearchQueryBuilder``
over ``extract_search_request_config``, the path a worker's search takes
after Formplayer posts it) for the case types the sending asks for (its
``case_type`` data, the module's own type, as Core sends it), and the ids it
finds are held to the fixture's.
Every query runs under each of ``CONFIGURATIONS``: without
``CASE_SEARCH_RELATED_LOOKUPS``, where a search the fixture marks
``relatedLookups`` is refused and every other must still find its ids (the
flag-free ancestor case id among them); with the flag; and with
the project's ``default_timezone`` set to a zone none of the device zones
shares, which no search may read (the worker's ``today()`` is the device's
date). Where a scenario's searches measure distance, its
project space is configured as Nova's publish steps ask a person to
configure it: each property they name (``gpsProperties``, from
``lib/commcare/distanceSearches.ts::distanceSearchProperties``) has the GPS
data type in HQ's data dictionary, set through the view its editor saves with
(``data_dictionary/views.py::update_case_property``) in a project space with
the ``DATA_DICTIONARY`` and ``DATA_DICT_TYPES`` privileges, before the cases
are saved. HQ's search measures distance only on such a property, or on the
project's case location property (``pillows/case_search.py::_add_smart_types``,
``data_dictionary/util.py::get_gps_properties``,
``geospatial/utils.py::get_geo_case_property``). The plausible failures: a comparison HQ answers as text
where Nova means an instant, a raw term HQ's index refuses, a value HQ reads
in its own day or zone, a query that needs a flag Nova did not ask for, and a
query HQ compiles and then finds a different set of cases with.

``datetime-equality`` (finding 75) also keeps the gate the
emitter's closed instant range was cleared by: the range itself, written here
by hand in each spelling it may carry (``PROBES``), held to what a reading of
HQ's range query predicts. Every query's answer is recorded
(``csql-payload.evidence.json`` beside the family's artifacts, and a table in
the log), so a disagreement shows what HQ found.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone

from proof.native.families import ZONED_CLASSES
from proof.native.hq_support import hq_commit, native_check, sha256, write_evidence

FAMILIES = ("csql",)
DOMAIN = "nova-csql-evidence"
OWNER = "csql-owner"
CORE_CLASS = "CsqlCompositionRuntimeTest"
ZONE_LABELS = tuple(zone.label for zone in ZONED_CLASSES[CORE_CLASS])
# A project zone no device zone shares (UTC, Kiritimati, New York): HQ reads
# it for its own ``today()`` and a system date's day, so a search that reads
# neither finds the same cases under it.
PROJECT_ZONE = "Asia/Kolkata"
ADVANCED = "CASE_SEARCH_ADVANCED"
# What a project space needs for its data dictionary to type a property GPS: the data dictionary itself, which
# its case search pillow reads only with this privilege (``pillows/case_search.py::_add_smart_types``), and data
# types, which its editor's save keeps only with the second (``data_dictionary/views.py::update_case_property``).
GPS_PRIVILEGES = ("DATA_DICTIONARY", "DATA_DICT_TYPES")
RELATED = "CASE_SEARCH_RELATED_LOOKUPS"
# (name, flags, the project's default_timezone or None for HQ's UTC default).
# Advanced search is on in each, as for every search family: HQ's search
# reads ``_xpath_query`` only under it (``utils.py::_require_case_search_advanced``).
CONFIGURATIONS = (
    ("related-lookups-off", frozenset({ADVANCED}), None),
    ("related-lookups-on", frozenset({ADVANCED, RELATED}), None),
    ("project-zone", frozenset({ADVANCED}), PROJECT_ZONE),
)

# The query Nova emits for a datetime equality is the closed range, and HQ's search over every emitted query must
# find the fixture's expected ids. Recorded in the evidence.
EMITTER_WRITES_RANGES = True

# --- datetime-equality ---------------------------------------------------------

AT_INSTANT = ["csql-visit-plus-0530", "csql-visit-minus-05", "csql-visit-zulu"]
OTHER = "csql-visit-other"
UNSEEN = "csql-visit-unseen"
OPENED = "csql-visit-opened"
NOT_AT_INSTANT = [OTHER, UNSEEN, OPENED]
ERROR = "error"
# HQ's stored spelling of 2026-01-02 04:30 UTC, whatever spelling was
# submitted (``form_processor/utils/xform.py::adjust_datetimes``).
STORED_INSTANT = "2026-01-02T04:30:00.000000Z"

def _eq(field, value):
    return f"({field} >= {value} and {field} <= {value})"


def _quoted(value):
    return f"'{value}'"


def _runtime(value):
    # The runtime value as Nova's emitter sends it today: HQ's ``datetime()``
    # over the answer (``value_functions.py::datetime_``).
    return f'datetime("{value}")'


# Each spelling of 2026-01-02 04:30 UTC a range bound may carry.
SEEN_SPELLINGS = {
    "naive": _quoted("2026-01-02T04:30:00"),
    "zulu": _quoted("2026-01-02T04:30:00Z"),
    "plus-05": _quoted("2026-01-02T09:30:00.000+05"),
    "plus-0530": _quoted("2026-01-02T10:00:00+05:30"),
    "minute": _quoted("2026-01-02T04:30"),
    "minute-plus-0530": _quoted("2026-01-02T10:00+05:30"),
    "millisecond-zulu": _quoted("2026-01-02T04:30:00.000Z"),
    "millisecond-naive": _quoted("2026-01-02T04:30:00.000"),
    "stored": _quoted(STORED_INSTANT),
    "runtime-plus-05": _runtime("2026-01-02T09:30:00.000+05"),
    "runtime-zulu": _runtime("2026-01-02T04:30:00.000Z"),
}
# A millisecond later: the range names one millisecond, so it finds none.
SEEN_MISSES = {
    "millisecond-later-zulu": _quoted("2026-01-02T04:30:00.001Z"),
    "millisecond-later-plus-05": _quoted("2026-01-02T09:30:00.001+05"),
}
# The same, for 2026-01-02 09:30 UTC, when the visit was opened and last modified.
OPENED_SPELLINGS = {
    "minute": _quoted("2026-01-02T09:30"),
    "zulu": _quoted("2026-01-02T09:30:00Z"),
    "plus-05": _quoted("2026-01-02T14:30:00.000+05"),
    "millisecond-zulu": _quoted("2026-01-02T09:30:00.000Z"),
}
OPENED_MISSES = {"millisecond-later-zulu": _quoted("2026-01-02T09:30:00.001Z")}


def _datetime_equality_probes():
    """The closed ranges the emitter writes, by hand, with what a reading of HQ's range query predicts each finds."""
    probes = []
    for name, value in SEEN_SPELLINGS.items():
        probes.append((f"eq/seen/{name}", _eq("seen", value), AT_INSTANT))
    for name, value in SEEN_MISSES.items():
        probes.append((f"eq/seen/{name}", _eq("seen", value), []))
    for name in ("naive", "plus-05", "minute", "runtime-zulu"):
        probes.append((f"neq/seen/{name}", f"not{_eq('seen', SEEN_SPELLINGS[name])}", NOT_AT_INSTANT))
    others = {
        "naive": _quoted("2026-01-02T05:30:00"),
        "plus-05": _quoted("2026-01-02T11:00:00.000+05:30"),
        "minute": _quoted("2026-01-02T05:30"),
    }
    for name, other in others.items():
        query = f"({_eq('seen', SEEN_SPELLINGS[name])} or {_eq('seen', other)})"
        probes.append((f"in/seen/{name}", query, [*AT_INSTANT, OTHER]))
    for field in ("date_opened", "last_modified"):
        for name, value in OPENED_SPELLINGS.items():
            probes.append((f"eq/{field}/{name}", _eq(field, value), [OPENED]))
        for name, value in OPENED_MISSES.items():
            probes.append((f"eq/{field}/{name}", _eq(field, value), []))
        probes.append(
            (f"neq/{field}/minute", f"not{_eq(field, OPENED_SPELLINGS['minute'])}", [*AT_INSTANT, OTHER, UNSEEN])
        )
    return probes


PROBES = {"datetime-equality": _datetime_equality_probes()}
# The stored spelling of each case's ``seen``, as the planning run observed it.
STORED = {"datetime-equality": {case: STORED_INSTANT for case in AT_INSTANT}}


# --- HQ ----------------------------------------------------------------------------


def _utc(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(timezone.utc).replace(tzinfo=None)


def _project_zone(state, zone):
    """The project's ``default_timezone``, set as its settings page saves it."""
    from corehq.apps.domain.models import Domain
    from corehq.util.timezones.utils import get_timezone_for_domain

    label = f"csql project zone {zone}"
    with state.operation(label, hashlib.sha256(label.encode()).digest()):
        project = Domain.get_by_name(state.domain)
        project.default_timezone = zone
        project.save()
    read = get_timezone_for_domain(state.domain).zone
    assert read == zone, f"HQ reads the project's zone as {read!r} after it was set to {zone!r}"


def _type_gps(state, scenario):
    """Each property the scenario's searches measure distance on, typed GPS in HQ's data dictionary as a person
    types it there: through the view the data dictionary editor saves with."""
    from corehq.apps.data_dictionary.util import get_gps_properties

    from proof.hq import redis as hq_redis
    from proof.hq.operations import session_post

    properties = scenario["gpsProperties"]
    if not properties:
        return
    label = f"csql {scenario['id']} gps properties"
    sent = [{"caseType": entry["caseType"], "name": entry["property"], "data_type": "gps"} for entry in properties]
    # The save takes HQ's Redis lock on each property (``models.py::CaseProperty.get_or_create``).
    with hq_redis.shared(None), state.committing(), state.operation(label, hashlib.sha256(label.encode()).digest()):
        response = session_post(
            state, "update_case_property", pairs=[("properties", json.dumps(sent)), ("groups", "[]")]
        )
    assert response.status_code == 200, (
        f"HQ's data dictionary refused to type {properties} GPS ({response.status_code}): "
        f"{response.content[:600]!r}"
    )
    for entry in properties:
        typed = get_gps_properties(state.domain, entry["caseType"])
        assert entry["property"] in typed, (
            f"HQ's data dictionary reads the GPS properties of {entry['caseType']!r} as {sorted(typed)} "
            f"after {entry['property']!r} was typed GPS"
        )


def _submit(state, scenario):
    """The scenario's cases, saved through HQ's own receiver in one operation of the unit."""
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks

    from proof.hq import redis as hq_redis

    label = f"csql {scenario['id']} cases"
    blocks = []
    for case in scenario["cases"]:
        index = {
            index["identifier"]: (index["caseType"], index["caseId"], index["relationship"])
            for index in case.get("indices", ())
        }
        blocks.append(
            CaseBlock(
                case_id=case["id"],
                create=True,
                case_type=case["type"],
                case_name=case["name"],
                owner_id=OWNER,
                date_modified=_utc(case["modified"]),
                update=dict(case["properties"]),
                index=index or None,
                close=bool(case.get("closed")),
            ).as_text()
        )
    with hq_redis.shared(None), state.committing():
        with state.operation(label, hashlib.sha256(label.encode()).digest()):
            submit_case_blocks(blocks, state.domain, user_id=OWNER, device_id="proof")


def _stored(state, scenario):
    """What HQ saved for each case: its properties as stored, and its opened and modified instants."""
    from corehq.form_processor.models import CommCareCase

    stored = {}
    for case in scenario["cases"]:
        saved = CommCareCase.objects.get_case(case["id"], state.domain)
        stored[case["id"]] = {
            "properties": {key: saved.case_json.get(key) for key in case["properties"]},
            "openedOn": saved.opened_on.isoformat() if saved.opened_on else None,
            "modifiedOn": saved.modified_on.isoformat() if saved.modified_on else None,
            "closed": saved.closed,
        }
    return stored


def _search(state, case_types, queries):
    """HQ's own search for one sending's ``_xpath_query`` values: each compiled in a case search context, then run together.

    Returns ``(compiled, ids or ERROR, error)``: whether HQ's compiler
    accepted every query, the ids HQ's search found (sorted), and HQ's
    error when it refused or failed.
    """
    from corehq.apps.case_search.models import extract_search_request_config
    from corehq.apps.case_search.utils import CaseSearchQueryBuilder, _get_helper

    from proof.hq.operations import compile_case_search

    try:
        for query in queries:
            compile_case_search(state, query, case_types)
    except Exception as error:  # HQ's refusal is the observation
        return False, ERROR, f"{type(error).__name__}: {error}"
    helper = _get_helper(None, state.domain, list(case_types), None)
    config = extract_search_request_config({"case_type": list(case_types), "_xpath_query": list(queries)})
    try:
        hits = CaseSearchQueryBuilder(helper, config.case_types).build_query(config.criteria).run().raw_hits
    except Exception as error:  # Elasticsearch's refusal, at search time
        return True, ERROR, f"{type(error).__name__}: {str(error)[:600]}"
    return True, sorted(hit["_id"] for hit in hits), None


def _verdict(observed, expected):
    expected = expected if expected == ERROR else sorted(expected)
    return observed == expected, expected


def _table(rows):
    width = max(len(row["label"]) for row in rows)
    lines = []
    for row in rows:
        found = row["found"] if row["found"] == ERROR else ",".join(case.removeprefix("csql-") for case in row["found"]) or "-"
        mark = "ok " if row["agrees"] else "DIFFERS"
        lines.append(f"{mark:7} {row['label']:<{width}}  found {found}  query {' | '.join(row['queries'])}")
    return "\n".join(lines)


def _sent_in(sending, zone):
    """Whether Core sends ``sending`` in ``zone``'s JVM: every zone, unless it names one."""
    return sending.get("zone", zone) == zone


def _payloads(native, scenarios):
    """Each zone's records, after holding them to exactly the sendings Core sends in that zone."""
    records, digests = [], {}
    for zone in ZONE_LABELS:
        path = native.core_artifact("csql", f"nova-csql-payloads.{zone}.jsonl", CORE_CLASS, zone)
        digests[zone] = sha256(path.read_bytes())
        written = [json.loads(line) for line in path.read_text().splitlines() if line]
        assert all(record["caseTypes"] for record in written), f"{CORE_CLASS}[{zone}] wrote a sending with no case type"
        assert [(r["scenario"], r["search"], r["sending"], r["carrier"], r["zone"]) for r in written] == [
            (scenario["id"], search["id"], sending["id"], carrier, zone)
            for scenario in scenarios
            for search in scenario["searches"]
            for carrier in ("local", "hq")
            for sending in search["sendings"]
            if _sent_in(sending, zone)
        ], f"{CORE_CLASS}[{zone}] wrote another set of sendings than the fixture's"
        records.extend(written)
    return records, digests


def _check(state, scenario, configuration, records, disagreements):
    """One scenario under one configuration: its cases saved, then every sending's queries searched."""
    name, flags, _ = configuration
    searches = {search["id"]: search for search in scenario["searches"]}
    meant = {
        (search["id"], sending["id"]): sending["expected"]
        for search in scenario["searches"]
        for sending in search["sendings"]
    }
    _type_gps(state, scenario)
    _submit(state, scenario)
    stored = _stored(state, scenario)
    for case_id, spelling in STORED.get(scenario["id"], {}).items():
        if stored[case_id]["properties"].get("seen") != spelling:
            disagreements.append(f"{name}: {case_id} stored seen {stored[case_id]['properties'].get('seen')!r}")
    # One search per distinct request: the same case types and queries find the same cases.
    answers = {}
    rows = []
    for record in [r for r in records if r["scenario"] == scenario["id"]]:
        request = (tuple(record["caseTypes"]), tuple(record["queries"]))
        if request not in answers:
            answers[request] = _search(state, *request)
        compiled, found, error = answers[request]
        case_types, queries = request
        # Without the flag, HQ refuses a search that reads related cases.
        refused = searches[record["search"]].get("relatedLookups") and RELATED not in flags
        expected = ERROR if refused else meant[(record["search"], record["sending"])]
        agrees, expected = _verdict(found, expected)
        rows.append(
            {
                "label": f"{name} {record['search']}/{record['sending']}@{record['carrier']}[{record['zone']}]",
                "kind": "emitted",
                "configuration": name,
                "search": record["search"],
                "sending": record["sending"],
                "carrier": record["carrier"],
                "zone": record["zone"],
                "caseTypes": list(case_types),
                "queries": list(queries),
                "compiled": compiled,
                "found": found,
                "error": error,
                "expected": expected,
                "meant": sorted(meant[(record["search"], record["sending"])]),
                "agrees": agrees,
            }
        )
    for probe, query, expected in PROBES.get(scenario["id"], ()):
        compiled, found, error = _search(state, scenario["caseTypes"], (query,))
        agrees, expected = _verdict(found, expected)
        rows.append(
            {
                "label": f"{name} probe {probe}",
                "kind": "probe",
                "configuration": name,
                "probe": probe,
                "queries": [query],
                "compiled": compiled,
                "found": found,
                "error": error,
                "expected": expected,
                "agrees": agrees,
            }
        )
    return stored, rows


def test_hq_indexes_legacy_case_numbers_and_timestamp_ranges(hq):
    from corehq.apps.es.case_search import case_search_adapter

    from proof.hq import operations
    from proof.hq.test_case_processing import _case, _create, _submission
    from proof.editors.conftest import write_evidence as retain

    rows = {
        "plain": ("8", "2026-04-07T12:00:00.500Z"),
        "java-suffix": ("8d", "2026-4-7t15:0:0.1+03"),
        "hexadecimal": ("0x1.0p3", "2026-04-08T11:59:59.999+23:59:59.999"),
        "next-second": ("8e0", "2026-04-07T12:00:01.000000Z"),
        "invalid-offset": ("0x1.0.0p3", "2026-04-08T12:00:01+24"),
        "early-year": ("not measured", "999-4-7"),
        "underflow": ("1e-999", "03/12/2026 10:15:30"),
        "hex-underflow": ("-0x1p-9999", "2026-04-07T12:00:00ZZ"),
        "overflow": ("-1e999", "+2026-04-07"),
        "hex-overflow": ("0x1p9999", "2/12/-001 10:15:30"),
        "year-zero": ("not measured", "0000-04-07"),
    }
    wide_dates = {
        "far-past": "-5000-01-01",
        "far-future": "+400000-01-01",
        "padded-year": "00/10/+0000002026 00:00:00",
        "invalid-year": "+400000000-01-01",
    }
    with native_check(DOMAIN, flags={ADVANCED}, case_search_enabled=True) as (state, _):
        seeded = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("event", case_id)) for case_id in [*rows, *wide_dates]
        )))
        assert seeded.refusal is None
        legacy = []
        for case_id, (amount, stamp) in rows.items():
            case = seeded.touched[case_id].case
            # The receiver normalizes fresh timestamps. These are retained
            # case dictionaries already stored before the next indexing pass.
            case.case_json.update(amount=amount, stamp=stamp)
            legacy.append(case)
        for case_id, date in wide_dates.items():
            case = seeded.touched[case_id].case
            case.case_json.update(dob=date)
            legacy.append(case)
        case_search_adapter.bulk_index(legacy, refresh=True)
        queries = {
            "amount > 7": ["hexadecimal", "java-suffix", "next-second", "plain"],
            "amount > '٧_٠e-1'": ["hexadecimal", "java-suffix", "next-second", "plain"],
            "amount >= 0 and amount <= 0": ["underflow"],
            "amount >= -0.0 and amount <= -0.0": ["hex-underflow"],
            "amount >= -1 and amount <= 1": ["hex-underflow", "underflow"],
            "stamp = '2026-04-07T12:00:00.500Z'": ["plain"],
            "stamp = '2026-04-07'": [],
            "stamp = '+2026-04-07'": ["overflow"],
            "stamp > '2026-04-07T12:00:00.000Z'": ["next-second"],
            "stamp > '2026-04-07T12:00:00.100Z'": ["next-second", "plain"],
            "stamp >= '2026-04-07T12:00:00Z' and stamp <= '2026-04-07T12:00:00Z'": [
                "hex-underflow", "hexadecimal", "java-suffix", "plain",
            ],
            "stamp > '0999-04-06T23:59:59Z'": [
                "early-year", "hex-underflow", "hexadecimal", "java-suffix", "next-second",
                "overflow", "plain", "underflow",
            ],
            "stamp >= '2026-01-12T10:15:30Z' and stamp <= '2026-01-12T10:15:30Z'": ["underflow"],
            "stamp >= '2026-04-07' and stamp <= '2026-04-07'": [
                "hex-underflow", "hexadecimal", "java-suffix", "next-second", "overflow", "plain",
            ],
            "stamp > '2026-04-08 06:00:00+18:00'": ["next-second"],
            "stamp > '2026-4-7'": [],
            "stamp > '2026-W15-1'": [
                "hex-underflow", "hexadecimal", "java-suffix", "next-second", "overflow", "plain",
            ],
            "dob > '9999-01-01'": ["far-future"],
            "dob > '2026-01-09'": ["far-future", "padded-year"],
            "dob < '0001-01-01'": ["far-past"],
            "stamp < '0001-01-01'": ["hex-overflow", "year-zero"],
        }
        observed = {query: _search(state, ["event"], (query,)) for query in queries}
        retain("legacy-indexed-case-values", {"cases": rows, "queries": observed})
        for query, expected in queries.items():
            assert observed[query] == (True, expected, None), observed


def test_hq_indexes_two_digit_legacy_years_using_its_current_formatter(hq):
    from datetime import datetime, timezone

    from corehq.apps.es.case_search import case_search_adapter
    from proof.editors.conftest import write_evidence as retain
    from proof.hq import operations
    from proof.hq.test_case_processing import _case, _create, _submission

    lower = datetime.now(timezone.utc).year - 80
    years = {
        "first-year": (f"{lower % 100:02}", lower),
        "last-year": (f"{(lower - 1) % 100:02}", lower + 99),
        "full-year": (str(lower), lower),
        "signed-year": (f"+{lower % 100:02}", lower % 100),
        "padded-year": (f"0{lower % 100:02}", lower % 100),
    }
    with native_check(DOMAIN, flags={ADVANCED}, case_search_enabled=True) as (state, _):
        seeded = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("event", case_id)) for case_id in years
        )))
        assert seeded.refusal is None
        records = []
        for case_id, (text, _year) in years.items():
            case = seeded.touched[case_id].case
            case.case_json["stamp"] = f"03/12/{text} 10:15:30"
            records.append(case)
        case_search_adapter.bulk_index(records, refresh=True)
        observed = {}
        for year in {item[1] for item in years.values()}:
            day = f"{year:04}-01-12T10:15:30Z"
            query = f"stamp >= '{day}' and stamp <= '{day}'"
            observed[year] = _search(state, ["event"], (query,))
        retain("legacy-search-pivot-reindex", {"windowStart": lower, "years": years, "queries": observed})
        for year, result in observed.items():
            assert result == (True, sorted(key for key, item in years.items() if item[1] == year), None)


def test_hq_keeps_search_keyword_and_date_boundaries(hq):
    from corehq.apps.es.case_search import case_search_adapter
    from proof.hq import operations
    from proof.hq.test_case_processing import _case, _create, _submission
    from proof.editors.conftest import write_evidence as retain

    fitting = "🧺" * 4095 + "a"
    overflow = "a" * 8192
    rows = {
        "integer-text": {"amount": "3"},
        "double-text": {"amount": "3.0"},
        "positive-zero-text": {"amount": "0.0"},
        "negative-zero-text": {"amount": "-0.0"},
        "one-day-text": {"amount": "1.0", "color": "z"},
        "one-day-after-literal": {"measure": "2026-04-08"},
        "double-before-epoch": {"amount": "-1.1574074074074074E-11"},
        "iso-digits-epoch": {"amount": "18359.0"},
        "iso-digits-decimal": {"amount": "2.0200407E7"},
        "iso-shaped-float-token": {"amount": "2.0260407E7"},
        "numeric-day-base": {"measure": "1970-01-03"},
        "quoted-month-quantity": {"measure": "2022-04-01"},
        "computed-month-quantity": {"measure": "2022-03-01"},
        "core-computed-number": {"amount": "2.147483649E9"},
        "plain-computed-number": {"amount": "2147483649"},
        "explicit-instant": {"amount": "2026-04-07T09:00:00+00:00"},
        "same-instant-other-keyword": {"seen": "2026-04-07T09:00:00Z"},
        "native-instant-keyword": {"seen": "2026-04-07T09:00:00+00:00"},
        "native-shifted-keyword": {"seen": "2026-04-08T00:00:00+00:00"},
        "microsecond-shifted-keyword": {"seen": "2026-04-08T12:00:00.123456+00:00"},
        "explicit-fractional-instant": {"amount": "2026-04-07T09:00:00.123000+00:00"},
        "keyword-fitting": {"amount": fitting},
        "keyword-overflow": {"amount": overflow},
        "bound-clock": {"stamp": "2026-04-07T12:00:00Z"},
        "bound-tomorrow": {"stamp": "2026-04-08T12:00:00Z"},
        "date-overflow-future": {"dob": "+292278994-08-18"},
        "date-overflow-past": {"dob": "-292275055-01-01"},
    }
    with native_check(DOMAIN, flags={ADVANCED}, case_search_enabled=True) as (state, _):
        seeded = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("event", case_id)) for case_id in rows
        )))
        assert seeded.refusal is None
        legacy = []
        for case_id, props in rows.items():
            case = seeded.touched[case_id].case
            case.case_json.update(props)
            legacy.append(case)
        case_search_adapter.bulk_index(legacy, refresh=True)
        queries = {
            "amount = 3": ["integer-text"],
            "amount = 3.0": ["double-text"],
            "amount = double('3')": ["double-text"],
            "amount = double('-0')": ["negative-zero-text"],
            "amount = double(-0)": ["positive-zero-text"],
            "amount = double(-0.0)": ["negative-zero-text"],
            "amount = double('1970-01-02')": ["one-day-text"],
            "amount = double(double('1970-01-02'))": ["one-day-text"],
            "amount = double(double('-0'))": ["negative-zero-text"],
            "amount = double(date('1970-01-02'))": ["one-day-text"],
            "amount = double(datetime('1970-01-02T00:00:00Z'))": ["one-day-text"],
            "amount = double(date-add('1970-01-01','days',1))": ["one-day-text"],
            "measure = date-add('2026-04-07','days',(double('1970-01-02')))": ["one-day-after-literal"],
            "amount = double('1969-12-31T23:59:59.999999Z')": ["double-before-epoch"],
            "amount = double('20200407')": ["iso-digits-epoch"],
            "amount = double(20200407)": ["iso-digits-decimal"],
            "amount = double(20260407.00)": ["iso-shaped-float-token"],
            "amount = '2.147483649E9'": ["core-computed-number"],
            "amount = datetime('2026-04-07T09:00:00Z')": ["explicit-instant"],
            "amount = datetime('2026-04-07🕒09:00:00Z')": ["explicit-instant"],
            "amount = datetime('2026-W15-2T09:00:00Z')": ["explicit-instant"],
            "amount = datetime('2026-04-07T10:00:00.123+01:00')": ["explicit-fractional-instant"],
            "seen = datetime('2026-04-07T09:00:00Z')": ["native-instant-keyword"],
            "seen = datetime-add('2026-04-07','days',1)": ["native-shifted-keyword"],
            "measure = date-add('2026-4-7','days',1)": ["one-day-after-literal"],
            "measure = date-add(1,'days','1')": ["numeric-day-base"],
            "measure = date-add('2022-01-01','months','3')": ["quoted-month-quantity"],
            "measure = date-add('2022-01-01','months',(double(double('2'))))": ["computed-month-quantity"],
            "seen = datetime-add('2026-04-07T12:00:00.123456Z','days',1)": ["microsecond-shifted-keyword"],
            f"amount = '{fitting}'": ["keyword-fitting"],
            f"amount = '{overflow}'": [],
            f"""amount = unwrap-list('["{fitting}", "{overflow}"]')""": ["keyword-fitting"],
            "stamp > '٢٠٢٦-٤-٧'": ["bound-tomorrow"],
            "stamp > '２０２６-４-７ ９:１５'": ["bound-clock", "bound-tomorrow"],
            "stamp > '2026-04-07T12:00:00.250+00:00:01.500'": ["bound-clock", "bound-tomorrow"],
            "dob < '0001-01-01'": ["date-overflow-future"],
            "dob > '9999-01-01'": ["date-overflow-past"],
        }
        fractional_zone = "stamp > '2026-04-07T12:00:00+00:00:01.500'"
        invalid_bounds = [
            "color > 'abc'",
            "amount > ''",
            "measure = date-add('2026-04-07','days',double('1970-01-02'))",
            "amount = date(1.0)",
            "amount = datetime('2026-4-7')",
            "measure > date-add(now(),'days',1)",
        ]
        observed = {query: _search(state, ["event"], (query,))
                    for query in [*queries, fractional_zone, *invalid_bounds]}
        retain("legacy-native-query-boundaries", {"cases": list(rows), "queries": observed})
        for query, expected in queries.items():
            assert observed[query] == (True, expected, None), (query, observed[query])
        compiled, found, error = observed[fractional_zone]
        assert compiled and found == ERROR and error, observed[fractional_zone]
        for invalid_bound in invalid_bounds:
            assert observed[invalid_bound][1] == ERROR and observed[invalid_bound][2], observed[invalid_bound]


def test_hq_orders_only_smart_index_values_beside_metadata(hq):
    from corehq.apps.es.case_search import case_search_adapter
    from proof.hq import operations
    from proof.hq.test_case_processing import _case, _create, _submission
    from proof.editors.conftest import write_evidence as retain

    with native_check(DOMAIN, flags={ADVANCED}, case_search_enabled=True) as (state, _):
        seeded = operations.process_case_blocks(state, _submission(
            _case("8", _create("event", "8")),
            _case("9", _create("event", "base text")),
            _case("10", _create("event", "six")),
            _case("11", _create("event", "seven")),
            _case("12", _create("event", "padded seven")),
            _case("13", _create("event", "no external ID")),
            _case("14", _create("event", "zero")),
            _case("15", _create("event", "decimal seven")),
            _case("16", _create("event", "fraction text")),
            _case("17", _create("event", "scientific text")),
            _case("18", _create("8", "numeric case type")),
            _case("19", _create("008", "padded numeric case type")),
        ))
        assert seeded.refusal is None
        base = seeded.touched["8"].case
        base.external_id = "9"
        shadow = seeded.touched["9"].case
        shadow.case_json.update({
            "case_name": "9", "name": "4", "external_id": "9", "status": "9", "id_number": "9",
            "case_id": "19", "case_type": "19", "owner_id": "19",
        })
        undated = seeded.touched["10"].case
        undated.external_id = "2026-04-07"
        for case_id, external_id in (("11", "7"), ("12", "007"), ("14", "0"), ("15", "7.0"), ("16", "0.0001"), ("17", "1.0E-4")):
            seeded.touched[case_id].case.external_id = external_id
        case_search_adapter.bulk_index([case.case for case in seeded.touched.values()], refresh=True)
        queries = {
            "case_name = '8'": ["8"],
            "external_id = '9'": ["8"],
            "external_id = 7": ["11"],
            "external_id = 7.0": ["15"],
            "external_id = 0": ["13", "18", "19", "9"],
            "external_id = '0'": ["14"],
            "@case_id = '9'": ["9"],
            "external_id = 0.0001": ["17"],
            "external_id = '0.0001'": ["16"],
            "@case_id > 7": ["10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "8", "9"],
            "@case_type = 8": ["18"],
            "@case_type > 7": ["18", "19"],
            "@case_type > '7'": ["18", "19"],
            "@case_type > '2026-04-07'": [],
            "@case_type = 'external-type'": [],
            "@status > 7": [],
            "case_name > 7": ["8", "9"],
            "name > 7": ["8"],
            "name < 7": ["9"],
            "case_name < 7": [],
            "name = '8'": ["8"],
            "name = '4'": [],
            "case_name = '9'": [],
            "external_id > 7": ["8", "9"],
            "external_id > '2026-04-06'": ["10"],
            "status > 7": ["9"],
            "id_number > 7": ["9"],
            "status = '9'": ["9"],
            "status = 9": ["9"],
            "@status = 'closed'": [],
            "case_id = '19'": ["9"],
            "@case_id = '19'": ["19"],
            "case_type > 18": ["9"],
            "@case_type > 18": [],
            "owner_id = '19'": ["9"],
            "@owner_id = '19'": [],
            "case_id = ''": ["10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "8"],
            "starts-with(case_id, '1')": ["9"],
        }
        observed = {query: _search(state, ["event", "8", "008"], (query,)) for query in queries}
        retain("native-metadata-and-property-ranges", observed)
        for query, expected in queries.items():
            assert observed[query] == (True, expected, None), (query, observed[query])



def test_search_query_functions_match_written_keys_and_one_nested_value(hq):
    from datetime import datetime, timezone

    from corehq.apps.es.case_search import case_search_adapter
    from corehq.apps.geospatial.forms import GeospatialConfigForm
    from corehq.apps.geospatial.models import GeoConfig
    from proof.editors.conftest import write_evidence as retain
    from proof.hq import operations
    from proof.hq.test_case_processing import _case, _create, _submission

    records = {
        "one-value": ("Alpha Blue", {"status": "Cedar-red", "case_id": "19"}),
        "split-values": ("Alpha", {"case_name": "Blue", "name": "Evergreen", "status": "Cedar"}),
        "stored-value": ("Other", {"case_name": "Alpha Blue", "status": "Red"}),
        "no-saved-value": ("Empty", {}),
        "spaced-value": ("Independent", {"status": "Cedar RED"}),
        "blank-shadow": ("Nonempty", {"case_name": "", "status": "", "case_id": ""}),
        "unicode": ("Other", {"status": "a" * 254 + "😀blue"}),
        "java-whitespace": ("Other", {"status": "Alpha blue"}),
        "no-break-space": ("Other", {"status": "Alpha blue"}),
        "new-case-pair": ("Other", {"status": "Ᲊ"}),
        "fuzzy-functions": ("Other", {"day_text": "2026-04-07", "clock_text": "2026-04-07T09:00:00+00:00"}),
        "dated-text": ("Other", {"note": "DOB 2026-4-7", "home_location": "1 2", "closed_on": "custom"}),
        "apostrophe": ("Other", {"family_name": "O'Connor"}),
        "connor": ("Other", {"family_name": "Connor"}),
        "soundex": ("Other", {"family_name": "Ashcraft"}),
        "accent-preserved": ("Other", {"family_name": "Élan"}),
        "accent-free": ("Other", {"family_name": "Elan"}),
        "greek": ("Other", {"family_name": "Ελένη"}),
        "index-step-keys": ("Other", {
            "status[/None]": "ok",
            "processing-instruction(data source)": "ok",
            "status[a/b[1]]": "ok",
            "status[𝒜]": "ok",
            "status[the:property]": "ok",
            "foo::status[1]": "ok",
            "status[19]": "ok",
            "status[$pref:row]": "ok",
            "status[$row/a/b]": "ok",
            "status[a/b/c/d]": "ok",
            "status[f()//a/b]": "ok",
            "status[work:f()//a/b]": "ok",
            "status[$row//a//b]": "ok",
            "status[(a)[1][2]]": "ok",
            "status[(a/b)[1][2]]": "ok",
            """status[@id="O'Neil"]""": "ok",
            r"status[🫩='\U0001fae9']": "ok",
            "home_location[1]": "1 2",
        }),
        "scientific-prefix": ("Other", {"case_id": "1e-05 remainder"}),
        "java-exponent": ("Other", {"case_id": "1.0E-5 remainder"}),
        "numeric-status": ("Other", {"status": "19"}),
        "python-halfway-double": ("Other", {"status": "1e+23"}),
        "indexed-distance-cutoff": ("Other", {"home_location": "0.0000006 2"}),
        "outside-distance-cutoff": ("Other", {"home_location": "0.000002 2"}),
        "decimal-status": ("Other", {"status": "19.0"}),
        "scientific-location": ("Other", {"home_location[1]": "+١E0 2 Inf NaN"}),
        "rounded-location": ("Other", {"home_location[1]": "1E-8 2"}),
        "negative-status": ("Other", {"status": "-19"}),
    }
    with native_check(DOMAIN, flags={ADVANCED}, privileges=GPS_PRIVILEGES, case_search_enabled=True) as (state, _):
        _type_gps(state, {"id": "query-index-key", "gpsProperties": [
            {"caseType": "event", "property": "home_location"},
        ]})
        dictionary_refusal = operations.session_post(
            state, "update_case_property", pairs=[
                ("properties", json.dumps([{"caseType": "event", "name": "home_location[1]", "data_type": "gps"}])),
                ("groups", "[]"),
            ],
        )
        assert dictionary_refusal.status_code == 400
        assert "Invalid case property name" in dictionary_refusal.content.decode()
        # The geospatial settings have a separate saved property name.
        # Keep a legacy setting that already uses the literal indexed key.
        with state.operation("retain-geo-index-key", b"retain-geo-index-key"):
            settings = GeospatialConfigForm(
                {
                    "case_location_property_name": "home_location[1]",
                    "user_location_property_name": "location",
                    "min_cases_per_user": 1,
                },
                instance=GeoConfig(domain=state.domain, case_location_property_name="home_location[1]"),
            )
            assert settings.is_valid(), settings.errors
            settings.save()

        seeded = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("event", name)) for case_id, (name, _) in records.items()
        )))
        assert seeded.refusal is None
        cases = []
        for case_id, (_, properties) in records.items():
            case = seeded.touched[case_id].case
            case.case_json.update(properties)
            case.opened_on = datetime(2026, 4, 7, 9, tzinfo=timezone.utc)
            cases.append(case)
        case_search_adapter.bulk_index(cases, refresh=True)
        queries = {
            "starts-with(case_id, '19')": ["one-value"],
            "starts-with(case_id, '')": ["blank-shadow", "java-exponent", "one-value", "scientific-prefix"],
            "starts-with('case_id', '19')": ["one-value"],
            "starts-with('@case_id', 'one-')": ["one-value"],
            "starts-with(@case_type, 'ev')": sorted(records),
            "starts-with('@case_type', 'ev')": sorted(records),
            "starts-with('parent/clinic', 'north')": [],
            "starts-with(name, 'Ever')": ["split-values"],
            "starts-with(case_name, 'Ever')": [],
            "starts-with('case_name', 'Al')": ["one-value", "split-values", "stored-value"],
            "selected(status, 'red')": ["spaced-value", "stored-value"],
            "selected('status', 'red')": ["spaced-value", "stored-value"],
            "selected(status, 'cedar-red')": ["one-value"],
            "selected(status, '')": sorted(case_id for case_id, (_, values) in records.items() if not values.get("status")),
            "selected-any(status, '')": sorted(case_id for case_id, (_, values) in records.items() if not values.get("status")),
            "selected-any(status, '   ')": [],
            "selected(@name, '')": sorted(records),
            "selected('parent/clinic', 'north')": [],
            "selected(status, 'ᲊ')": [],
            "selected(status, 'Ᲊ')": ["new-case-pair"],
            "selected(date_opened, '2026-04-07T09:00:00.000000Z')": sorted(records),
            "starts-with(date_opened, '2026-04-07T09:00:00.000000Z')": sorted(records),
            "within-distance('home_location', '1 2', 10, 'kilometers')": ["dated-text"],
            "within-distance(home_location, '0 2', '1e-2', 'meters')": ["indexed-distance-cutoff"],
            "fuzzy-date('note', '2026-4-7')": ["dated-text"],
            "phonetic-match('family_name', 'Connor')": ["connor"],
            "phonetic-match(case_id, 19)": ["one-value"],
            "phonetic-match(case_id, 19.0)": [],
            "phonetic-match(status, '')": [],
            "not(phonetic-match(status, ''))": sorted(records),
            "selected(status[1], '')": sorted(records),
            "selected(status[1], 'red')": [],
            "selected(status[/], 'ok')": ["index-step-keys"],
            "selected(status[a/b[1]], 'ok')": ["index-step-keys"],
            "selected(status[𝒜], 'ok')": ["index-step-keys"],
            "selected(status[the : property], 'ok')": ["index-step-keys"],
            "selected(foo::status[1], 'ok')": ["index-step-keys"],
            "selected(status[١٩], 'ok')": ["index-step-keys"],
            "selected(status[$ pref : row], 'ok')": ["index-step-keys"],
            "selected(status[$row/a/b], 'ok')": ["index-step-keys"],
            "selected(status[(a/b)/c/d], 'ok')": ["index-step-keys"],
            "selected(status[f()//a/b], 'ok')": ["index-step-keys"],
            "work:selected(status[work:f()//a/b], 'ok')": ["index-step-keys"],
            "work:starts-with(case_id, '19')": ["one-value"],
            "fuzzy-match(status, (work:double('19')))": ["decimal-status"],
            "selected(status[$row//a//b], 'ok')": ["index-step-keys"],
            "selected(status[((a)[1])[2]], 'ok')": ["index-step-keys"],
            "selected(status[((a/b)[1])[2]], 'ok')": ["index-step-keys"],
            """selected(status[@id = "O'Neil"], 'ok')""": ["index-step-keys"],
            "selected(status[🫩='🫩'], 'ok')": ["index-step-keys"],
            "selected(status, 19)": ["numeric-status"],
            "selected-any(status, 19)": ["numeric-status"],
            "selected-all(status, 19)": ["numeric-status"],
            "fuzzy-match(status, 19)": ["numeric-status"],
            "fuzzy-match(status, (double('1e23')))": ["python-halfway-double"],
            "fuzzy-match(status, -19)": ["negative-status"],
            "fuzzy-match(status, (double('19')))": ["decimal-status"],
            "fuzzy-match(day_text, (date('2026-04-07')))": ["fuzzy-functions"],
            "fuzzy-match(day_text, (date('2026040709')))": ["fuzzy-functions"],
            "fuzzy-match(day_text, (date-add('2026-04-06', 'days', 1)))": ["fuzzy-functions"],
            "fuzzy-match(clock_text, (datetime('2026-04-07T10:00:00+01:00')))": ["fuzzy-functions"],
            "fuzzy-match(clock_text, (datetime-add('2026-04-07T08:00:00Z', 'hours', 1)))": ["fuzzy-functions"],
            "starts-with(case_id, 0.00001)": ["scientific-prefix"],
            "within-distance(home_location[1], '+١E0 2 Inf NaN', 10, 'kilometers')": ["index-step-keys", "scientific-location"],
            "within-distance(home_location[1], '1 2', '+1_0', 'meters')": ["index-step-keys", "scientific-location"],
            "within-distance(home_location[1], '1 2', '١E1', 'meters')": ["index-step-keys", "scientific-location"],
            "within-distance(home_location[1], '1 2', 10, 'kilometers')": ["index-step-keys", "scientific-location"],
            "within-distance(home_location[1], '0 2', 0.0001, 'meters')": ["rounded-location"],
            "selected(processing-instruction('data source'), 'ok')": ["index-step-keys"],
            "phonetic-match(family_name[1], 'Connor')": [],
            "starts-with(case_id, 19)": ["one-value"],
            """phonetic-match('family_name', "O'Conner")""": ["apostrophe"],
            "phonetic-match('family_name', 'Ashcroft')": ["soundex"],
            "phonetic-match('family_name', 'élan')": ["accent-preserved"],
            "phonetic-match('family_name', 'elan')": ["accent-free"],
            "phonetic-match('family_name', 'ελένη')": ["greek"],
            "selected(closed_on, '')": sorted(records),
            "starts-with(closed_on, '')": sorted(records),
            "selected(case_name, '')": ["blank-shadow"],
            "fuzzy-match(case_name, '')": ["blank-shadow"],
            "selected(status, 'blue')": ["java-whitespace", "unicode"],
            "selected-all(case_name, 'alpha blue')": ["one-value", "stored-value"],
            "(selected(case_name, 'alpha') and selected(case_name, 'blue'))":
                ["one-value", "split-values", "stored-value"],
            "selected-any(case_name, 'alpha blue')": ["one-value", "split-values", "stored-value"],
        }
        observed = {query: _search(state, ["event"], (query,)) for query in queries}
        invalid_queries = [
            "starts-with(case_id, -19)",
            "phonetic-match(case_id, -19)",
            "selected(status, -19)",
            "selected(status[a/f()], 'red')",
            "selected(status[. [1]], 'red')",
            "selected(status[node(2)], 'red')",
            "selected(status[État], 'red')",
            "selected(status[2mod3], 'red')",
            "selected(status[a/.[1]], 'red')",
            "selected(status[a/..[1]], 'red')",
            "selected(status[concat('x', f())], 'red')",
            "within-distance(home_location[1], '1,2', 10, 'kilometers')",
            "within-distance(home_location[1], '1  2', 10, 'kilometers')",
            "within-distance(home_location[1], '1 2', '1__0', 'meters')",
            "within-distance(home_location[1], '1 2', 0, 'meters')",
            "within-distance(home_location[1], '1 2', '-1', 'meters')",
        ]
        invalid = {query: _search(state, ["event"], (query,)) for query in invalid_queries}
        retain("native-search-functions-indexed-keys", {**observed, **invalid})
        for query, (_, result, error) in invalid.items():
            assert result == ERROR and error, (query, result, error)
        for query, expected in queries.items():
            assert observed[query] == (True, expected, None), (query, observed[query])

def test_system_dates_search_the_project_day_with_native_calendar_spellings(hq):
    from datetime import datetime, timezone

    from corehq.apps.es.case_search import case_search_adapter
    from proof.editors.conftest import write_evidence as retain
    from proof.hq import operations
    from proof.hq.test_case_processing import _case, _create, _submission

    moment_by_case = {
        "before": "2026-04-07T06:59:59Z",
        "first": "2026-04-07T07:00:00Z",
        "last": "2026-04-08T06:59:59Z",
        "after": "2026-04-08T07:00:00Z",
        "beyond": "2026-04-08T07:00:00.001Z",
        "next-second": "2026-04-08T07:00:01Z",
    }
    with native_check(DOMAIN, flags={ADVANCED}, case_search_enabled=True) as (state, _):
        _project_zone(state, "America/Los_Angeles")
        seeded = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("event", case_id)) for case_id in moment_by_case
        )))
        assert seeded.refusal is None
        for case_id, moment in moment_by_case.items():
            case = seeded.touched[case_id].case
            instant = datetime.fromisoformat(moment).astimezone(timezone.utc)
            # Search indexes the three timestamps from the same stored case.
            case.opened_on = case.closed_on = case.modified_on = instant
        case_search_adapter.bulk_index([item.case for item in seeded.touched.values()], refresh=True)
        queries = {
            f"{name} {operator} '{day}'": expected
            for name in ("date_opened", "closed_on", "last_modified")
            for day in ("2026-04-07", "2026-4-7", "2026-W15-2", "20260407")
            for operator, expected in (
                ("=", ["first", "last"]),
                ("!=", ["after", "before", "beyond", "next-second"]),
                (">", ["next-second"]),
                (">=", ["after", "beyond", "first", "last", "next-second"]),
                ("<", ["before"]),
                ("<=", ["after", "before", "beyond", "first", "last"]),
            )
        }
        queries.update({
            f"{name} {operator} '{value}'": expected
            for name in ("date_opened", "closed_on", "last_modified")
            for operator, value, expected in (
                ("=", "2026-04-08T07:00:00Z", ["after", "beyond"]),
                ("=", "2026-04-08T07:00:00.000Z", ["after"]),
                ("=", "2026-04-08T07:00:00.000001Z", ["after"]),
                ("!=", "2026-04-08T07:00:00Z", ["before", "first", "last", "next-second"]),
                ("!=", "2026-04-08T07:00:00.000Z", ["before", "beyond", "first", "last", "next-second"]),
                ("=", "2026-04-07T23:00:00-08:00", ["after", "beyond"]),
                (">", "2026-04-08T07:00:00Z", ["next-second"]),
                (">", "2026-04-08🕒07:00:00Z", ["next-second"]),
            )
        })
        # Isolate the two spellings that put the decimal in distinct places.
        offset_rows = {
            "offset-start": "2026-04-08T06:59:59.500Z",
            "offset-end": "2026-04-08T07:00:00.499Z",
            "after-offset": "2026-04-08T07:00:00.500Z",
        }
        seeded_offsets = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("offset-event", case_id)) for case_id in offset_rows
        )))
        assert seeded_offsets.refusal is None
        for case_id, moment in offset_rows.items():
            case = seeded_offsets.touched[case_id].case
            instant = datetime.fromisoformat(moment).astimezone(timezone.utc)
            case.opened_on = case.closed_on = case.modified_on = instant
        case_search_adapter.bulk_index([item.case for item in seeded_offsets.touched.values()], refresh=True)
        offset_queries = {
            "date_opened = '2026-04-08T07:00:00+00:00:00.500'": ["offset-end", "offset-start"],
            "date_opened = '2026-04-08T07:00:00.000+00:00:00.500'": ["offset-start"],
        }
        actual_offsets = {
            query: _search(state, ["offset-event"], (query,)) for query in offset_queries
        }
        retain("system-date-exact-offset-spellings", actual_offsets)
        for query, expected in offset_queries.items():
            assert actual_offsets[query] == (True, expected, None), (query, actual_offsets[query])
        rejected_by_index = {
            f"{name} = '2026-04-08🕒07:00:00Z'" for name in ("date_opened", "closed_on", "last_modified")
        }
        encoded_day = json.dumps("2026-4-7\n")
        for name in ("date_opened", "closed_on", "last_modified"):
            queries[f"{name} = unwrap-list('{encoded_day}')"] = ["first", "last"]
            # Orders send a normalized datetime range to the index. Equality
            # uses the original timestamp spelling, which Joda can reject.
            for text in ("2026-4-8 7:0\x85Z\n", "2026-4-8 7:0\x1fZ"):
                encoded = json.dumps(text)
                queries[f"{name} > unwrap-list('{encoded}')"] = ["next-second"]
                rejected_by_index.add(f"{name} = unwrap-list('{encoded}')")
        rejected_before_index = {
            f"date_opened > unwrap-list('{json.dumps(text)}')"
            for text in ("2026-4-7\n\n", "2026-4-7\r\n", "2026-4-8 7:0\ufeffZ")
        }
        observed = {
            query: _search(state, ["event"], (query,))
            for query in [*queries, *sorted(rejected_by_index), *sorted(rejected_before_index)]
        }
        retain("system-date-project-calendar-spellings", observed)
        for query, expected in queries.items():
            assert observed[query] == (True, expected, None), (query, observed[query])
        for query in rejected_by_index:
            assert observed[query][0] and observed[query][1] == ERROR, (query, observed[query])
        for query in rejected_before_index:
            assert not observed[query][0] and observed[query][1] == ERROR, (query, observed[query])


def test_hqs_search_finds_each_scenarios_meant_cases(native):
    family = native.family("csql")
    scenarios = [json.loads(line) for line in (family / "scenarios.jsonl").read_text().splitlines() if line]
    records, digests = _payloads(native, scenarios)
    observations, disagreements = [], []
    for configuration in CONFIGURATIONS:
        name, flags, project_zone = configuration
        for scenario in scenarios:
            privileges = GPS_PRIVILEGES if scenario["gpsProperties"] else ()
            with native_check(DOMAIN, flags=flags, privileges=privileges, case_search_enabled=True) as (state, _):
                if project_zone is not None:
                    _project_zone(state, project_zone)
                stored, rows = _check(state, scenario, configuration, records, disagreements)
            print(f"\ncsql {scenario['id']} under {name}: what HQ's search found\n{_table(rows)}")
            for row in rows:
                if not row["agrees"]:
                    because = f" ({row['error']})" if row["error"] else ""
                    disagreements.append(
                        f"{row['label']}: HQ found {row['found']}{because}, expected {row['expected']}; "
                        f"queries {row['queries']}"
                    )
            observations.append(
                {
                    "scenario": scenario["id"],
                    "configuration": name,
                    "flags": sorted(flags),
                    "projectZone": project_zone,
                    "gpsProperties": scenario["gpsProperties"],
                    "cases": scenario["cases"],
                    "stored": stored,
                    "queries": rows,
                }
            )
    record = {
        "hqCommit": hq_commit(),
        "payloadsSha256": digests,
        "emitterWritesRanges": EMITTER_WRITES_RANGES,
        "scenarios": observations,
        "limits": "Cases saved through HQ's receiver and indexed by HQ's case search pillow into HQ's own "
        "Elasticsearch; each sending's queries sent through HQ's CaseSearchQueryBuilder as a worker's search is, "
        "without Formplayer's request or the results' XML. A scenario's GPS properties are typed in HQ's data "
        "dictionary through its editor's save view before its cases are saved. Probes are hand-written closed ranges, not Nova's "
        "emission. HQ's clock is not the device's: a query reading HQ's own today() would find a day the fixture "
        "does not name.",
    }
    write_evidence(family, "csql-payload", record)
    assert not disagreements, (
        f"HQ's search disagreed with {len(disagreements)} expectation(s) of the csql family "
        "(every answer is in csql-payload.evidence.json):\n  " + "\n  ".join(disagreements)
    )


def test_hq_unwrap_list_preserves_json_terms_types_and_empty_terms(hq):
    from corehq.apps.es.case_search import case_search_adapter
    from proof.editors.conftest import write_evidence as retain
    from proof.hq import operations
    from proof.hq.test_case_processing import _case, _create, _submission

    values = {
        "one": "1", "one-decimal": "1.0", "two": "2", "word": "blue",
        "zero": "0", "negative-zero": "-0.0", "fraction": "0.001",
        "bool-true": "true", "bool-false": "false", "empty": "",
        "day-shift": "2026-12-07", "month-shift": "2027-02-06",
        "arabic-year": "٢٠٢٦-03-12", "ascii-year": "2026-03-12",
        "math-year": "𝟚𝟘𝟞𝟚-12-1٢",
        "short-calendar-year": "999-04-06", "padded-calendar-year": "0999-04-06",
    }
    with native_check(DOMAIN, flags={ADVANCED}, case_search_enabled=True) as (state, _):
        seeded = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("event", case_id)) for case_id in [*values, "missing"]
        )))
        assert seeded.refusal is None
        for case_id, text in values.items():
            seeded.touched[case_id].case.case_json["term"] = text
        token_cases = {"field": "x", "nested-field": "y", "start": "{", "end": "}", "value": "1"}
        more = operations.process_case_blocks(state, _submission(*(
            _case(case_id, _create("object-token", case_id)) for case_id in token_cases
        )))
        assert more.refusal is None
        for case_id, text in token_cases.items():
            more.touched[case_id].case.case_json["term"] = text
        case_search_adapter.bulk_index([
            record.case for record in [*seeded.touched.values(), *more.touched.values()]
        ], refresh=True)
        payloads = {
            "nul-escape": r'"\u0000"',
            "surrogate-escape": r'"\ud800"',
            "typed": "[1,2]",
            "mixed": '[1.0,"blue"]',
            "empty": "[]",
            "blank": '[""]',
            "exp": "[1e-3, -0e2, 0]",
            "booleans": "[true,false]",
            "null": "[null]",
            "nested-array": "[[1]]",
            "nested-object": '[{"x":1}]',
            "object-many": '[{"x":1,"y":2},"blue"]',
            "object-before": '["blue",{"x":1}]',
            "object-empty": '[{}, "blue"]',
            "object-nested": '[{"x":{"y":2}},"blue"]',
            "object-array": '[{"x":[1,2]},"blue"]',
            "scalar-object": '{"value":"blue"}',
            "scalar-object-term": '{"term":"blue","boost":2}',
            "scalar-boost-float-suffix": '{"term":"blue","boost":"2f"}',
            "scalar-boost-exponent": '{"term":"blue","boost":"+2.e-1D"}',
            "scalar-boost-hexadecimal": '{"value":"blue","boost":"-0X.4p+4F"}',
            "scalar-boost-java-trim": r'{"value":"blue","boost":"\u001f.5e2\t"}',
            "scalar-boost-negative": '{"value":"blue","boost":"-2"}',
            "scalar-boost-zero": '{"value":"blue","boost":"-0.0"}',
            "scalar-boost-overflow": '{"value":"blue","boost":"1e10000"}',
            "scalar-boost-infinity": '{"value":"blue","boost":"Infinity"}',
            "scalar-boost-nan": '{"value":"blue","boost":"+NaN"}',
            "scalar-boost-binary": '{"value":"blue","boost":"0b10"}',
            "scalar-boost-hex-no-exponent": '{"value":"blue","boost":"0x4"}',
            "scalar-boost-nbsp": r'{"value":"blue","boost":"\u00a02"}',
            "scalar-boost-empty": '{"value":"blue","boost":" "}',
            "scalar-boost-underscores": '{"value":"blue","boost":"2_000"}',
            "scalar-boost-number-overflow": '{"value":"blue","boost":1e10000}',

            "scalar-object-invalid": '{"x":"blue"}',
            "scalar-string": '"blue"',
            "scalar-blank": '""',
            "scalar-integer": "1",
            "scalar-true": "true",
            "scalar-false": "false",
            "scalar-null": "null",
            "scalar-large-integer": "1" + "0" * 450,
            "non-finite": "Infinity",
        }
        results = {
            label: _search(state, ["event"], (f"term = unwrap-list('{payload}')",))
            for label, payload in payloads.items()
        }
        compound = {
            "range-number": "term > unwrap-list('1')",
            "range-boolean": "term > unwrap-list('false')",
            "range-null": "term > unwrap-list('null')",
            "range-array": "term > unwrap-list('[1]')",
            "before-integer": "unwrap-list('1') < term",
            "array-not": "term != unwrap-list('[1]')",
            "array-status": "@status = unwrap-list('[1]')",
            "empty-status": "@status = unwrap-list('[]')",
            "null-status": "@status = unwrap-list('null')",
            "mixed-casetype": """@case_type = unwrap-list('[1,"event"]')""",
            "array-temporal": "date_opened = unwrap-list('[1]')",
            "nonfinite-double-status": "@status = double(unwrap-list('Infinity'))",
            "nan-double-status": "@status = double(unwrap-list('NaN'))",
            "invalid-composed-fuzzy-date": """fuzzy-date(term, (unwrap-list('"bogus"')))""",
            "arabic-fuzzy-date": """fuzzy-date(term, (unwrap-list('"٢٠٢٦-12-03"')))""",
            "math-fuzzy-date": """fuzzy-date(term, (unwrap-list('"𝟚𝟘𝟚𝟞-12-1٢"')))""",
            "invalid-unicode-month": """fuzzy-date(term, (unwrap-list('"٢٠٢٦-1٢-03"')))""",
            "short-calendar-year": "term = date('0999-04-06')",
            "short-calendar-reparsed-as-number": "term = double(date('0999-04-06'))",
            "short-calendar-reparsed-as-date": "term = date(date('0999-04-06'))",
            "short-calendar-reparsed-as-datetime": "term = datetime(date('0999-04-06'))",
            "short-calendar-range-bound": "term > date-add('1000-01-01', 'days', -1)",
            "long-calendar-reparsed-as-date": "term = date(date('1000-04-06'))",
            "date-after-last-year": "term = date(unwrap-list('2932897'))",
            "datetime-before-first-year": "term = datetime(unwrap-list('-719163'))",
            "shift-after-last-year": "term = date-add('9999-12-31', 'days', 1)",
            "computed-shift-after-last-year": "term = date-add(date('9999-12-31'), 'days', (double(1)))",
            "computed-shift-before-first-year": "term = date-add('0001-01-01', 'days', (double(-1)))",
            "computed-shift-to-last-day": "term = date-add(date('9999-12-30'), 'days', (double(1)))",
            "float-day-to-date": "term = date(double(1))",
            "float-day-to-shift": "term = date-add(double(1), 'days', 1)",
            "empty-decoded-date": """term = date(unwrap-list('""'))""",
            "invalid-calculated-month-shift": """term = date-add('2026-12-06', (unwrap-list('"months"')), 1.5)""",
            "escaped-text-list": r"""term = unwrap-list('["blue","\u0000"]')""",
            "overflow-status": "@status = unwrap-list('1e400')",
            "infinity-status": "@status = unwrap-list('Infinity')",
            "nan-status": "@status = unwrap-list('NaN')",
            "fuzzy-scalar": """fuzzy-match(term, (unwrap-list('"blue"')))""",
            "fuzzy-array": """fuzzy-match(term, (unwrap-list('["blue","2"]')))""",
            "fuzzy-object": """fuzzy-match(term, (unwrap-list('{"value":"blue"}')))""",
            "fuzzy-boolean": "fuzzy-match(term, (unwrap-list('true')))",
            "date-array": "term = date(unwrap-list('[1]'))",
            "date-scalar": "term = date(unwrap-list('1'))",
            "fuzzy-date-array": """fuzzy-date(term, (unwrap-list('["2026-12-06"]')))""",
            "double-scalar": "term = double(unwrap-list('2'))",
            "double-null": "term = double(unwrap-list('null'))",
            "date-add-decoded-interval": """term = date-add('2026-12-06', (unwrap-list('"days"')), 1)""",
            "date-add-decoded-month-quantity": """term = date-add('2026-12-06', 'months', (unwrap-list('2')))""",
            "date-add-decoded-partial-month": """term = date-add('2026-12-06', 'months', (unwrap-list('1.5')))""",

        }
        compound_results = {
            label: _search(state, ["event"], (query,))
            for label, query in compound.items()
        }
        retain("unwrap-list-json-value", results)
        retain("unwrap-list-json-combinations", compound_results)
        object_terms = _search(state, ["object-token"], ("""term = unwrap-list('[{"x":1}]')""",))
        retain("unwrap-list-json-object-tokens", object_terms)
        assert results["typed"] == (True, ["one", "two"], None)
        assert results["mixed"] == (True, ["one-decimal", "word"], None)
        assert results["empty"] == (True, [], None)
        assert results["blank"] == (True, ["empty"], None)
        assert results["exp"] == (True, ["fraction", "negative-zero", "zero"], None)
    assert results["booleans"] == (True, ["bool-false", "bool-true"], None)
    assert results["nested-object"] == (True, ["one"], None)
    for form in (
        "float-suffix", "exponent", "hexadecimal", "java-trim", "negative", "zero", "overflow", "infinity", "nan",
    ):
        assert results[f"scalar-boost-{form}"] == (True, ["word"], None), results[f"scalar-boost-{form}"]
    assert results["scalar-boost-number-overflow"][0:2] == (True, ERROR)
    for form in ("binary", "hex-no-exponent", "nbsp", "empty", "underscores"):
        assert results[f"scalar-boost-{form}"][0:2] == (True, ERROR), results[f"scalar-boost-{form}"]
    assert results["scalar-blank"] == (True, ["empty", "missing"], None)
    assert results["scalar-large-integer"] == (True, [], None)
    assert results["scalar-null"][0:2] == (False, ERROR)
    assert results["null"][0:2] == (True, ERROR)
    assert results["nested-array"][0:2] == (True, ERROR)
    assert results["non-finite"][0:2] == (True, ERROR)
    assert object_terms == (True, ["end", "field", "start", "value"], None)
    assert compound_results["range-number"] == (True, ["two"], None)
    assert compound_results["range-boolean"] == (True, ["fraction", "one", "one-decimal", "two"], None)
    assert compound_results["range-null"] == (True, ["fraction", "negative-zero", "one", "one-decimal", "two", "zero"], None)
    assert compound_results["range-array"][0:2] == (False, ERROR)
    assert compound_results["array-temporal"][0:2] == (False, ERROR)
    assert compound_results["array-status"] == (True, sorted([*values, "missing"]), None)
    assert compound_results["empty-status"][0:2] == (True, ERROR)
    assert compound_results["null-status"][0:2] == (True, ERROR)

    assert compound_results["overflow-status"] == (True, sorted([*values, "missing"]), None)
    assert compound_results["infinity-status"] == (True, sorted([*values, "missing"]), None)
    assert compound_results["nan-status"] == (True, sorted([*values, "missing"]), None)
    assert compound_results["fuzzy-scalar"] == (True, ["word"], None)

    assert results["nul-escape"] == (True, [], None)
    assert results["surrogate-escape"] == (True, [], None)
    assert compound_results["date-array"][0:2] == (False, ERROR)
    assert compound_results["date-scalar"] == (True, [], None)
    assert compound_results["double-scalar"] == (True, [], None)
    assert compound_results["double-null"][0:2] == (False, ERROR)

    assert compound_results["fuzzy-array"][0:2] == (True, ERROR)
    assert compound_results["fuzzy-object"][0:2] == (True, ERROR)
    assert compound_results["fuzzy-boolean"] == (True, ["bool-true"], None)
    assert compound_results["fuzzy-date-array"][0:2] == (False, ERROR)

    assert compound_results["date-add-decoded-interval"] == (True, ["day-shift"], None)
    assert compound_results["date-add-decoded-month-quantity"] == (True, ["month-shift"], None)
    assert compound_results["date-add-decoded-partial-month"][0:2] == (False, ERROR)

    assert compound_results["nonfinite-double-status"] == (True, sorted([*values, "missing"]), None)
    assert compound_results["nan-double-status"] == (True, sorted([*values, "missing"]), None)
    assert compound_results["invalid-composed-fuzzy-date"][0:2] == (False, ERROR)
    assert compound_results["arabic-fuzzy-date"] == (True, ["arabic-year"], None)
    assert compound_results["math-fuzzy-date"] == (True, ["math-year"], None)
    assert compound_results["invalid-unicode-month"][0:2] == (False, ERROR)
    assert compound_results["short-calendar-year"] == (True, ["short-calendar-year"], None)
    for invalid in (
        "short-calendar-reparsed-as-number",
        "short-calendar-reparsed-as-date",
        "short-calendar-reparsed-as-datetime",
        "short-calendar-range-bound",
    ):
        assert compound_results[invalid][0:2] == (False, ERROR)
    assert compound_results["long-calendar-reparsed-as-date"] == (True, [], None)
    assert compound_results["date-after-last-year"][0:2] == (False, ERROR)
    assert compound_results["datetime-before-first-year"][0:2] == (False, ERROR)
    assert compound_results["shift-after-last-year"][0:2] == (False, ERROR)
    assert compound_results["computed-shift-after-last-year"][0:2] == (False, ERROR)
    assert compound_results["computed-shift-before-first-year"][0:2] == (False, ERROR)
    assert compound_results["computed-shift-to-last-day"] == (True, [], None), compound_results
    assert compound_results["float-day-to-date"][0:2] == (False, ERROR)
    assert compound_results["float-day-to-shift"][0:2] == (False, ERROR)
    assert compound_results["empty-decoded-date"][0:2] == (False, ERROR)
    assert compound_results["invalid-calculated-month-shift"][0:2] == (False, ERROR)
    assert compound_results["escaped-text-list"] == (True, ["word"], None)
