"""Parity's join sees what it must, over planted uses and claim logs, with no HQ.

Contract (``proof.checks.parity.join``, ``unseen``): a claim naming an allowing
entry whose keys lack the use's key is one ``entry`` difference; a ``held``
claim on a use the lane calls refused is one ``standing``; a use with no record
at its place is one ``unclaimed``; a record with no use at its place is one
``unseen``; an agreeing pair is none; and a variant's added use the lane calls
refused whose claim names another refused entry of its key is one ``entry``.
A variant is judged by its row's own uses (``row_uses``): a use refused under
the row's entry with no record fails, a use the lane holds where the reader
refuses the row's class fails, and a held use beneath a thing the reader
refuses whole is not judged, nor is a held use whose record names only a class
the lane leaves to the bar beside the classes it reads. A session read is decided against the suite HQ
built of the app, as the manifest check decides it (``source_uses``).
The plausible failures: a join that reports nothing, which would pass every
base and every variant whatever the two classifiers say; and a variant judge
that holds every structural use beneath a refusal to the log, which fails a
reader for refusing a thing whole. The join's manifest
is planted too, so a join control names the class it plants and no live entry;
the session read is decided by the live class of the session's data that the
manifest check reads it with. A third plausible failure: parity over a base
with no suite beside the app, where a read no entry supplies stays undecided.
"""

from __future__ import annotations

import copy
import hashlib
import json

import pytest
from pathlib import Path

from lxml import etree

from proof.checks import lookup_parity, manifest_usage, observations, parity
from proof.checks.manifest_usage import HELD, REFUSED, Entry, Manifest, Use

KEY = "schema:Module.case_type"
OTHER_KEY = "schema:Module.name"
HELD_ENTRY = Entry("planted/held-case-type", "HELD")
OTHER_HELD = Entry("planted/held-name", "HELD")
REFUSED_ENTRY = Entry("planted/refused-case-type", "REFUSED", "planted-class", ("hq-refuses",))
OTHER_REFUSED = Entry("planted/other-refused-case-type", "REFUSED", "other-class", ("hq-refuses",))
# Refused only because HQ's build refuses its state: beside the others of KEY, the lane leaves its class to the bar.
BAR_ENTRY = Entry("planted/bar-case-type", "REFUSED", "bar-class", ("not-hq-buildable",))
# A key every entry naming is the bar's, which the lane reads as the bar's.
BAR_KEY = "schema:Module.module_filter"
ONLY_BAR = Entry("planted/bar-filter", "REFUSED", None, ("not-hq-buildable",))
MANIFEST = Manifest(
    items={},
    gated=frozenset(),
    entries={
        KEY: (HELD_ENTRY, OTHER_REFUSED, REFUSED_ENTRY, BAR_ENTRY),
        OTHER_KEY: (OTHER_HELD,),
        BAR_KEY: (ONLY_BAR,),
    },
    readers={},
)
WHERE = "/modules/0/case_type"


def test_lookup_resource_claims_compare_referenced_sources_to_hq_definitions():
    manifest = parity.manifest()
    field = {"field_name": "code", "properties": []}
    rows = {"status": 200, "body": json.dumps({"objects": [{"fields": {"code": "west"}}]})}
    tags = ["locations", "search_selected_cases", "casedb", "selected_cases_casedb", "ledgerdb", "regions",
            "input", "LedgerDB", "groups", "results", "registry", "__proto__", "hasOwnProperty", "HasOwnProperty"]
    tables = {tag: {"tag": tag, "fields": [field], "is_global": True} for tag in tags}
    tables["groups"]["is_global"] = False
    tables["results"]["fields"] = []
    reads = {"projectData": {
        "lookupTables": {"status": 200, "body": json.dumps({"objects": list(tables.values())})},
        "fixtureRows": {**dict.fromkeys(tags, rows), "registry": {"status": 500, "body": ""}},
    }}
    asked = {*tags, "missing"} - {"search_selected_cases"}

    def claim(tag):
        return parity.Record("lookup-tables", f"/{tag}/tag", None, lookup_parity.ALIAS_ENTRY, "held")

    # __proto__ is no runtime instance name, so no alias claim holds it: a form's read of it is refused
    # (lib/lookup/pathNames.ts), and the table itself names no held alias class.
    assert lookup_parity.differences("sample", manifest, asked, reads, [claim(tag) for tag in ("input", "LedgerDB", "locations")]) == []
    assert [one.at for one in lookup_parity.differences("sample", manifest, asked, reads, [claim(tag) for tag in ("input", "LedgerDB", "locations", "__proto__")])] == [
        "/lookup-model:LookupTable.tag/unseen@lookup-tables/__proto__/tag",
    ]
    drift = lookup_parity.differences("sample", manifest, asked, reads, [claim(tag) for tag in ("input", "LedgerDB", "groups", "search_selected_cases")])
    assert [one.at for one in drift] == [
        "/lookup-model:LookupTable.tag/unseen@lookup-tables/groups/tag",
        "/lookup-model:LookupTable.tag/unclaimed@lookup-tables/locations/tag",
        "/lookup-model:LookupTable.tag/unseen@lookup-tables/search_selected_cases/tag",
    ]
    reads["projectData"]["fixtureRows"]["registry"] = {"status": 403, "body": ""}
    assert lookup_parity.differences("sample", manifest, asked, reads, []) == []
    reads["projectData"]["lookupTables"] = {"status": 403, "body": ""}
    assert lookup_parity.differences("sample", manifest, asked, reads, []) == []
    assert lookup_parity.differences("sample", manifest, asked, reads, [claim("locations")])[0].path.endswith("/unseen")
    del reads["projectData"]["lookupTables"]
    with pytest.raises(observations.RecordIncomplete, match="lookup definition list"):
        lookup_parity.differences("sample", manifest, asked, reads, [])


def test_lookup_names_claim_their_actual_fields_on_the_referenced_table():
    manifest = parity.manifest()
    objects = [
        {"tag": "meeting.sites", "is_global": True, "fields": [{"field_name": n} for n in ("site.id", "label", "名前")]},
        {"tag": "unused", "is_global": True, "fields": [{"field_name": "site.id"}]},
    ]
    reads = {"projectData": {
        "lookupTables": {"status": 200, "body": json.dumps({"objects": objects})},
        "fixtureRows": {"meeting.sites": {"status": 200, "body": json.dumps({"objects": []})}},
    }}
    asked = {"meeting.sites"}
    claims = [
        parity.Record("lookup-tables", "/meeting.sites/tag", None, lookup_parity.DOTTED_ENTRY, "held"),
        parity.Record("lookup-tables", "/meeting.sites/fields/0/field_name", None, lookup_parity.DOTTED_ENTRY, "held"),
        parity.Record("lookup-tables", "/meeting.sites/fields/2/field_name", None, lookup_parity.UNICODE_ENTRY, "held"),
    ]
    assert lookup_parity.differences("names", manifest, asked, reads, claims) == []
    borrowed = parity.Record("lookup-tables", "/unused/fields/0/field_name", None, lookup_parity.DOTTED_ENTRY, "held")
    found = lookup_parity.differences("names", manifest, asked, reads, [claims[0], claims[2], borrowed])
    assert [one.at for one in found] == [
        "/lookup-model:TypeField.name/unclaimed@lookup-tables/meeting.sites/fields/0/field_name",
        "/lookup-model:TypeField.name/unseen@lookup-tables/unused/fields/0/field_name",
    ]


def _rich_reads(*, is_global=True, attribute_on_every_row=True, details=True):
    """HQ's answers for one table ``crops`` shaped as ``hq-lookup-data``'s: ``name`` with the property ``lang``
    and two values a row, the row attribute ``code``, and ``note`` held, held with no value, not held and empty."""
    definition = {
        "id": "a" * 32,
        "tag": "crops",
        "is_global": is_global,
        "fields": [{"field_name": "id", "properties": []}, {"field_name": "name", "properties": ["lang"]},
                   {"field_name": "note", "properties": []}],
        "item_attributes": ["code"],
    }

    def values(*texts, lang=None):
        return {"field_list": [{"field_value": text, "properties": {"lang": lang} if lang else {}} for text in texts]}

    notes = (["Grows fast"], [], None, [""])
    rows = []
    for index, note in enumerate(notes):
        fields = {"id": values(f"crop{index}"), "name": values("En", "Hi", lang="en")}
        if note is not None:
            fields["note"] = values(*note)
        rows.append({"id": f"{index:032x}", "fixture_type": "crops", "fields": fields})
    detail = {
        row["id"]: {"status": 200, "body": json.dumps(
            {"id": row["id"], "item_attributes": {"code": f"c{index}"} if attribute_on_every_row or index else {}}
        )}
        for index, row in enumerate(rows)
    }
    data = {
        "lookupTables": {"status": 200, "body": json.dumps({"objects": [definition]})},
        "fixtureRows": {"crops": {"status": 200, "body": json.dumps({"objects": rows})}},
    }
    if details:
        data["fixtureDetails"] = detail
    return {"projectData": data}


RICH_CLAIMS = [
    parity.Record("lookup-tables", "/crops/fields/1/properties", None, lookup_parity.FIELD_VALUES_ENTRY, "held"),
    parity.Record("lookup-tables", "/crops/fields/2", None, lookup_parity.CELL_ABSENCE_ENTRY, "held"),
    parity.Record("lookup-tables", "/crops/item_attributes", None, lookup_parity.ROW_ATTRIBUTES_ENTRY, "held"),
]


def test_a_rich_tables_content_classes_are_read_off_hqs_answers():
    """The three content classes land where HQ's definition and rows put them, a missing or misplaced claim is one
    difference, and a table the reading holds no rows of, or whose restore HQ cannot write, expects none."""
    manifest = parity.manifest()
    asked = {"crops"}
    assert lookup_parity.differences("rich", manifest, asked, _rich_reads(), RICH_CLAIMS) == []
    found = lookup_parity.differences("rich", manifest, asked, _rich_reads(), RICH_CLAIMS[:1] + [
        parity.Record("lookup-tables", "/crops/fields/1", None, lookup_parity.CELL_ABSENCE_ENTRY, "held"),
    ])
    assert [one.at for one in found] == [
        "/lookup-model:LookupTableRow.fields/unseen@lookup-tables/crops/fields/1",
        "/lookup-model:LookupTableRow.fields/unclaimed@lookup-tables/crops/fields/2",
        "/lookup-model:LookupTable.item_attributes/unclaimed@lookup-tables/crops/item_attributes",
    ]
    # Rows HQ keeps per owner are no rows the reading holds; a row without the attribute makes HQ's restore raise.
    for reads in (_rich_reads(is_global=False), _rich_reads(attribute_on_every_row=False)):
        assert lookup_parity.differences("rich", manifest, asked, reads, []) == []
    with pytest.raises(observations.RecordIncomplete, match="detail of a crops row"):
        lookup_parity.differences("rich", manifest, asked, _rich_reads(details=False), [])


def test_a_plain_table_with_every_field_in_every_row_has_no_content_class():
    manifest = parity.manifest()
    tables = [{"tag": "plain", "is_global": True, "fields": [{"field_name": "code", "properties": []}]}]
    reads = {"projectData": {
        "lookupTables": {"status": 200, "body": json.dumps({"objects": tables})},
        "fixtureRows": {"plain": {"status": 200, "body": json.dumps({"objects": [{"id": "1", "fields": {"code": ""}}]})}},
    }}
    assert lookup_parity.differences("plain", manifest, {"plain"}, reads, []) == []
    reads["projectData"]["fixtureRows"]["plain"]["body"] = json.dumps({"objects": [{"id": "1", "fields": {}}]})
    assert [one.at for one in lookup_parity.differences("plain", manifest, {"plain"}, reads, [])] == [
        "/lookup-model:LookupTableRow.fields/unclaimed@lookup-tables/plain/fields/0",
    ]


def test_lookup_parity_holds_large_tables_to_the_same_observations_across_pages():
    table = {"id": "table", "tag": "clinic.codes", "is_global": True, "fields": [{"field_name": "code"}]}
    def page(start, rows, total):
        return {"status": 200, "body": json.dumps({
            "meta": {"offset": start, "total_count": total, "next": "?more" if start + len(rows) < total else None},
            "objects": rows,
        })}
    count = 5001
    by_offset = {start: page(start, [{"id": str(i), "fields": {"code": str(i)} if i + 1 < count else {}}
                                     for i in range(start, min(start + 1000, count))], count)
                 for start in range(0, count, 1000)}
    pages = {f"fixture-page-table-{offset}": answer for offset, answer in by_offset.items() if offset}
    data = {"lookupTables": page(0, [table], 1), "fixtureRows": {table["tag"]: by_offset[0]}, "lookupPages": pages}
    found = lookup_parity.differences("paged", parity.manifest(), {table["tag"]}, {"projectData": data}, [])
    assert {d.at for d in found} == {
        "/lookup-model:LookupTable.tag/unclaimed@lookup-tables/clinic.codes/tag",
        "/lookup-model:LookupTableRow.fields/unclaimed@lookup-tables/clinic.codes/fields/0",
    }
    # A denial on another referenced table's second page stops the production read
    # before it can adopt either table, including the otherwise complete large one.
    other = {**table, "id": "other", "tag": "workers.offices"}
    data["lookupTables"] = page(0, [table, other], 2)
    data["fixtureRows"][other["tag"]] = page(0, [{"id": "a", "fields": {"code": "a"}}], 2)
    pages["fixture-page-other-1"] = {"status": 403, "body": ""}
    assert lookup_parity.differences("paged", parity.manifest(), {table["tag"], other["tag"]}, {"projectData": data}, []) == []
    del pages["fixture-page-table-5000"]
    with pytest.raises(observations.RecordIncomplete, match="offset 5000"):
        lookup_parity.differences("paged", parity.manifest(), {table["tag"]}, {"projectData": data}, [])


def _use(standing=HELD, entries=()):
    return parity.Decided(Use(KEY, "app.json", WHERE), standing, tuple(entries))


def _log(*records):
    return "".join(
        json.dumps({"artifact": "app.json", "where": WHERE, "key": KEY, "entry": entry, "standing": standing}) + "\n"
        for entry, standing in records
    )


def _whats(found):
    return [difference.path.rpartition("/")[2] for difference in found]


def test_an_agreeing_pair_is_no_difference():
    assert parity.join([_use()], _log((HELD_ENTRY.id, "held")), held=MANIFEST) == []
    assert parity.unseen([_use().use], _log((HELD_ENTRY.id, "held"))) == []


def test_a_claim_naming_an_allowing_entry_whose_keys_lack_the_use_s_key_is_entry():
    assert _whats(parity.join([_use()], _log((OTHER_HELD.id, "held")), held=MANIFEST)) == ["entry"]


def test_a_held_claim_on_a_use_the_lane_refuses_is_standing():
    use = _use(REFUSED, (REFUSED_ENTRY,))
    assert _whats(parity.join([use], _log((REFUSED_ENTRY.id, "held")), held=MANIFEST)) == ["standing"]


def test_a_use_with_no_record_at_its_place_is_unclaimed():
    found = parity.join([_use()], "", held=MANIFEST)
    assert [(d.artifact, d.path) for d in found] == [("claims@A", f"/{KEY}/unclaimed")]


def test_a_record_with_no_use_at_its_place_is_unseen():
    found = parity.unseen([], _log((HELD_ENTRY.id, "held")))
    assert [(d.artifact, d.path) for d in found] == [("claims@A", f"/{KEY}/unseen")]


PARENT = "/modules/0"
CHILD_KEY = "schema:Module.case_details"


def _record(entry, standing, where=WHERE, key=KEY):
    return json.dumps({"artifact": "app.json", "where": where, "key": key, "entry": entry, "standing": standing})


def _judged(uses, log, entries):
    """A variant judged as the lane judges one: its row's own uses (``row_uses``) joined to its claim log."""
    return parity.join(parity.row_uses(uses, log, entries, held=MANIFEST), log, held=MANIFEST)


def test_a_variant_s_use_refused_under_its_row_s_entry_with_no_record_fails():
    use = _use(REFUSED, (REFUSED_ENTRY,))
    assert parity.row_uses([use], "", [REFUSED_ENTRY.id]) == [use]
    assert _whats(_judged([use], "", [REFUSED_ENTRY.id])) == ["unclaimed"]
    # A composed finding's entry is the row's too.
    assert _whats(_judged([use], "", ["planted/first-finding", REFUSED_ENTRY.id])) == ["unclaimed"]
    assert _judged([use], _record(REFUSED_ENTRY.id, "fix-in-hq") + "\n", [REFUSED_ENTRY.id]) == []


def test_a_held_use_beneath_a_thing_the_reader_refuses_whole_is_not_judged_on_a_variant():
    # The refusal stands at the thing; the held structural use beneath it has no record of its own.
    beneath = parity.Decided(Use(CHILD_KEY, "app.json", f"{PARENT}/case_details"), HELD, ())
    log = _record(REFUSED_ENTRY.id, "fix-in-hq", where=PARENT) + "\n"
    assert parity.row_uses([beneath], log, [REFUSED_ENTRY.id]) == []
    assert _judged([beneath], log, [REFUSED_ENTRY.id]) == []
    # Joined as a base's use is, it would be unclaimed: that is what a variant leaves out.
    assert _whats(parity.join([beneath], log, held=MANIFEST)) == ["unclaimed"]


def test_a_use_the_lane_holds_where_the_reader_refuses_the_row_s_class_is_judged():
    use = _use()
    log = _record(REFUSED_ENTRY.id, "fix-in-hq") + "\n"
    assert parity.row_uses([use], log, [REFUSED_ENTRY.id]) == [use]
    assert _whats(_judged([use], log, [REFUSED_ENTRY.id])) == ["standing"]
    # A use refused under another row's entry is that row's to judge.
    other = _use(REFUSED, (OTHER_REFUSED,))
    assert parity.row_uses([other], "", [REFUSED_ENTRY.id]) == []


def test_a_held_use_whose_record_names_a_class_the_lane_leaves_to_the_bar_is_not_judged():
    # The lane's held is no verdict on a class it never reads; the row's own finding holds the variant.
    use = _use()
    log = _record(BAR_ENTRY.id, "fix-in-hq") + "\n"
    assert parity.left_to_the_bar(MANIFEST, BAR_ENTRY.id, KEY)
    assert parity.row_uses([use], log, [BAR_ENTRY.id], held=MANIFEST) == []
    # A class the lane reads is judged there, and a key every entry naming is the bar's is the bar's own.
    assert not parity.left_to_the_bar(MANIFEST, REFUSED_ENTRY.id, KEY)
    assert not parity.left_to_the_bar(MANIFEST, ONLY_BAR.id, BAR_KEY)
    bar_use = parity.Decided(Use(BAR_KEY, "app.json", "/modules/0/module_filter"), manifest_usage.BAR, (ONLY_BAR,))
    assert parity.row_uses([bar_use], "", [ONLY_BAR.id], held=MANIFEST) == [bar_use]


def test_a_variant_s_refused_use_claimed_under_another_entry_is_entry():
    use = _use(REFUSED, (REFUSED_ENTRY,))
    assert _whats(parity.join([use], _log((OTHER_REFUSED.id, "fix-in-hq")), held=MANIFEST)) == ["entry"]
    # Claimed under the entry the lane's standing rests on, it agrees.
    assert parity.join([use], _log((REFUSED_ENTRY.id, "fix-in-hq")), held=MANIFEST) == []


def test_a_use_every_read_class_rules_out_beside_the_bar_s_class_is_judged_as_the_bar_s():
    # The lane's standing is the bar's, resting on the bar's entry (manifest_usage.standing): a variant whose
    # reader refuses it there agrees, and one whose reader holds it does not.
    use = _use(manifest_usage.BAR, (BAR_ENTRY,))
    assert parity.row_uses([use], "", [BAR_ENTRY.id], held=MANIFEST) == [use]
    assert _judged([use], _record(BAR_ENTRY.id, "fix-in-hq") + "\n", [BAR_ENTRY.id]) == []
    assert _whats(_judged([use], _record(HELD_ENTRY.id, "held") + "\n", [BAR_ENTRY.id])) == ["standing"]


SESSION_READ = "instance('commcaresession')/session/data/case_id != ''"
FORM_XML = (
    '<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/2002/xforms"><h:head><h:title>F</h:title>'
    '<model><instance><data xmlns="http://openrosa.org/formdesigner/F"/></instance></model></h:head><h:body/></h:html>'
)
LINKING_APP = {
    "doc_type": "Application",
    "langs": ["en"],
    "_attachments": {"f.xml": FORM_XML},
    "modules": [
        {
            "doc_type": "Module",
            "unique_id": "m",
            "case_type": "patient",
            "forms": [
                {
                    "doc_type": "Form",
                    "unique_id": "f",
                    "form_links": [{"doc_type": "FormLink", "xpath": SESSION_READ, "form_id": "f"}],
                }
            ],
        }
    ],
}
SESSION_PARSE = {
    "functions": [],
    "custom": [],
    "roots": ["instance"],
    "instancePaths": [{"instance": "commcaresession", "steps": ["session", "data", "case_id"]}],
    "expressions": [],
    "axes": [],
    "tests": [],
    "tokens": [],
}


def _built(datum_id):
    """A suite HQ built of the app: the form's entry, writing ``datum_id`` before it opens the form."""
    return etree.fromstring(
        '<suite><entry><form>http://openrosa.org/formdesigner/F</form><command id="m0-f0"/><session>'
        f'<datum id="{datum_id}" nodeset="x" value="./@case_id"/></session></entry></suite>'
    )


def _session_read(entry_suites):
    readings = manifest_usage.Readings(
        questions={hashlib.sha256(FORM_XML.encode("utf-8")).hexdigest(): {"questions": []}},
        expressions={SESSION_READ: SESSION_PARSE},
        strings={},
        csql={},
        trees={},
        conditions={},
        media={},
    )
    found = parity.source_uses(LINKING_APP, readings=readings, entry_suites=entry_suites)
    where = "/modules/0/forms/0/form_links/0/xpath"
    [use] = [use for use in found.uses if use.where == where and use.key.startswith("session-path:")]
    standing, entries = manifest_usage.standing(parity.manifest(), use)
    decided, _ = parity.decided_uses(found)
    return standing, {entry.id for entry in entries}, any(one.use is use for one in decided)


def test_a_session_read_is_decided_against_the_suite_hq_built_as_the_manifest_check_decides_it():
    """Contract: parity reads a form link's session read with the suite HQ built of A beside the app's forms
    (``source_uses``' ``entry_suites``), as the manifest check reads A (``manifest_usage.export_uses``): a read the
    form's entry does not supply is refused and judged, one it supplies is held, and only with no suite beside the
    app is the read undecided. A held read stays unjudged, since a HELD-NEW class of its key has no reader
    (``parity.decides``). The plausible failure: parity over a base with no suite beside the app, where
    ``datum_not_supplied`` cannot say, so a read no entry supplies is never held to the reader's record of it."""
    assert _session_read(())[0] == manifest_usage.UNDECIDED
    assert _session_read((_built("case_id"),))[0] == HELD
    standing, entries, decided = _session_read((_built("other_id"),))
    assert (standing, decided) == (REFUSED, True)
    assert "expressions-and-data/session-data-datum-the-entry-does-not-supply" in entries


def _hq_plain_source():
    """The retained source answer of the base ``hq-plain`` (``proof/hq-apps/hq-plain/app-source.json``), parsed."""
    answer = Path(__file__).resolve().parents[1] / "hq-apps" / "hq-plain" / "app-source.json"
    return json.loads(json.loads(answer.read_text(encoding="utf-8"))["body"])


def test_a_variant_s_added_uses_are_the_one_its_change_makes_and_none_for_its_base_again():
    """A variant contributes its own collection and leaves, once, with the class of each changed value."""
    base = _hq_plain_source()
    assert parity.added_uses(base, copy.deepcopy(base)) == []
    variant = copy.deepcopy(base)
    variant["modules"][0]["forms"][1]["custom_icons"] = [
        {"doc_type": "CustomIcon", "form": "other", "text": {"en": "New"}, "xpath": ""}
    ]
    where = "/modules/0/forms/1/custom_icons"
    assert [(row.use, row.standing, [entry.id for entry in row.entries]) for row in parity.added_uses(base, variant)] == [
        (Use("schema:Form.custom_icons", "app.json", where), manifest_usage.HELD, []),
        (Use("schema:CustomIcon.form", "app.json", where + "/0/form"), manifest_usage.REFUSED,
         ["menus-and-case-lists/custom-icon-form-other-than-badge"]),
        (Use("schema:CustomIcon.text", "app.json", where + "/0/text"), manifest_usage.HELD, []),
        (Use("schema:CustomIcon.xpath", "app.json", where + "/0/xpath"), manifest_usage.HELD, []),
    ]
    assert parity.added_uses(variant, copy.deepcopy(variant)) == []


def test_an_opening_value_reading_the_ordered_counts_is_decided_from_its_expression():
    """Contract: an advanced form's opening value that counts the ordered companion lookup counts is decided HELD
    under ``expressions-and-data/companion-lookup-counts`` from the retained expression, as the observed lane's value
    class (``ordered_lookup_counts``) decides it, so the row is judged against the reader's record at the datum's
    function. The plausible failure: the variant check drops a session expression it reads no Core parse of, and
    the row is decided by nothing (``hq-advanced/opening-value-reads-the-companion-lookup-counts``); the same read
    by a path the class does not hold stays undecided."""
    root = Path(__file__).resolve().parents[1]
    rows = json.loads((root / "matrix/variants.json").read_text(encoding="utf-8"))
    by_id = {row["id"]: row for row in rows}
    row = by_id["hq-advanced/opening-value-reads-the-companion-lookup-counts"]
    answer = root / "hq-apps" / row["base"] / "app-source.json"
    base = json.loads(json.loads(answer.read_text(encoding="utf-8"))["body"])
    entry = row["entry"]

    def changed(one):
        variant = copy.deepcopy(base)
        variant["modules"][1]["forms"][0]["arbitrary_datums"] = copy.deepcopy(one["change"]["value"])
        return variant

    where = "/modules/1/forms/0/arbitrary_datums/0/datum_function"
    use = Use("session-path:session/data/fingerprintquery", "app.json", where)
    uses, differences = parity.variant_differences(base, changed(row), [], [entry])
    assert [(one.use.key, one.use.where, one.standing, [item.id for item in one.entries]) for one in uses] == [
        (use.key, where, HELD, [entry]),
    ]
    assert _whats(differences) == ["unclaimed"]
    claimed = parity.Record("app.json", where, use.key, entry, "held")
    assert parity.variant_differences(base, changed(row), [claimed], [entry])[1] == []
    other = by_id["hq-advanced/opening-value-reads-the-companion-lookup-counts-by-another-path"]
    assert parity.variant_differences(base, changed(other), [], [entry])[0] == []


def test_a_positive_class_an_allowing_entry_shadows_decides_its_row_s_use():
    """Contract: a use a row's own positive HELD class proves is decided under that class even where an allowing
    entry names the key, which ``manifest_usage.standing`` reads first, so the row whose change makes the class is
    judged against the reader's record of it. The plausible failure: the use is held alike, with no entry, in the base
    and the variant, so ``added_uses`` finds nothing and the row is decided by nothing
    (``hq-media/translation-overrides-a-menu-icon-without-a-map-entry``)."""
    root = Path(__file__).resolve().parents[1]
    rows = json.loads((root / "matrix/variants.json").read_text(encoding="utf-8"))
    row = next(row for row in rows if row["id"] == "hq-media/translation-overrides-a-menu-icon-without-a-map-entry")
    answer = root / "hq-apps" / row["base"] / "app-source.json"
    base = json.loads(json.loads(answer.read_text(encoding="utf-8"))["body"])
    entry = row["entry"]
    variant = copy.deepcopy(base)
    variant["translations"] = copy.deepcopy(row["change"]["value"])
    use = Use("schema:Application.translations", "app.json", "/translations")

    uses, differences = parity.variant_differences(base, variant, [], [entry])
    assert [(one.use, one.standing, [item.id for item in one.entries]) for one in uses] == [(use, HELD, [entry])]
    assert _whats(differences) == ["unclaimed"]
    claimed = parity.Record("app.json", "/translations", use.key, entry, "held", "/translations/en/modules.m0.icon")
    assert parity.variant_differences(base, variant, [claimed], [entry])[1] == []
    # The module's own icon is no override, so the class proves nothing and the row's use is the base's.
    own = copy.deepcopy(base)
    own["translations"] = {"en": {"modules.m0.icon": base["modules"][0]["media_image"]["en"]}}
    assert parity.added_uses(base, own, entries=[entry]) == []


def test_a_retained_location_write_needs_a_claim_on_its_own_update_member():
    root = Path(__file__).resolve().parents[1]
    rows = json.loads((root / "matrix/variants.json").read_text(encoding="utf-8"))
    row = next(row for row in rows if row["id"] == "hq-case-management/location-id-write")
    answer = root / "hq-apps" / row["base"] / "app-source.json"
    base = json.loads(json.loads(answer.read_text(encoding="utf-8"))["body"])
    change = row["change"]
    variant = copy.deepcopy(base)
    update = variant["modules"][1]["forms"][0]["actions"]["update_case"]["update"]
    update["location_id"] = change["value"]
    where = "/modules/1/forms/0/actions/update_case/update"
    member = where + "/location_id"
    entry = parity.LOCATION_WRITE
    key = parity.LOCATION_UPDATE_KEY
    assert row["entry"] == entry and change["pointer"] == member

    def verdict(claims):
        return parity.variant_differences(base, variant, claims, [entry])

    uses, differences = verdict([])
    assert [(one.use.artifact, one.use.where, one.use.key, one.standing, one.at) for one in uses] == [
        ("app.json", where, key, HELD, member),
    ]
    assert _whats(differences) == ["unclaimed"]
    exact = parity.Record("app.json", where, key, entry, "held", member)
    assert verdict([exact]) == (uses, [])
    sibling = parity.Record("app.json", where, key, entry, "held", where + "/status_note")
    assert _whats(verdict([sibling])[1]) == ["entry"]
    assert parity.added_uses(variant, copy.deepcopy(variant), entries=[entry]) == []


def test_a_retained_search_count_reads_the_missing_child_of_a_flat_property():
    root = Path(__file__).resolve().parents[1]
    rows = json.loads((root / "matrix/variants.json").read_text(encoding="utf-8"))
    row = next(row for row in rows if row["id"] == "hq-search/required-counting-a-case-list-with-a-nested-property-comparison")
    answer = root / "hq-apps" / row["base"] / "app-source.json"
    base = json.loads(json.loads(answer.read_text(encoding="utf-8"))["body"])
    variant = copy.deepcopy(base)
    prompt = copy.deepcopy(row["change"]["value"])
    variant["modules"][0]["search_config"]["properties"][1] = prompt
    entry = parity.SEARCH_REQUIRED_CASE_COUNT
    where = row["change"]["pointer"] + "/required"
    key = "schema:CaseSearchProperty.required"

    uses, differences = parity.variant_differences(base, variant, [], [entry])
    assert [(use.use, use.standing, [item.id for item in use.entries]) for use in uses] == [
        (Use(key, "app.json", where), HELD, [entry]),
    ]
    assert _whats(differences) == ["unclaimed"]
    assert parity.variant_differences(base, variant, [
        parity.Record("app.json", where, key, entry, "held"),
    ], [entry])[1] == []
    assert set(_whats(parity.variant_differences(base, variant, [
        parity.Record("app.json", where, key, entry, "not-yet"),
    ], [entry])[1])) == {"standing"}

    original = prompt["required"]["test"]
    prompt["required"]["test"] = original.replace("household/village", "index/household")
    assert parity.variant_differences(base, variant, [], [entry])[0] == uses
    assert parity.variant_differences(base, variant, [
        parity.Record("app.json", where, key, entry, "held"),
    ], [entry])[1] == []
    for other in (
        original.replace("household/village", "index/household/reference"),
        original.replace("household/village", "attachments/village"),
        original.replace("household/village", "household//village"),
        original.replace("household/village", "household/village/name"),
        original.replace(" > 0", " >= 0"),
    ):
        prompt["required"]["test"] = other
        assert parity.variant_differences(base, variant, [], [entry]) == ([], [])


def test_each_private_language_and_alias_needs_a_claim_at_its_own_position():
    from proof.checks.manifest_usage import app_json_uses, Uses

    manifest = parity.manifest()
    key = "schema:Application.langs"
    source = {"doc_type": "Application", "langs": ["eng", "en", "qaa", "qtz", "fra", "qua"]}
    found = Uses()
    app_json_uses(source, manifest, "app.json", found, authored=True)
    uses = [one for one in parity.decided_uses(found, manifest)[0] if one.at]
    assert [one.at for one in uses] == ["/langs/0", "/langs/2", "/langs/3"]
    claims = [parity.Record("app.json", "/langs", key, parity.PROJECT_LANGUAGE, "held", one.at) for one in uses]
    assert parity.join(uses, claims) == []
    # Moving the alias's own claim onto the registered English sibling cannot witness the alias.
    moved = parity.Record("app.json", "/langs", key, parity.PROJECT_LANGUAGE, "held", "/langs/1")
    assert _whats(parity.join(uses, [moved, *claims[1:]])) == ["entry"]
    assert _whats(parity.join(uses, claims[1:])) == ["entry"]


ATTRIBUTE_KEY = "xform:input@appearance"
TOKEN_KEY = "appearance:web-apps/ethiopian"
ROW_KEY = "appearance:web-apps/\\d+-per-row(\\s|$)"
WHOLE_ROW = Entry("planted/multi-token", "HELD", "multi-token")
TOKEN_ROW = Entry("planted/date-ethiopian", "HELD")
PER_ROW_ROW = Entry("planted/per-row", "HELD")
REFUSED_ROW = Entry("planted/per-row-refused", "REFUSED", "per-row-class", ("runtime-reads-otherwise",))
APPEARANCES = Manifest(
    items={},
    gated=frozenset(),
    entries={
        ATTRIBUTE_KEY: (WHOLE_ROW,),
        TOKEN_KEY: (TOKEN_ROW,),
        ROW_KEY: (PER_ROW_ROW, REFUSED_ROW),
        KEY: (HELD_ENTRY,),
    },
    readers={},
)
APPEARANCE = "/h:html/h:body[1]/input[2]/@appearance"


def _at_appearance(key, standing=HELD, entries=(), where=APPEARANCE):
    return parity.Decided(Use(key, "form:0.0", where), standing, tuple(entries))


def _appearance_log(key, entry, standing="held", where=APPEARANCE):
    return (
        json.dumps({"artifact": "form:0.0", "where": where, "key": key, "entry": entry, "standing": standing}) + "\n"
    )


def _row(row):
    return lambda use: row


def test_an_appearance_is_joined_once_on_the_row_the_lane_puts_its_value_in():
    uses = [_at_appearance(ATTRIBUTE_KEY), _at_appearance(TOKEN_KEY), _at_appearance(ROW_KEY)]
    # The reader's record under that row claims the value, whatever keys the lane's token uses name.
    token = _appearance_log(TOKEN_KEY, TOKEN_ROW.id)
    assert parity.join(uses, token, held=APPEARANCES, row_of=_row(TOKEN_ROW.id)) == []
    whole = _appearance_log(ATTRIBUTE_KEY, WHOLE_ROW.id)
    assert parity.join(uses, whole, held=APPEARANCES, row_of=_row(WHOLE_ROW.id)) == []
    # A record under another row, even one naming the same keys, is the wrong row: one difference for the attribute.
    found = parity.join(uses, whole, held=APPEARANCES, row_of=_row(TOKEN_ROW.id))
    assert [(d.path, _whats([d])) for d in found] == [(f"/{ATTRIBUTE_KEY}/entry", ["entry"])]
    # No record at all is unclaimed.
    assert _whats(parity.join(uses, "", held=APPEARANCES, row_of=_row(TOKEN_ROW.id))) == ["unclaimed"]
    # A row refused where the reader holds the value, or the reverse, is the standing.
    refusing = _appearance_log(ROW_KEY, REFUSED_ROW.id, "held")
    assert _whats(parity.join(uses, refusing, held=APPEARANCES, row_of=_row(REFUSED_ROW.id))) == ["standing"]
    refused = _appearance_log(ROW_KEY, REFUSED_ROW.id, "never")
    assert parity.join(uses, refused, held=APPEARANCES, row_of=_row(REFUSED_ROW.id)) == []
    # The rule is an appearance's alone: a use at any other place is joined on its own key.
    other = [parity.Decided(Use(TOKEN_KEY, "app.json", WHERE), HELD, ())]
    assert _whats(parity.join(other, _log((HELD_ENTRY.id, "held")), held=APPEARANCES, row_of=_row(TOKEN_ROW.id))) == [
        "unclaimed"
    ]


def test_an_appearance_the_lane_does_not_decide_is_reported_and_not_joined():
    undecided = []
    uses = [_at_appearance(ATTRIBUTE_KEY), _at_appearance(TOKEN_KEY)]
    assert parity.join(uses, "", held=APPEARANCES, row_of=_row(None), undecided=undecided) == []
    assert undecided == [f"form:0.0{APPEARANCE}="]
    # An appearance none of whose uses the lane decides is judged through the uses it extracted.
    extracted = [Use(TOKEN_KEY, "form:0.0", APPEARANCE)]
    found = parity.join([], "", held=APPEARANCES, row_of=_row(TOKEN_ROW.id), extracted=extracted)
    assert _whats(found) == ["unclaimed"]


def test_saved_search_group_heading_uses_only_a_valid_grouped_layout():
    entry = "application-and-settings/translations-generated-wording"
    key = "search_property.m0.group_header_0"
    head = {"doc_type": "CaseSearchProperty", "is_group": True, "name": "group_header_0",
            "group_key": "group_header_0", "label": {"en": "Search fields"}}
    field = {"doc_type": "CaseSearchProperty", "name": "name", "group_key": "group_header_0",
             "label": {"en": "Name"}}
    outside = {"doc_type": "CaseSearchProperty", "name": "unassigned", "label": {"en": "Unassigned"}}
    base = {"doc_type": "Application", "langs": ["en"], "translations": {}, "modules": [{
        "doc_type": "Module", "case_type": "client", "search_config": {
            "doc_type": "CaseSearch", "properties": [field],
        },
    }]}
    variant = copy.deepcopy(base)
    variant["translations"] = {"en": {key: "Find a client"}}
    rows = variant["modules"][0]["search_config"]["properties"]
    rows.insert(0, head)
    uses, differences = parity.variant_differences(base, variant, "", [entry])
    assert [(use.standing, use.at) for use in uses] == [(HELD, f"/translations/en/{key}")]
    assert _whats(differences) == ["unclaimed"]
    for malformed in ([head, field, outside], [head, outside, field], [field, head]):
        rows[:] = malformed
        assert parity.variant_differences(base, variant, "", [entry]) == ([], [])


    legacy_key = "search_property.m0.group_header_8"
    variant["translations"] = {"en": {legacy_key: "Find a client"}}
    legacy = {**head, "name": "group_header_8", "group_key": "group_header_8"}
    member = {**field, "group_key": "group_header_8"}
    rows[:] = [legacy, member]
    uses, differences = parity.variant_differences(base, variant, "", [entry])
    assert [(use.standing, use.at) for use in uses] == [(HELD, f"/translations/en/{legacy_key}")]
    assert _whats(differences) == ["unclaimed"]
    rows[:] = [legacy, {**member, "name": "group_header_0"}]
    # Pinned Web Apps shows both the legacy heading and the prompt whose
    # name occupies the first positional key. Only the saved legacy key
    # belongs to this heading's translation.
    variant["translations"]["en"][key] = "The prompt wording"
    uses, differences = parity.variant_differences(base, variant, "", [entry])
    assert [(use.standing, use.at) for use in uses] == [(HELD, f"/translations/en/{legacy_key}")]
    assert _whats(differences) == ["unclaimed"]


@pytest.mark.parametrize(
    "entry,variant_id,key,artifact,where,standing,member",
    [
        (
            "menus-and-case-lists/detail-auto-select-multi-select", "hq-plain/auto-select-on-a-multi-select-list",
            "schema:Detail.auto_select", "app.json", "/modules/0/case_details/short/auto_select", HELD, None,
        ),
        (
            parity.LOCATION_WRITE, "hq-case-management/location-id-write",
            "schema:UpdateCaseAction.update", "app.json",
            "/modules/1/forms/0/actions/update_case/update", HELD, "location_id",
        ),
        (
            parity.HYPHEN_TAG, "hq-advanced/tag-with-a-hyphen",
            "schema:LoadUpdateAction.case_tag", "app.json",
            "/modules/1/forms/0/actions/load_update_cases/1/case_tag", HELD, None,
        ),
        (
            parity.SHADOW_LOAD, "hq-advanced/shadow-form",
            "schema:ShadowForm.extra_actions", "app.json",
            "/modules/1/forms/1/extra_actions", REFUSED, None,
        ),
        (
            parity.SUPPLY_POINT, "hq-advanced/supply-point-id-from-a-computed-datum",
            "session-path:session/data/*", "form:1.0",
            "/h:html/h:head[1]/model[1]/bind[3]/@relevant", HELD, None,
        ),
        (
            parity.PARENT_FOLLOW_UP, "hq-case-management/registration-by-a-parent-follow-up",
            "schema:Module.case_list_form", "app.json", "/modules/1/case_list_form", HELD, None,
        ),
        (
            parity.CHILD_REGISTRATION, "hq-case-management/registration-of-a-child-case",
            "schema:Module.case_list_form", "app.json", "/modules/1/case_list_form", HELD, None,
        ),
        (
            parity.ADVANCED_REGISTRATION, "hq-case-lists/registration-on-an-advanced-list",
            "schema:AdvancedModule.case_list_form", "app.json", "/modules/1/case_list_form", HELD, None,
        ),
    ],
)
def test_retained_variants_decide_the_specific_source_fact(
    monkeypatch, entry, variant_id, key, artifact, where, standing, member
):
    root = Path(__file__).resolve().parents[1]
    row = next(row for row in json.loads((root / "matrix/variants.json").read_text()) if row["id"] == variant_id)
    base, variant = _retained_variant_sources(root, row, monkeypatch)

    assert row["entry"] == entry
    uses, differences = parity.variant_differences(base, variant, [], [entry])
    assert [(one.use.key, one.use.artifact, one.use.where, one.standing, one.at) for one in uses] == [
        (key, artifact, where, standing, f"{where}/{member}" if member else None),
    ]
    assert [difference.path for difference in differences] == [f"/{parity.pointer_token(key)}/unclaimed"]


def _retained_variant_sources(root, row, monkeypatch):
    from types import SimpleNamespace

    from proof.matrix import ops, registry

    source = root / "hq-apps" / row["base"] / "app-source.json"
    base = json.loads(json.loads(source.read_text())["body"])
    variant = copy.deepcopy(base)

    def set_form_source(authoring, app_id, menu, form, transform, **kwargs):
        filename = variant["modules"][menu]["forms"][form]["unique_id"] + ".xml"
        xml = variant["_attachments"][filename]
        root = etree.fromstring(xml.encode())
        returned = transform(root, SimpleNamespace(source=xml))
        variant["_attachments"][filename] = returned if isinstance(returned, str) else etree.tostring(root, encoding="unicode")

    def set_json(authoring, app_id, pointer, value):
        ops.set_at(variant, pointer, ops.resolve_references(value, ops.ids_at(variant)))

    monkeypatch.setattr(ops, "set_form_source", set_form_source)
    monkeypatch.setattr(ops, "set_json", set_json)
    change = row["change"]
    if change["op"] == "named":
        registry.named_change(change["name"])(None, "fixture")
    else:
        set_json(None, "fixture", change["pointer"], change["value"])

    return base, variant


@pytest.mark.parametrize("name, entry, standing, keys", [
    ("finished-after-a-time-finer-than-a-millisecond", parity.FORM_ORDERING, HELD,
     ["xpath-expr:XPathCmpExpr", "xpath-token:GT"]),
    ("time-ordered-comparison", parity.CLOCK_ORDERING, REFUSED, ["xpath-expr:XPathCmpExpr"]),
])
def test_ordering_parity_keeps_timestamp_text_and_refuses_a_clock(monkeypatch, name, entry, standing, keys):
    """A colon inside a timestamp must not turn the timestamp into a time-of-day refusal."""
    root = Path(__file__).resolve().parents[1]
    row = next(row for row in json.loads((root / "matrix/variants.json").read_text())
               if row["id"] == f"hq-expressions/{name}")
    assert row["entry"] == entry
    base, variant = _retained_variant_sources(root, row, monkeypatch)
    uses, differences = parity.variant_differences(base, variant, [], [entry])
    assert [point.use.key for point in uses] == keys
    assert _whats(differences) == ["unclaimed"] * len(keys)
    assert all(point.use.at.element.get("nodeset") == "/data/language" and point.standing == standing
               for point in uses)
    claims = [parity.Record(point.use.artifact, point.use.where, point.use.key, entry,
                            "held" if standing == HELD else "fix-in-hq") for point in uses]
    assert parity.variant_differences(base, variant, claims, [entry])[1] == []
    assert parity.added_uses(variant, copy.deepcopy(variant), entries=[entry]) == []

    # A path with no bind or instance node gives the independent check no evidence.
    filename = variant["modules"][0]["forms"][0]["unique_id"] + ".xml"
    xml = etree.fromstring(variant["_attachments"][filename].encode())
    [bind] = xml.xpath("//*[local-name()='bind'][@nodeset='/data/language']")
    bind.set("calculate", "if(/data/absent > '2020-01-01T10:00:00.1234', 'later', 'not later')")
    variant["_attachments"][filename] = etree.tostring(xml, encoding="unicode")
    assert parity.variant_differences(base, variant, [], [entry])[0] == []


def _opening_date_variant(monkeypatch):
    root = Path(__file__).resolve().parents[1]
    variant_id = "hq-case-management/save-to-case-date-opened-from-a-number-and-text"
    row = next(row for row in json.loads((root / "matrix/variants.json").read_text()) if row["id"] == variant_id)
    base, variant = _retained_variant_sources(root, row, monkeypatch)
    return base, variant, row["entry"]


@pytest.mark.parametrize("control", [
    None, "same-kind", "other-case", "other-case-type", "other-property", "multiple-choice", "callout",
    "type", "constraint", "relevant", "calculate", "retype",
    "commcare-user", "user-owner-mapping-case", "commcare-case-claim",
])
def test_opening_date_writers_need_both_selected_case_updates(monkeypatch, control):
    """One changed answer or target must stop the two forms from proving the mixed pair."""
    base, variant, entry = _opening_date_variant(monkeypatch)
    if control in ("commcare-user", "user-owner-mapping-case", "commcare-case-claim"):
        # Keep both labels aligned with the menu. The selected case must
        # still be an ordinary case for these two updates to form a pair.
        menu = variant["modules"][0]
        menu["case_type"] = control
        for index in (1, 2):
            filename = menu["forms"][index]["unique_id"] + ".xml"
            xml = etree.fromstring(variant["_attachments"][filename].encode())
            [block] = xml.xpath("//*[local-name()='opened']")
            block.set(f"{{{manifest_usage.VELLUM}}}case_type", control)
            variant["_attachments"][filename] = etree.tostring(xml, encoding="unicode")
    elif control:
        index = 2 if control in ("multiple-choice", "callout") else 1
        filename = variant["modules"][0]["forms"][index]["unique_id"] + ".xml"
        xml = etree.fromstring(variant["_attachments"][filename].encode())
        path = "/data/nova_operations/opened/case"
        if control == "multiple-choice":
            [answer] = xml.xpath("//*[local-name()='input' and @ref='/data/visit_note']")
            answer.tag = "{http://www.w3.org/2002/xforms}select"
        elif control == "callout":
            [answer] = xml.xpath("//*[local-name()='input' and @ref='/data/visit_note']")
            answer.set("appearance", "intent:visit_note")
            [bind] = xml.xpath("//*[@nodeset='/data/visit_note']")
            bind.set("type", "intent")
            [head] = xml.xpath("//*[local-name()='head']")
            etree.SubElement(head, "{http://opendatakit.org/xforms}intent", {
                "id": "visit_note", "class": "org.example.SCAN",
            })
        elif control == "same-kind":
            [answer] = xml.xpath("//*[@nodeset='/data/members']")
            answer.set("type", "xsd:string")
        elif control == "other-case":
            [target] = xml.xpath("//*[@nodeset=$path]", path=f"{path}/@case_id")
            target.set("calculate", "'other'")
        elif control == "other-case-type":
            # Keep both selected-case paths valid, but put the number on a separate type.
            [block] = xml.xpath("//*[local-name()='opened']")
            block.set(f"{{{manifest_usage.VELLUM}}}case_type", "member")
            menu = variant["modules"][0]
            variant["modules"].append({
                **menu, "unique_id": "other", "case_type": "member", "forms": [menu["forms"].pop(index)],
            })
        elif control == "retype":
            [update] = xml.xpath("//*[local-name()='opened']//*[local-name()='update']")
            etree.SubElement(update, "{http://commcarehq.org/case/transaction/v2}case_type")
            [model] = xml.xpath("//*[local-name()='model']")
            etree.SubElement(model, "{http://www.w3.org/2002/xforms}bind",
                             nodeset=f"{path}/update/case_type", calculate="'member'")
        elif control in ("type", "constraint", "relevant", "calculate"):
            [binding] = xml.xpath("//*[@nodeset=$path]", path=f"{path}/update/date_opened")
            binding.set(control, {"type": "xsd:int", "constraint": ". > 0", "relevant": "/data/members > 0",
                                  "calculate": "string(/data/members)"}[control])
        else:
            [leaf] = xml.xpath("//*[local-name()='date_opened']")
            leaf.tag = "{http://commcarehq.org/case/transaction/v2}visit_day"
            [binding] = xml.xpath("//*[@nodeset=$path]", path=f"{path}/update/date_opened")
            binding.set("nodeset", f"{path}/update/visit_day")
        variant["_attachments"][filename] = etree.tostring(xml, encoding="unicode")

    _check_opening_date_claims(base, variant, entry, paired=control is None)


@pytest.mark.parametrize("calculate, paired", [
    pytest.param("../../../../../members", True, id="relative-number-and-absolute-text"),
    pytest.param("current()/../../../../../members", True, id="current-number-and-absolute-text"),
    pytest.param("current()/../../../../../../data/members", False, id="current-above-data-root"),
    pytest.param("../../../../members", False, id="one-level-short"),
    pytest.param("../../../../../../data/members", False, id="above-data-root"),
    pytest.param("../../../../../visit_note/../members", False, id="parent-after-name"),
    pytest.param("../../../../../members[1]", False, id="filtered-answer"),
])
def test_opening_date_writer_reads_from_its_update_bind(monkeypatch, calculate, paired):
    """Only the first writer changes. Its path must reach the whole-number input directly."""
    base, variant, entry = _opening_date_variant(monkeypatch)
    filename = variant["modules"][0]["forms"][1]["unique_id"] + ".xml"
    xml = etree.fromstring(variant["_attachments"][filename].encode())
    [leaf] = xml.xpath("//*[@nodeset='/data/nova_operations/opened/case/update/date_opened']")
    leaf.set("calculate", calculate)
    variant["_attachments"][filename] = etree.tostring(xml, encoding="unicode")
    _check_opening_date_claims(base, variant, entry, paired=paired)


@pytest.mark.parametrize("count, default, preload, paired", [
    ("1", None, False, True), ("if(/data/visit_note = 'first', 1, 0)", None, False, True),
    ("2", None, False, False), ("if(/data/visit_note = 'first', 1, 2)", None, False, False),
    ("/data/members", None, False, False), (None, None, False, False),
    pytest.param(None, "1", False, True, id="one-row-default"),
    pytest.param("1", "0", False, True, id="bounded-default-and-calculation"),
    pytest.param("1", "2", False, False, id="retained-second-row"),
    pytest.param("2", "1", False, False, id="calculated-second-row"),
    pytest.param("1", "0", True, False, id="case-preload-after-default"),
    pytest.param("if(/data/visit_note = 'a', 1, if(/data/visit_note = 'b', 0, 1))", None, False, True,
                 id="bounded-switch"),
    pytest.param("if(/data/visit_note = 'a', 1, if(/data/visit_note = 'b', 0, 2))", None, False, False,
                 id="switch-fallback-adds-row"),
])
def test_opening_date_writer_reads_one_repeat_row(monkeypatch, count, default, preload, paired):
    """The root block stays put. Only its whole-number input moves into a repeat."""
    base, variant, entry = _opening_date_variant(monkeypatch)
    filename = variant["modules"][0]["forms"][1]["unique_id"] + ".xml"
    xml = etree.fromstring(variant["_attachments"][filename].encode())
    [data] = xml.xpath("//*[local-name()='instance']/*[local-name()='data']")
    [model] = xml.xpath("//*[local-name()='model']")
    [body] = xml.xpath("//*[local-name()='body']")
    namespace = etree.QName(data).namespace
    jr, xf = f"{{{manifest_usage.JAVAROSA}}}", f"{{{manifest_usage.XFORMS}}}"
    rows = etree.SubElement(data, etree.QName(namespace, "rows"), {jr + "template": ""})
    etree.SubElement(rows, etree.QName(namespace, "size"))
    etree.SubElement(model, xf + "bind", nodeset="/data/rows/size", type="xsd:int")
    group = etree.SubElement(body, xf + "group")
    repeat = etree.SubElement(group, xf + "repeat", nodeset="/data/rows")
    control = etree.SubElement(repeat, xf + "input", ref="/data/rows/size")
    etree.SubElement(control, xf + "label").text = "Size"
    if count is not None or default is not None:
        name = "nova_count_rows" if default is None else "row_count"
        path = f"/data/{name}"
        etree.SubElement(data, etree.QName(namespace, name))
        binding = etree.SubElement(model, xf + "bind", nodeset=path, type="xsd:int")
        if count is not None:
            binding.set("calculate", count)
        if default is not None:
            etree.SubElement(model, xf + "setvalue", event="xforms-ready", ref=path, value=default)
        if preload:
            actions = variant["modules"][0]["forms"][1]["actions"]
            actions["case_preload"]["preload"][path] = "members"
        repeat.set(jr + "count", path)
        repeat.set(jr + "noAddRemove", "true()")
    [leaf] = xml.xpath("//*[@nodeset='/data/nova_operations/opened/case/update/date_opened']")
    leaf.set("calculate", "/data/rows/size")
    variant["_attachments"][filename] = etree.tostring(xml, encoding="unicode")
    _check_opening_date_claims(base, variant, entry, paired=paired)


def _check_opening_date_claims(base, variant, entry, *, paired):
    assert entry == "forms-and-case-writes/any-other-mixed-writer-pair"
    uses, differences = parity.variant_differences(base, variant, [], [entry])
    if not paired:
        assert uses == differences == []
        return

    update = "questions/savetocase-update-case-id-xpath"
    role = "vellum-markup:model/instance//*@vellum:role"
    assert sorted((one.use.artifact, one.use.key, tuple(e.id for e in one.entries)) for one in uses) == sorted(
        (form, role, (claim,)) for form in ("form:0.1", "form:0.2") for claim in (entry, update)
    )
    assert all(one.use.where.endswith("/@vellum:role") for one in uses)
    assert _whats(differences) == ["unclaimed"] * 4
    claims = [parity.Record(one.use.artifact, one.use.where, role, one.entries[0].id, "held") for one in uses]
    assert parity.join(uses, claims) == []
    for missing in (entry, update):
        remaining = [claim for claim in claims if claim.entry != missing]
        _, differences = parity.variant_differences(base, variant, remaining, [entry])
        assert _whats(differences) == ["entry", "entry"]
        assert all(one.before["entries"] == [missing] for one in differences)
    for missing in claims:
        remaining = [claim for claim in claims if claim != missing]
        [difference] = parity.join(uses, remaining)
        assert _whats([difference]) == ["entry"]
        assert difference.before["entries"] == [missing.entry]
        assert difference.at.endswith(f"@{missing.artifact}{missing.where}")
        unkeyed = parity.Record(missing.artifact, missing.where, None, missing.entry, "held")
        assert _whats(parity.join(uses, [*remaining, unkeyed])) == ["entry"]


@pytest.mark.parametrize("same_form, additional, changes, paired", [
    pytest.param(False, [], [], True, id="across-forms"),
    pytest.param(True, [], [], True, id="one-form"),
    pytest.param(True, ["household"], [], True, id="same-menu-type"),
    pytest.param(True, ["member"], [], False, id="multiple-types-without-search"),
    pytest.param(True, ["member"], [("'household'", None)], True, id="menu-type-established"),
    pytest.param(False, [], [("'member'", None)], False, id="earlier-retype"),
    pytest.param(False, [], [("'member'", "false()")], True, id="skipped-retype"),
    pytest.param(False, [], [("'member'", "/data/members > 0")], False, id="possible-retype"),
    pytest.param(False, [], [("/data/visit_note", None)], False, id="unknown-type"),
    pytest.param(False, [], [("'member'", None), ("'household'", None)], True, id="restored"),
    pytest.param(False, [], [("/data/visit_note", None), ("concat('house', 'hold')", "true()")], True,
                 id="restored-after-unknown"),
    pytest.param(False, [], [("/data/visit_note", None), ("concat('house', concat('ho', 'ld'))", None)], True,
                 id="nested-restore-after-unknown"),
    pytest.param(False, [], [("concat('house', if(/data/members > 0, 'hold', 's'))", None)], False,
                 id="variable-suffix"),
    pytest.param(False, [], [("'member'", None), ("'household'", "false()")], False, id="skipped-restore"),
    pytest.param(False, [], [("'member'", None), ("'household'", "/data/members > 0")], False, id="possible-restore"),
])
def test_opening_date_claims_follow_the_block_among_other_blocks_and_writes(
    monkeypatch, same_form, additional, changes, paired
):
    """Only the two selected-case updates contribute, each under its own primary role."""
    from proof.matrix.variants.questions import MENU_CASE, _block, _with_blocks

    base, variant, entry = _opening_date_variant(monkeypatch)
    if additional:
        variant["modules"][0]["search_config"] = {
            "properties": [], "default_properties": [], "additional_case_types": additional,
        }
    forms = variant["modules"][0]["forms"]
    first, second = (form["unique_id"] + ".xml" for form in forms[1:3])
    blocks = [
        _block("unrelated", "household", "<update><date_opened/></update>", "'other'",
               [("update/date_opened", 'calculate="/data/visit_note"')]),
        _block("number", "household", "<update><status/><date_opened/><last_modified/><visit-id/></update>",
               MENU_CASE, [("update/status", 'calculate="/data/visit_note"'),
                           ("update/date_opened", 'calculate="/data/members"'),
                           ("update/last_modified", 'calculate="/data/village_seen"'),
                           ("update/visit-id", 'calculate="/data/district"')]),
    ]
    if same_form:
        # Put the text first and leave no mixed pair across forms.
        blocks.insert(0, _block("note", "household", "<update><date_opened/></update>", MENU_CASE,
                                [("update/date_opened", 'calculate="/data/visit_note"')]))
        variant["_attachments"][second] = base["_attachments"][second]
    for index, (calculate, relevant) in enumerate(changes):
        attributes = f'calculate="{calculate}"'
        if relevant is not None:
            attributes += f' relevant="{relevant}"'
        blocks.insert(index, _block(f"retype_{index}", "household", "<update><case_type/></update>", MENU_CASE,
                                    [("update/case_type", attributes)]))
    variant["_attachments"][first] = _with_blocks(
        base["_attachments"][first], blocks, data_before="<members />", binds_before="<itext>", group_after="<h:body>",
    )
    if same_form:
        xml = etree.fromstring(variant["_attachments"][first].encode())
        [binding] = xml.xpath("//*[@nodeset='/data/members']")
        binding.set("type", "xsd:integer")
        variant["_attachments"][first] = etree.tostring(xml, encoding="unicode")
    uses, differences = parity.variant_differences(base, variant, [], [entry])
    if not paired:
        assert uses == differences == []
        return
    text = ("form:0.1", "note") if same_form else ("form:0.2", "opened")
    number = ("form:0.1", "number")
    assert sorted((one.use.artifact, etree.QName(one.use.at.element).localname, one.entries[0].id)
                  for one in uses) == sorted([
        (*text, entry), (*text, parity.SAVE_TO_CASE_UPDATE),
        (*number, entry), (*number, parity.HYPHENATED_UPDATE),
    ])
    assert _whats(differences) == ["unclaimed"] * 4
    claims = [parity.Record(one.use.artifact, one.use.where, one.use.key, one.entries[0].id, "held") for one in uses]
    assert parity.join(uses, claims) == []
    [primary] = [claim for claim in claims if claim.entry == parity.HYPHENATED_UPDATE]
    wrong = parity.Record(primary.artifact, primary.where, primary.key, parity.SAVE_TO_CASE_UPDATE, "held")
    [difference] = parity.join(uses, [wrong if claim == primary else claim for claim in claims])
    assert difference.before["entries"] == [parity.HYPHENATED_UPDATE]


def _check_opening_pair_after(monkeypatch, blocks, paired, controls=""):
    """Keep both date writes intact and prepend the transactions to the number's form."""
    from proof.matrix.variants.questions import _replaced

    base, variant, entry = _opening_date_variant(monkeypatch)
    filename = variant["modules"][0]["forms"][1]["unique_id"] + ".xml"
    variant["_attachments"][filename] = _replaced(variant["_attachments"][filename], [
        ("<nova_operations>", "".join(data for data, _ in blocks) + "<nova_operations>", 1),
        ("<itext>", "".join(binds for _, binds in blocks) + "<itext>", 1),
        ("<h:body>", "<h:body>" + controls, 1),
    ])
    uses, differences = parity.variant_differences(base, variant, [], [entry])
    expected = sorted((form, claim) for form in ("form:0.1", "form:0.2")
                      for claim in (entry, parity.SAVE_TO_CASE_UPDATE)) if paired else []
    assert sorted((one.use.artifact, one.entries[0].id) for one in uses) == expected
    assert _whats(differences) == ["unclaimed"] * len(expected)


@pytest.mark.parametrize("scope, paired", [
    ("whole-group", True), ("only-restore", False), ("conditional-restore", False),
])
def test_opening_date_restoration_in_an_optional_group(monkeypatch, scope, paired):
    from proof.matrix.variants.questions import MENU_CASE, _block

    group = "/data/transfer"
    inner = "<update><case_type/></update>"
    first = _block("change", "household", inner, MENU_CASE, [("update/case_type", "calculate=\"'member'\"")],
                   group="/data" if scope == "only-restore" else group)
    condition = ' relevant="/data/members > 1"' if scope == "conditional-restore" else ""
    restore = _block("restore", "household", inner, MENU_CASE,
                     [("update/case_type", "calculate=\"'household'\"" + condition)], group=group)
    outside, inside = ([first], [restore]) if scope == "only-restore" else ([], [first, restore])
    transfer = (
        "<transfer><note/>" + "".join(data for data, _ in inside) + "</transfer>",
        '<bind nodeset="/data/transfer" relevant="/data/members > 0"/>' + "".join(binds for _, binds in inside),
    )
    controls = ('<group ref="/data/transfer"><label>Transfer</label>'
                '<input ref="/data/transfer/note"><label>Note</label></input></group>')
    _check_opening_pair_after(monkeypatch, [*outside, transfer], paired, controls)


def _opening_date_create(target, case_type, retype=None):
    from proof.matrix.variants.questions import STC_CREATE, _block

    rows = [
        ("create/case_type", f"calculate=\"'{case_type}'\""),
        ("create/case_name", 'calculate="/data/visit_note"'),
        ("create/owner_id", 'calculate="/data/meta/userID"'),
    ]
    if retype:
        rows.append(("update/case_type", retype))
    inner = STC_CREATE + ("<update><case_type/></update>" if retype else "")
    data, binds = _block("make", case_type, inner, target, rows, group="/data")
    # A root create receives its ID at form opening.
    bind = f'<bind nodeset="/data/make/case/@case_id" calculate="{target}"/>'
    assert bind in binds
    initial = f'<setvalue event="xforms-ready" ref="/data/make/case/@case_id" value="{target}"/>'
    return data, binds.replace(bind, initial)


@pytest.mark.parametrize("target, restore, paired", [
    pytest.param("instance('commcaresession')/session/data/case_id", None, False, id="selected-id"),
    pytest.param("instance('commcaresession')/session/data/case_id", "later", True, id="selected-id-restored"),
    pytest.param("/data/visit_note", None, False, id="authored-id"),
    pytest.param("/data/visit_note", "same", True, id="authored-id-restored-in-same-block"),
    pytest.param("uuid()", None, True, id="fresh-id"),
])
def test_opening_date_after_a_create_that_can_replace_the_selected_case(monkeypatch, target, restore, paired):
    from proof.matrix.variants.questions import _block

    retype = "calculate=\"'household'\"" if restore == "same" else None
    blocks = [_opening_date_create(target, "member", retype)]
    if restore == "later":
        blocks.append(_block("again", "member", "<update><case_type/></update>",
                             "current()/../../../make/case/@case_id",
                             [("update/case_type", "calculate=\"'household'\"")], group="/data"))
    _check_opening_pair_after(monkeypatch, blocks, paired)


@pytest.mark.parametrize("condition, paired", [("false()", True), ("true()", False)])
def test_opening_date_after_a_guard_copies_the_created_type(monkeypatch, condition, paired):
    """The guard restores the create's type only when its update was skipped."""
    from proof.matrix.variants.questions import MENU_CASE, _block

    create = _opening_date_create(MENU_CASE, "household", f"calculate=\"'member'\" relevant=\"{condition}\"")
    case = "current()/../../../make/case"
    check = " and ".join(f"string-length({case}/create/{name}) > 0 and string-length({case}/create/{name}) &lt;= 255"
                         for name in ("case_name", "owner_id"))
    value = f"if({condition}, 'member', current()/../../../../make/case/create/case_type)"
    guard = _block("nova_guard_make_text", "member", "<update><case_type/></update>",
                   f"if({check}, {case}/@case_id, '')", [("update/case_type", f'calculate="{value}"')], group="/data")
    _check_opening_pair_after(monkeypatch, [create, guard], paired)


@pytest.mark.parametrize("condition, calculation, guard_type, paired", [
    pytest.param("false()", "'member'", "if(false(), 'member', 'household')", True, id="skipped-retype"),
    pytest.param("true()", "'member'", "if(true(), 'member', 'household')", False, id="active-retype"),
    pytest.param("false()", "'household'", "if(false(), 'household', 'member')", False, id="different-fallback"),
    pytest.param("true()", "concat('house', 'hold')", "if(true(), {copy}, 'member')", True, id="active-copy"),
    pytest.param("false()", "/data/visit_note", "if(false(), {copy}, 'household')", True, id="skipped-unknown"),
    pytest.param("/data/members > 0", "concat('house', 'hold')", "if(/data/members > 0, {copy}, 'household')",
                 True, id="both-paths-restore"),
    pytest.param("/data/members > 0", "concat('mem', 'ber')", "if(/data/members > 0, {copy}, 'household')",
                 False, id="possible-retype"),
    pytest.param("/data/members > 0", "/data/visit_note", "if(/data/members > 0, {copy}, 'household')",
                 False, id="unknown-copy"),
    pytest.param("false()", "'member'", "if(/data/members > 0, 'member', 'household')",
                 False, id="independent-condition"),
    pytest.param("false()", "'member'", "if(false(), 'visit', 'household')", False, id="independent-type"),
    pytest.param("false()", "concat('mem', 'ber')", "if(false(), /data/visit_note, 'household')",
                 False, id="independent-read"),
])
def test_opening_date_after_a_conditional_retype_guard(monkeypatch, condition, calculation, guard_type, paired):
    """The guard's final type controls the pair, even when the original type update is skipped."""
    from proof.matrix.variants.questions import MENU_CASE, _block

    inner = "<update><case_type/></update>"
    change = _block("change", "household", inner, MENU_CASE,
                    [("update/case_type", f'calculate="{calculation}" relevant="{condition}"')], group="/data")
    case_id = "current()/../../../change/case/@case_id"
    target = f"if(not(starts-with({case_id}, 'nova-case-v1:')) or not({condition}), {case_id}, '')"
    final_type = guard_type.format(copy="current()/../../../../change/case/update/case_type")
    label = "member" if calculation == "'member'" else "household"
    guard = _block("nova_guard_change_retype", label, inner, target,
                   [("update/case_type", f'calculate="{final_type}"')], group="/data")
    _check_opening_pair_after(monkeypatch, [change, guard], paired)


@pytest.mark.parametrize("guard_type, paired", [("member", False), ("household", True)])
def test_opening_date_after_a_selected_case_rename_guard(monkeypatch, guard_type, paired):
    from proof.matrix.variants.questions import MENU_CASE, TRIM, _block

    rename = _block("rename", "household", "<update><case_name/></update>", MENU_CASE,
                    [("update/case_name", f'calculate="replace(/data/visit_note, {TRIM})"')], group="/data")
    name = "current()/../../../rename/case/update/case_name"
    target = (f"if(string-length({name}) > 0 and string-length({name}) &lt;= 255, "
              "current()/../../../rename/case/@case_id, '')")
    guard = _block("nova_guard_rename_text", "household", "<update><case_type/></update>", target,
                   [("update/case_type", f"calculate=\"'{guard_type}'\"")], group="/data")
    # Start on the opposite type so both changes require following the guard's ID.
    initial = "household" if guard_type == "member" else "member"
    change = _block("change", "household", "<update><case_type/></update>", MENU_CASE,
                    [("update/case_type", f"calculate=\"'{initial}'\"")], group="/data")
    _check_opening_pair_after(monkeypatch, [change, rename, guard], paired)


@pytest.mark.parametrize("control", [
    None, "type", "constraint", "relevant", "retype", "wrapper", "block", "select", "untyped-numeric", "relative-int",
])
def test_retained_fixed_write_precedes_the_basic_update_only_as_an_ordinary_text_row(monkeypatch, control):
    root = Path(__file__).resolve().parents[1]
    variant_id = "hq-case-management/save-to-case-positioned-fixed-write-beside-own"
    row = next(row for row in json.loads((root / "matrix/variants.json").read_text()) if row["id"] == variant_id)
    base, variant = _retained_variant_sources(root, row, monkeypatch)

    if control:
        filename = variant["modules"][0]["forms"][2]["unique_id"] + ".xml"
        xml = etree.fromstring(variant["_attachments"][filename].encode())
        if control == "retype":
            update, = xml.xpath("//*[local-name()='again']//*[local-name()='update']")
            etree.SubElement(update, "{http://commcarehq.org/case/transaction/v2}case_type").text = "member"
        elif control == "block":
            model, = xml.xpath("//*[local-name()='model']")
            etree.SubElement(model, "{http://www.w3.org/2002/xforms}bind",
                             nodeset="/data/again", relevant="false()")
        elif control == "select":
            question, = xml.xpath("//*[@ref='/data/visit_note']")
            xforms = "{http://www.w3.org/2002/xforms}"
            question.tag = f"{xforms}select1"
            item = etree.SubElement(question, f"{xforms}item")
            etree.SubElement(item, f"{xforms}label").text = "Seen"
            etree.SubElement(item, f"{xforms}value").text = "seen"
        elif control == "untyped-numeric":
            question, = xml.xpath("//*[@ref='/data/visit_note']")
            question.set("appearance", "numeric")
            bind, = xml.xpath("//*[@nodeset='/data/visit_note']")
            bind.attrib.pop("type", None)
        elif control == "relative-int":
            bind, = xml.xpath("//*[@nodeset='/data/visit_note']")
            bind.set("nodeset", "./visit_note")
            bind.set("type", "xsd:int")
        elif control == "wrapper":
            block, = xml.xpath("//*[local-name()='again']")
            data = block.getparent()
            wrapper = etree.Element(f"{{{etree.QName(data).namespace}}}nova_condition_fixed")
            data.replace(block, wrapper)
            wrapper.append(block)
            for bind in xml.xpath("//*[starts-with(@nodeset, '/data/again/')]"):
                bind.set("nodeset", bind.get("nodeset").replace("/data/again/", "/data/nova_condition_fixed/again/", 1))
            model, = xml.xpath("//*[local-name()='model']")
            etree.SubElement(model, "{http://www.w3.org/2002/xforms}bind",
                             nodeset="/data/nova_condition_fixed", relevant="/data/visited = 'yes'")
        else:
            binds = xml.xpath("//*[@nodeset='/data/again/case/update/note']")
            bind, = binds
            bind.set(control, "xsd:string" if control == "type" else "true()")
        variant["_attachments"][filename] = etree.tostring(xml, encoding="unicode")

    uses, differences = parity.variant_differences(base, variant, [], [row["entry"]])
    if control:
        assert uses == differences == []
    else:
        assert [(one.use.key, one.standing) for one in uses] == [("mug:SaveToCase", HELD)]
        assert [difference.path for difference in differences] == ["/mug:SaveToCase/unclaimed"]


@pytest.mark.parametrize("loads_session", [False, True])
def test_callout_session_reachability_uses_the_suite_from_the_variant(loads_session):
    base = json.loads((Path(__file__).parents[1] / "hq-apps/hq-case-lists/app.json").read_text())
    variant = copy.deepcopy(base)
    variant["modules"][0]["case_details"]["short"].update(
        lookup_enabled=True,
        lookup_action="org.example.SCAN",
        lookup_name="Scan",
        lookup_extras=[{"key": "worker", "value": "instance('commcaresession')/session/context/username"}],
        lookup_responses=[{"key": "case"}],
    )
    instance = '<instance id="commcaresession" src="jr://instance/session"/>' if loads_session else ""
    suite = etree.fromstring(f'''<suite><detail id="m0_case_short"/><entry><command id="m0-f1"/>{instance}
        <session><datum id="case_id" detail-select="m0_case_short"/></session></entry></suite>''')
    key = "schema:Detail.lookup_extras"
    where = "/modules/0/case_details/short/lookup_extras"
    entry = "menus-and-case-lists/" + (
        "lookup-extras-worker-context" if loads_session else "lookup-extra-reads-unloaded-session"
    )
    claims = [parity.Record("app.json", where, key, entry, "held")]
    entries = [entry, parity.LOOKUP_UNLOADED_SESSION]
    uses, differences = parity.variant_differences(
        base, variant, claims, entries, variant_entry_suites=(suite,),
    )
    assert {(use.use.key, use.standing) for use in uses} == {(key, HELD)}
    assert [one.id for use in uses for one in use.entries] == ([] if loads_session else [entry])
    assert not differences
    if loads_session:
        # The same argument is supported on its own. The second declaration on the built
        # command makes its binding ambiguous, which the reader reports under this other entry.
        suite.find("entry").append(etree.fromstring(instance))
        unresolved = "menus-and-case-lists/lookup-extras-key-value"
        uses, differences = parity.variant_differences(
            base, variant, [parity.Record("app.json", where, key, unresolved, "not-yet")],
            [unresolved], variant_entry_suites=(suite,),
        )
        assert [(use.use.key, use.standing) for use in uses] == [(key, manifest_usage.HELD_NEW)]
        assert not differences
    else:
        # Both entries hold this key. Only one names the missing session in the observed suite.
        wrong = [parity.Record("app.json", where, key, "menus-and-case-lists/lookup-extras-worker-context", "held")]
        _, differences = parity.variant_differences(
            base, variant, wrong, [entry], variant_entry_suites=(suite,),
        )
        assert [d.path for d in differences] == [f"/{key}/entry"]
