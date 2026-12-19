"""The value classes the manifest check reads of each use (``proof.checks.manifest_value_classes``).

Contract: where inventory entries split a surface key by value (one entry per
value class, plan decision 6), the check places each use of the key in the
class its value is in, read from where the use sits in the parsed export, by
the rule the entry's row states and the reader that row names (Core's parser,
Vellum's, HQ's build and search, Android's widgets). The plausible failures: a
reader that places every use outside its REFUSED class, so the check passes
what Nova's own reader refuses (the checker's doubt this exists for); one that
places every use inside it, so one export's real use is reported as refused;
one that reads a neighbouring object instead of the one the use sits in (a
form's other action, a detail's other column), so a use is refused for what
another holds; and a registry whose ids drift from the entries', so a reader
silently stops being consulted. A HELD-NEW class beside an allowing class of
its key has a reader too, where its class is one value's grammar or bound:
the failures there are a reader that holds a value Nova does not hold yet,
so the check passes what Nova's reader would not bring in, and one that
reads more than the use's own value, so parity cannot hold it to the reader.

Every reader the registry holds has its shapes in ``SHAPES``, by its entry's
id, and the registry and the table must name the same ids: a refused shape
(the reader says True) and an accepted one beside it (False), each a use of a
key the entry names, found by the check's own extraction in an export as HQ,
Vellum and Nova write it, and each also standing as the check places it (the
refused one refused, or the source's in a local archive, or held-new for a
HELD-NEW class, resting on the entry; the accepted one resting elsewhere). A class the export cannot settle has the
shape it leaves open (None) in place of a refused one, and a class that takes
every use of its keys has no accepted one, each named with why; a class the
check never consults its reader on (an entry naming a key its uses never have)
is named too (``UNCONSULTED``), so the gap stays visible until the inventory's
keys close it. The shapes that need what HQ's and Core's readers read (a parse,
the strings a search sends, a calculate's structure, what a media file is) are
read with the observation's own readings of the same artifacts, once. The tests
before the table pin finer points of single readers (the setvalues HQ's build
writes, a count read on the repeat and its group alike, a calculate's reads
from its own node, each side of a CSQL comparison).
"""

from __future__ import annotations

import json
import struct
import zlib
from copy import deepcopy
from dataclasses import dataclass, replace
from pathlib import Path
from xml.sax.saxutils import escape, quoteattr

import pytest
from lxml import etree

from proof.checks import manifest_usage
from proof.checks import manifest_value_classes as classes
from proof.checks.corpus import Configuration
from proof.observe import manifest as observed_manifest


@pytest.fixture(scope="module")
def manifest():
    return manifest_usage.load_manifest()


def test_every_reader_reads_a_refused_or_held_new_entry_that_names_a_value_class(manifest):
    """The registry is keyed by the entries' ids: each id is a REFUSED or HELD-NEW inventory entry with a value
    class (an allowing class is the rest of its key's values, never read), so a renamed or removed entry fails here
    rather than leaving its reader unread, and a reader of an allowing entry is refused."""
    entries = {entry.id: entry for held in manifest.entries.values() for entry in held}
    assert sorted(set(classes.VALUE_CLASSES) - set(entries)) == []
    assert [key for key in classes.VALUE_CLASSES if entries[key].value_class is None] == []
    assert [key for key in classes.VALUE_CLASSES if entries[key].disposition not in ("REFUSED", "HELD-NEW")] == []
    # A REFUSED entry refused only because HQ's build refuses its state is the bar's, and needs no reader.
    assert [key for key in classes.VALUE_CLASSES if entries[key].refused_by_hq_build()] == []


def test_each_positive_reader_has_a_held_value_class(manifest):
    entries = {entry.id: entry for held in manifest.entries.values() for entry in held}
    for key in classes.POSITIVE_VALUE_CLASSES:
        entry = entries[key]
        assert entry.disposition == "HELD" and entry.value_class


def _basic_auto_select_shapes():
    key = "schema:Detail.auto_select"
    place = "/modules/0/case_details/short/auto_select"

    def app(several, pair="case_details"):
        return {"doc_type": "Application", "modules": [{
            "doc_type": "Module", "case_type": "sample", pair: {
                "doc_type": "DetailPair", "short": {"doc_type": "Detail", "auto_select": True, "multi_select": several},
            },
        }]}

    return (
        refused("app", app(False), key, place),
        accepted("app", app(True), key, place),
        accepted("app", app(False, "ref_details"), key, place.replace("case_details", "ref_details")),
    )


def _basic_root_datetime_owner_shapes():
    question_path = "schema:ConditionalCaseUpdate.question_path"
    update_path = "/modules/0/forms/0/actions/update_case/update"

    def source(answer_type, prop="owner_id", mode="always"):
        update = {
            "doc_type": "UpdateCaseAction",
            "condition": ALWAYS,
            "update": {prop: {**_update("/data/q"), "update_mode": mode}},
        }
        form = _form(
            data="<q/>",
            model=f'<bind nodeset="/data/q" type="xsd:{answer_type}"/>',
            body='<input ref="/data/q"/>',
        )
        return _with_forms(_app([_module([_form_json("case", update_case=update)])]), f=form)

    return (
        refused("app", source("dateTime"), question_path, f"{update_path}/owner_id/question_path"),
        accepted("app", source("string"), question_path, f"{update_path}/owner_id/question_path"),
        accepted("app", source("dateTime", "category"), question_path, f"{update_path}/category/question_path"),
        accepted("app", source("dateTime", mode="edit"), question_path, f"{update_path}/owner_id/question_path"),
    )


def _root_advanced_inline_search_shapes():
    key, where = "schema:AdvancedModule", "/modules/0"

    def source(*, inline=True, prompts=True, manual=True, automatic=False, exclude=False, defaults=False, **placement):
        load = _load("load_patient_0")
        if not manual:
            load["auto_select"] = {"doc_type": "AutoSelectCase", "mode": "usercase"}
        return _advanced_app(
            [load],
            search_config={
                "doc_type": "CaseSearchConfig",
                "inline_search": inline,
                "auto_launch": True,
                "default_search": automatic,
                "properties": [_prompt("patient_name", exclude=exclude)] if prompts else [],
                "default_properties": [_prompt("case_name", hidden=True)] if defaults else [],
            },
            **placement,
        )

    return (
        refused("app", source(), key, where),
        refused("app", source(automatic=True), key, where),
        refused("app", source(exclude=True), key, where),
        refused("app", source(prompts=False, defaults=True), key, where),
        accepted("app", source(inline=False), key, where, standing="held"),
        accepted("app", source(prompts=False), key, where, standing="held"),
        accepted("app", source(manual=False), key, where, standing="held"),
        accepted("app", source(automatic=True, root_module_id="other-menu"), key, where, standing="held"),
    )


def _direct_host_text_filter_shapes():
    key = "schema:Detail.filter"
    where = "/case_details/short/filter"

    def app(text, *, search=None, **placement):
        return {
            "doc_type": "Application",
            "modules": [{
                "doc_type": "Module",
                "case_type": "patient",
                "case_details": {"doc_type": "DetailPair", "short": {"doc_type": "Detail", "filter": text}},
                **({"search_config": search} if search is not None else {}),
                **placement,
            }],
        }

    return {
        "menus-and-case-lists/detail-filter-matching-the-direct-hosts-text": (
            refused("app", app("#host/village = 'north'"), key, where),
            refused("app", app("instance('casedb')/casedb/case[@case_id=current()/index/host]/village = 'north'"),
                    key, where),
            accepted("app", app("village = 'north'"), key, where, standing=manifest_usage.HELD),
            accepted("app", app("#host/village != 'north'"), key, where, standing=manifest_usage.HELD),
            accepted("app", app("#host/village = ''"), key, where, standing=manifest_usage.HELD),
            accepted("app", app("#host/village = 'north'", search={"properties": [{"name": "village"}]}), key, where, standing=manifest_usage.HELD),
            accepted("app", app("#host/village = 'north'", put_in_root=True), key, where, standing=manifest_usage.HELD),
            accepted("app", app("#host/village = 'north' and village = 'south'"), key, where, standing=manifest_usage.HELD),
            accepted("app", app("count(instance('casedb')/casedb/case[@case_type='patient']) > 0"), key, where, standing=manifest_usage.HELD),
        ),
    }


def _bounded_flat_close_shapes():
    source = b"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/2002/xforms"
        xmlns:vellum="http://commcarehq.org/xforms/vellum" xmlns:jr="http://openrosa.org/javarosa">
    <h:head><model><instance><data xmlns="urn:test"><done/>
    <nova_selected_cases vellum:role="Repeat">
      <item><nova_operations><nova_close_selected_cases vellum:role="SaveToCase">
        <case xmlns="http://commcarehq.org/case/transaction/v2"><close/></case>
      </nova_close_selected_cases></nova_operations></item>
    </nova_selected_cases>
    </data></instance>
    <instance id="selected_cases" src="jr://instance/selected-entities/selected_cases"/>
    <bind nodeset="/data/done" calculate="'yes'"/>
    <bind nodeset="/data/nova_selected_cases/item/nova_operations/nova_close_selected_cases/case/@case_id"
          calculate="current()/../../../../@id"/></model></h:head><h:body>
    <repeat nodeset="/data/nova_selected_cases/item" jr:count="/data/nova_selected_cases/@count"/>
    </h:body></h:html>"""
    key = "schema:Detail.max_select_value"
    where = "/case_details/short/max_select_value"

    def app(maximum=101, *, form_source=source, web_apps=True, followup=False, several=True):
        return _with_forms({
            "doc_type": "Application",
            "cloudcare_enabled": web_apps,
            "modules": [{
                "doc_type": "Module",
                "case_type": "patient",
                "case_details": {"doc_type": "DetailPair", "short": {
                    "doc_type": "Detail",
                    "multi_select": several,
                    "max_select_value": maximum,
                }},
                "forms": [{
                    "doc_type": "Form", "unique_id": "close", "requires": "case",
                    "actions": {} if followup else {"close_case": {"condition": {"type": "always"}}},
                }],
            }],
        }, close=form_source)

    unsupported = (
        app(form_source=source.replace(b"<close/>", b"<update/>")),
        app(form_source=source.replace(b"jr:count", b"unused")),
        app(web_apps=False),
        app(form_source=source.replace(b"'yes'", b"../record")),
    )
    read_only = b"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/2002/xforms">
    <h:head><model><instance><data xmlns="urn:test"><choice/><note/></data></instance>
    <bind nodeset="/data/choice" type="xsd:string"/>
    <bind nodeset="/data/note" type="xsd:string" relevant="/data/choice = 'followup'"/>
    </model></h:head><h:body><input ref="/data/choice"/><input ref="/data/note"/></h:body></h:html>"""

    def followup(maximum=500, *, body=read_only, web_apps=True, several=True):
        return app(maximum, form_source=body, web_apps=web_apps, followup=True, several=several)

    return {
        "menus-and-case-lists/detail-max-select-value-for-flat-followup": (
            refused("app", followup(101), key, where),
            refused("app", followup(), key, where),
            refused(
                "app",
                followup(101, body=read_only.replace(b" = 'followup'", b" = 'followup' or /data/choice = 'complete'")),
                key,
                where,
            ),
            refused("app", followup(501), key, where),
            refused("app", followup(2_147_483_647), key, where),
            accepted("app", app(501), key, where, standing=manifest_usage.HELD),
            accepted("app", {**followup(501), "auto_gps_capture": True}, key, where, standing=manifest_usage.HELD),
            accepted("app", followup(web_apps=False), key, where, standing=manifest_usage.REFUSED),
            accepted(
                "app",
                followup(body=read_only.replace(b" = 'followup'", b" != 'followup'")),
                key,
                where,
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app",
                followup(101, body=read_only.replace(b" = 'followup'", b" = 'followup' or /data/note = 'complete'")),
                key,
                where,
                standing=manifest_usage.HELD,
            ),
            accepted("app", app(500), key, where, standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/detail-max-select-value-above-101-on-android-only-app": (
            refused("app", followup(102, web_apps=False), key, where),
            refused("app", followup(2_147_483_647, web_apps=False), key, where),
            accepted("app", followup(101, web_apps=False), key, where),
            accepted("app", followup(2_147_483_648, web_apps=False), key, where),
            accepted("app", followup(), key, where),
            accepted("app", followup(web_apps=False, several=False), key, where),
        ),
        "menus-and-case-lists/detail-max-select-value-for-flat-close": (
            refused("app", app(), key, where),
            accepted("app", app(102), key, where, standing=manifest_usage.HELD),
            *(accepted("app", body, key, where, standing=manifest_usage.HELD) for body in unsupported),
        ),
    }



def test_retained_parity_distinguishes_the_bounded_followup_and_other_large_web_apps_forms():
    from proof.checks import parity

    supported = deepcopy(_bounded_flat_close_shapes()[parity.FLAT_FOLLOWUP_MAXIMUM][1].source)
    baseline = deepcopy(supported)
    baseline["modules"][0]["case_details"]["short"]["max_select_value"] = 100
    unsupported = deepcopy(supported)
    unsupported["_attachments"]["close.xml"] = unsupported["_attachments"]["close.xml"].replace(
        " = 'followup'", " != 'followup'",
    )
    for source, entry, standing in (
        (supported, parity.FLAT_FOLLOWUP_MAXIMUM, manifest_usage.HELD),
        (unsupported, parity.OTHER_LARGE_MAXIMUM, manifest_usage.HELD),
    ):
        uses = [
            (use.use.where, use.standing)
            for use in parity.added_uses(baseline, source, entries=(entry,))
            if any(row.id == entry for row in use.entries)
        ]
        assert uses == [("/modules/0/case_details/short/max_select_value", standing)]


def test_a_configured_project_search_uses_an_endpoint_datum_and_owns_its_parameter_row(manifest):
    def source(endpoint, name):
        return {
            "doc_type": "Application",
            "modules": [{
                "doc_type": "Module",
                "search_config": {
                    "case_search_endpoint_id": endpoint,
                    "default_properties": [{"property": name, "defaultValue": "'north'"}],
                },
            }],
        }

    for endpoint, name, expected in [
        (17, "district", True), (17, "_xpath_query", True), ("17", "district", False), (0, "district", False),
        (17, "x_commcare_endpoint_id", False), (17, "x_commcare_tag_module_name", False), (17, "", False),
    ]:
        found = manifest_usage.Uses()
        manifest_usage.app_json_uses(source(endpoint, name), manifest, "app.json", found)
        assert any(
            use.key == "schema:DefaultCaseSearchProperty"
            and use.where == "/modules/0/search_config/default_properties/0"
            for use in found.uses
        ) is expected

    for ref, expected in [("'17'", True), ("17", False), ("'0'", False), ("'2147483648'", False)]:
        xml = f'<suite><remote-request><session><query><data key="x_commcare_endpoint_id" ref="{ref}"/></query></session></remote-request></suite>'
        found = manifest_usage.Uses()
        manifest_usage.runtime_xml_uses(xml.encode(), "SuiteParser", manifest, "local.ccz/suite.xml", found)
        (use,) = [use for use in found.uses if use.key == "csql-key:x_commcare_endpoint_id"]
        assert (manifest_usage.standing(manifest, use)[0] == manifest_usage.HELD) is expected


def test_native_sort_and_address_markers_hold_only_the_supported_search_query(manifest):
    for attributes, order, expected_address, expected_order in [
        ('input="address"', "'+-name:exact,-@owner_id:date'", True, True),
        ('input="address" receive="other"', "concat('name', ':exact')", False, True),
        ('input="address" allow_blank_value="true"', "'+location_id:exact'", True, True),
    ]:
        xml = f"""
        <suite><remote-request><session><query>
         <data key="commcare_sort" ref="{order}"/>
         <prompt key="address" {attributes}/>
        </query></session></remote-request></suite>
        """
        found = manifest_usage.Uses()
        manifest_usage.runtime_xml_uses(xml.encode(), "SuiteParser", manifest, "local.ccz/suite.xml", found)
        for key, expected in [("prompt-input:address", expected_address), ("csql-key:commcare_sort", expected_order)]:
            (use,) = [use for use in found.uses if use.key == key]
            assert (manifest_usage.standing(manifest, use)[0] == manifest_usage.HELD) is expected


@pytest.mark.parametrize("identifier", ["my.parent", "éparent"])
def test_the_retained_extended_open_index_is_decided_at_its_reference(identifier):
    from proof.checks import parity

    def source(identifier, *, target="selected_household"):
        parent = _load("selected_household", case_type="household")
        later = _load("selected_member", case_type="member")
        index = _index(target, reference_id=identifier, relationship="child")
        return _advanced_app([parent, later], [_open("open_visit", case_indices=[index])])

    entry = parity.EXTENDED_OPEN_INDEX if identifier.isascii() else parity.UNICODE_OPEN_INDEX
    baseline = source("my-parent")
    wanted = [
        item.use.where
        for item in parity.added_uses(baseline, source(identifier), entries=(entry,))
        if any(resting.id == entry for resting in item.entries)
    ]
    assert wanted == ["/modules/0/forms/0/actions/open_cases/0/case_indices/0/reference_id"]
    for control in [source(identifier, target="selected_member"), source("my/parent"), source("აparent"), baseline]:
        assert not any(
            resting.id == entry
            for item in parity.added_uses(baseline, control, entries=(entry,))
            for resting in item.entries
        )


SOURCE_FAMILIES_FILE = Path(__file__).parent / "fixtures" / "source-families.json"
SOURCE_FAMILIES = json.loads(SOURCE_FAMILIES_FILE.read_text(encoding="utf-8"))["families"]
ALLOWING = ("HELD", "TARGET-OWNED", "INERT")
# A case property name past the 255 characters HQ's Data Dictionary catalogs, which a case write keeps.
LONG_KEY = "w" + "x" * 255


def _held_new_readers(manifest):
    """Each HELD-NEW entry the registry holds a reader of, by its id, with the keys that name it."""
    named = {}
    for key, held in manifest.entries.items():
        for entry in held:
            if entry.disposition == "HELD-NEW" and entry.id in classes.VALUE_CLASSES:
                named.setdefault(entry, []).append(key)
    return named


def test_a_held_new_reader_reads_a_class_beside_an_allowing_class_of_a_key_an_app_source_holds(manifest):
    """Contract: a HELD-NEW class gets a reader only where the check would otherwise hold its uses: it shares a key
    with an allowing entry (HELD, TARGET-OWNED or INERT), and one of its keys is of a family the extraction reads
    from an app's source (``fixtures/source-families.json``), where its reader can read the value. The plausible
    failures: a reader of a class whose every key only HELD-NEW entries name, which ``standing`` already holds
    held-new, so the reader decides nothing; and one whose keys are read only in Nova's own builds or lookup
    data, which no app's source carries."""
    readers = _held_new_readers(manifest)
    assert readers, "the registry holds no HELD-NEW reader"
    for entry, keys in sorted(readers.items()):
        beside = {other.disposition for key in keys for other in manifest.entries[key] if other != entry}
        assert beside & set(ALLOWING), f"{entry.id} shares no key with an allowing entry"
        families = {key.split(":", 1)[0] for key in keys}
        assert families & set(SOURCE_FAMILIES), f"{entry.id} names no key of a family an app's source holds"


FORM = """<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"
 xmlns:jr="http://openrosa.org/javarosa" xmlns:xsd="http://www.w3.org/2001/XMLSchema"
 xmlns:vellum="http://commcarehq.org/xforms/vellum" xmlns:odkx="http://opendatakit.org/xforms"
 xmlns:x="http://example.org/elsewhere">
 <h:head><h:title>T</h:title><model>
  <instance><data xmlns="http://example.org/t" name="T">{data}</data></instance>
  <instance id="casedb" src="jr://instance/casedb"/>
  <instance id="commcaresession" src="jr://instance/session"/>
  {model}
 </model>{head}</h:head>
 <h:body>{body}</h:body></h:html>"""


def _form(data="", model="", body="", head=""):
    return FORM.format(data=data, model=model, body=body, head=head).encode()


def _protected_form(
    control="input",
    languages=("en", "es"),
    pieces=(1, 4),
    nested=False,
    collision=False,
    media=False,
    typed=True,
    media_modes=True,
    markdown_copy=True,
):
    """Independent wire shapes for the classifier, read by the observation's real Core/HQ parsers.

    Noncontiguous ordinals, a blank localized piece, nested paths, every media mode and a case predicate
    distinguish this class from an observed fixture or a simple-path-only approximation. ``media_modes``
    writes the four ``__nova_mode;<medium>`` forms a retained control keeps; without them the message is the
    one Nova writes since defect 16. ``markdown_copy`` writes the message's own ``markdown`` value a retained
    control keeps; without it the message is the one Nova writes now, which writes no formatted copy of a
    validation message. No Nova emitter or private consumer artifact supplies these bytes.
    """
    parent = "/data/items/item" if nested else "/data"
    source, carrier = f"{parent}/q", f"{parent}/nova_constraint_message_q{'_2' if collision else ''}"
    base = "items-q-constraintMsg" if nested else "q-constraintMsg"
    reference = (
        "instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id and "
        "starts-with(name, /data/other)]/name"
    )
    terms = [f"json-property(jr:itext('{base};__nova_piece_{index}'), 'v')" for index in pieces]
    composition = f"if(count({reference}) > 1, '', concat({', '.join([*terms, reference])}))"
    if not pieces:
        composition = f"if(count({reference}) > 1, '', {reference})"
    if not typed:
        composition = terms[0] if len(terms) == 1 else f"concat({', '.join(terms)})"
    for language in reversed(languages[:-1]):
        composition = f"if(jr:itext('{base};__nova_locale') = '{language}', {composition}, '')"
    message = f"if(jr:itext('{base};__nova_mode') = 'media', jr:itext('{base}'), {composition})"
    translations = []
    for index, language in enumerate(languages):
        helpers = {
            "__nova_identity": base,
            "__nova_mode": "plain",
            "__nova_mode;markdown": "plain",
            "__nova_locale": language,
            "__nova_locale;markdown": language,
        }
        if media_modes:
            helpers.update({f"__nova_mode;{name}": "media" for name in ("image", "audio", "video", "video-inline")})
        for piece in pieces:
            literal = "" if index else "Literal ${not-an-expression} café"
            payload = json.dumps({"v": literal}, ensure_ascii=True).replace("$", "\\u0024")
            helpers[f"__nova_piece_{piece}"] = payload
            helpers[f"__nova_piece_{piece};markdown"] = payload
        values = "<value>Message</value>"
        if markdown_copy:
            values += "<value form='markdown'>Message</value>"
        if media:
            values += "".join(
                f"<value form='{name}'>jr://file/{name}.bin</value>"
                for name in ("image", "audio", "video", "video-inline")
            )
        values += "".join(f"<value form={quoteattr(name)}>{escape(value)}</value>" for name, value in helpers.items())
        default = ' default=""' if index == 0 else ""
        translations.append(
            f"<translation lang={quoteattr(language)}{default}><text id={quoteattr(base)}>{values}</text></translation>"
        )
    data = f"<q/><{carrier.rsplit('/', 1)[-1]}/>"
    if nested:
        data = f'<items><item jr:template="">{data}</item></items>'
    model = (
        f"""<bind nodeset={quoteattr(source)} type="xsd:string" constraint=". != ''" """
        f"""jr:constraintMsg={quoteattr(message)}/>\n"""
        f"""      <bind nodeset={quoteattr(carrier)} type="xsd:string" relevant="false()" readonly="true()"/>\n"""
        f"""      <itext>{"".join(translations)}</itext>"""
    )
    extra = " mediatype='image/*'" if control == "upload" else ""
    choices = "<item><label>A</label><value>a</value></item>" if control in ("select", "select1") else ""
    binding = "nodeset" if control == "repeat" else "ref"
    body = f"<{control} {binding}={quoteattr(source)}{extra}><label>Q</label>{choices}</{control}>"
    label_ref = f'jr:itext("{base}")'
    body += f"<input ref={quoteattr(carrier)}><label ref={quoteattr(label_ref)}/></input>"
    if nested:
        body = f"<group><repeat nodeset='{parent}'>{body}</repeat></group>"
    return _form(data=data + "<other/>", model=model, body=body)


def _uses(xml, manifest, key, artifact="form:0.0", readings=None):
    found = manifest_usage.Uses()
    manifest_usage.xform_uses(xml, manifest, artifact, found)
    if readings is not None:
        manifest_usage.read_observed(found, manifest, readings)
    return [use for use in found.uses if use.key == key]



@pytest.mark.parametrize(("source", "steps", "label", "value", "sort", "supplied", "expected"), [
    ("jr://instance/casedb", "casedb/case[@case_id='clinic']/index/*[@relationship='extension'][1]",
     "@case_type", ".", "@relationship", False, True),
    ("jr://instance/casedb", "casedb/case/index/parent[position()=2]", "@relationship", ".", None, False, True),
    ("jr://instance/casedb", "casedb/case/index/parent[last()-1]", "@relationship", ".", None, False, False),
    ("jr://instance/casedb", "casedb/case", "case_name[1]", "service_code[position()=1]", "../case/name", False, False),
    ("jr://instance/casedb", "casedb/case", "case_name", "@status", None, False, True),
    ("jr://fixture/user-groups", "groups/group/group_data/data[@key='day']", ".", "@key", "@key", False, True),
    ("jr://fixture/user-groups", "groups/group/group_data/data", ".", "@case_id", None, False, False),
    ("jr://instance/selected-entities/picked", "results/value[2]", ".", ".", None, True, True),
    ("jr://instance/selected-entities/picked", "results/value[2]", ".", ".", None, False, False),
    ("jr://instance/selected-entities/picked", "results/value[2]", "@key", ".", None, True, False),
    ("jr://instance/session", "results/value", ".", ".", None, True, False),
])
def test_worker_choice_projection_belongs_to_its_supplied_row(manifest, source, steps, label, value, sort, supplied, expected):
    binding = f"instance('picked')/{steps}"
    children = f'<label ref="{label}"/><value ref="{value}"/>' + (f'<sort ref="{sort}"/>' if sort else "")
    xml = _form(data="<q/>", model=f'<instance id="picked" src="{source}"/>',
                body=f'<select1 ref="/data/q"><itemset nodeset="{binding}">{children}</itemset></select1>')
    use, = _uses(xml, manifest, "xform:select1/itemset")
    form = use.at.document
    datum = '<instance-datum id="picked"/>' if supplied else '<instance-datum id="other"/>'
    form.entry_suites = (etree.fromstring(f"<suite><entry><form>{form.xmlns}</form><session>{datum}</session></entry></suite>"),)
    assert classes.queried_worker_choice_value(use) is expected


@pytest.mark.parametrize(("scope", "case_id", "calculate", "case_type", "creates", "expected"), [
    ("root", "uuid()", "/data/q", "household", True, True),
    ("repeat", "uuid()", "/data/q", "household", True, True),
    ("repeat", "concat('nova-case-v1:k:', current()/../../../../q)", "concat(/data/q, '-x')", "household", True, True),
    ("root", "'household-01'", "/data/q", "household", True, True),
    ("root", "uuid()", "' '", "household", True, True),
    ("root", "uuid()", "replace('', '^[\\x00-\\x20]+|[\\x00-\\x20]+$', '')", "household", True, True),
    ("root", "'household-01'", "/data/q", "household", False, False),
    ("root", "'worker-01'", "/data/q", "commcare-user", False, False),
])
def test_a_later_owner_on_any_create(manifest, scope, case_id, calculate, case_type, creates, expected):
    """Contract: ``later_owner_on_create`` decides the condition on a later owner of every Save to Case create,
    at the root or in each row of a repeat, under any case id. An update's owner and the worker's
    record's owner have separate entries. An unguarded blank updates the owner too."""
    case = f'<case xmlns="{CASE_NS}" case_id="" date_modified="" user_id="">'
    start = "<create><case_type/><case_name/><owner_id/></create>" if creates else ""
    block = f'<change vellum:role="SaveToCase" vellum:case_type="{case_type}">{case}{start}<update><owner_id/></update></case></change>'
    parent = "/data/rows" if scope == "repeat" else "/data"
    data = f'<q/><rows jr:template="">{block}</rows>' if scope == "repeat" else f"<q/>{block}"
    path = f"{parent}/change/case"
    identity = (
        f'<bind nodeset="{path}/@case_id" calculate={quoteattr(case_id)}/>'
        if scope == "repeat" or not creates
        else f'<setvalue event="xforms-ready" ref="{path}/@case_id" value={quoteattr(case_id)}/>'
    )
    model = (
        f'<bind nodeset="{path}/update/owner_id" relevant="/data/q = \'yes\'" calculate={quoteattr(calculate)}/>'
        + identity
    )
    use, = _uses(_form(data=data, model=model), manifest, "xform:model/bind@relevant")
    assert classes.later_owner_on_create(use) is expected


_LATER_OWNER_CHECK = (
    "(not({condition}) or string-length(current()/../../../change/case/update/owner_id) > 0"
    " and string-length(current()/../../../change/case/update/owner_id) <= 255)"
)
_OTHER_CONDITION_CHECK = _LATER_OWNER_CHECK.replace("{condition}", "/data/q = 'no'")
_CREATE_CHECKS = (
    "string-length(current()/../../../change/case/create/case_name) > 0"
    " and string-length(current()/../../../change/case/create/case_name) <= 255"
    " and string-length(current()/../../../change/case/create/owner_id) > 0"
    " and string-length(current()/../../../change/case/create/owner_id) <= 255"
)


@pytest.mark.parametrize(("scope", "guard", "expected"), [
    # Nova's print: the later owner checked under its condition, then the create's name and owner.
    ("root", f"if({_LATER_OWNER_CHECK} and {_CREATE_CHECKS}, current()/../../../change/case/@case_id, '')", True),
    # In a repeat's row the condition is printed again from the guard's case id, and reads the same answer.
    ("repeat", f"if({_LATER_OWNER_CHECK} and {_CREATE_CHECKS}, current()/../../../change/case/@case_id, '')", True),
    # The form builder's own answer as the later owner, which Nova's guard does not check.
    ("root", f"if({_CREATE_CHECKS}, current()/../../../change/case/@case_id, '')", True),
    # One bound edited.
    ("root", f"if({_LATER_OWNER_CHECK.replace('<= 255', '<= 254')} and {_CREATE_CHECKS},"
             " current()/../../../change/case/@case_id, '')", False),
    # The condition's arm removed, so the guard refuses the case whenever the later owner is blank.
    ("root", "if(string-length(current()/../../../change/case/update/owner_id) > 0"
             " and string-length(current()/../../../change/case/update/owner_id) <= 255"
             f" and {_CREATE_CHECKS}, current()/../../../change/case/@case_id, '')", False),
    # Another condition than the row's.
    ("root", f"if({_OTHER_CONDITION_CHECK} and {_CREATE_CHECKS}, current()/../../../change/case/@case_id, '')",
     False),
])
def test_a_later_owner_beside_nova_s_text_guard(manifest, scope, guard, expected):
    """Contract: ``later_owner_on_create`` holds a later owner beside a text guard
    (``nova_guard_<name>_text``) only where the guard is one Nova's emitter writes for the create: its checks
    of the create's name and owner, led by the later owner's under the row's condition where Nova checks it, the
    condition compared by the answer it reads from each bind. The plausible failure: a guard edited or printed
    wrong counted held, where the reader files the block outside Nova's shape (``blockGateRefusals.test.ts``,
    "reads Nova's guarded later owner with ...")."""
    case = f'<case xmlns="{CASE_NS}" case_id="" date_modified="" user_id="">'
    block = (
        f'<change vellum:role="SaveToCase" vellum:case_type="household">{case}'
        "<create><case_type/><case_name/><owner_id/></create><update><owner_id/></update></case></change>"
        f'<nova_guard_change_text vellum:role="SaveToCase" vellum:case_type="household">{case}'
        "<update/></case></nova_guard_change_text>"
    )
    parent = "/data/rows" if scope == "repeat" else "/data"
    data = f'<q/><rows jr:template=""><a/>{block}</rows>' if scope == "repeat" else f"<q/>{block}"
    path = f"{parent}/change/case"
    # The row's condition as each bind reads one answer: an absolute path at the root, a relative one in a row.
    condition = "current()/../../../../a = 'yes'" if scope == "repeat" else "/data/q = 'yes'"
    guarded = "current()/../../../a = 'yes'" if scope == "repeat" else "/data/q = 'yes'"
    model = (
        f'<bind nodeset="{path}/update/owner_id" relevant={quoteattr(condition)} calculate="/data/q"/>'
        f'<bind nodeset="{path}/@case_id" calculate="uuid()"/>'
        f'<bind nodeset="{parent}/nova_guard_change_text/case/@case_id"'
        f" calculate={quoteattr(guard.replace('{condition}', guarded))}/>"
    )
    use, = _uses(_form(data=data, model=model), manifest, "xform:model/bind@relevant")
    assert classes.later_owner_on_create(use) is expected


@pytest.mark.parametrize("closed_type", ["visit", "household"])
def test_keyed_repeat_requires_an_earlier_root_close(manifest, closed_type):
    case = "http://commcarehq.org/case/transaction/v2"
    close = (f'<actions><shut vellum:role="SaveToCase" vellum:case_type="{closed_type}">'
             f'<case xmlns="{case}" case_id=""><close/></case></shut></actions>')
    repeat = (f'<members><name/><actions><make vellum:role="SaveToCase" vellum:case_type="visit">'
              f'<case xmlns="{case}" case_id=""><create><case_type/></create></case></make></actions></members>')
    key = "current()/../../../../name"
    prefix = "nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:"
    expr = f"if(string-length({key}) > 0 and string-length({key}) <= 205, concat('{prefix}', {key}), '')"
    target = f"instance('casedb')/casedb/case[@case_id = /data/selected and @case_type = '{closed_type}']/@case_id"
    model = (
        '<bind nodeset="/data/selected" type="xsd:string"/>'
        '<bind nodeset="/data/actions/shut/case/@case_id" '
        f'calculate={quoteattr(target)}/>'
        f'<bind nodeset="/data/members/actions/make/case/@case_id" calculate={quoteattr(expr)}/>'
        '<bind nodeset="/data/members/actions/make/case/create/case_type" calculate="\'visit\'"/>'
    )

    def held(data):
        form = _form(data=f"<selected/>{data}", model=model, body='<repeat nodeset="/data/members"/>')
        return any(classes.keyed_repeat_beside_root_close(use) for use in
                   _uses(form, manifest, "vellum-markup:model/instance//*@vellum:role"))

    assert held(close + repeat)
    assert not held(repeat + close)


WORKER_TARGET = ("instance('casedb')/casedb/case[@case_type = 'commcare-user']"
                 "[hq_user_id = instance('commcaresession')/session/context/userid]/@case_id")


def _worker_block_form(outer, inner, *, condition=False):
    """A form whose one worker update stands in ``inner``'s rows inside ``outer``'s (each ``"count"``, a counted
    repeat, ``"query"``, a model iteration as the form builder writes one, or None, no repeat there)."""
    case = "http://commcarehq.org/case/transaction/v2"
    block = ('<worker vellum:role="SaveToCase" vellum:case_type="commcare-user">'
             f'<case xmlns="{case}" case_id="" date_modified="" user_id=""><update><visits/></update></case></worker>')
    if condition:
        block = f"<nova_condition_worker>{block}</nova_condition_worker>"
    data, path, body, model = f"<nova_operations>{block}</nova_operations>", "", "", ""
    for name, kind in (("rows", inner), ("outer", outer)):
        if kind == "count":
            data, path = f'<{name} jr:template="">{data}</{name}>', f"/{name}{path}"
        elif kind == "query":
            data = f'<{name} ids="" count="" current_index="" vellum:role="Repeat"><item>{data}</item></{name}>'
            path = f"/{name}/item{path}"
    for name, kind in (("outer", outer), ("rows", inner)):
        if kind is None:
            continue
        prefix = "/data/outer" + ("/item" if outer == "query" else "") if name == "rows" and outer else "/data"
        nodeset = f"{prefix}/{name}" + ("/item" if kind == "query" else "")
        body += f'<repeat nodeset="{nodeset}"/>'
    path = f"/data{path}/nova_operations"
    if condition:
        model += f'<bind nodeset="{path}/nova_condition_worker" relevant="/data/save = 1"/>'
        path += "/nova_condition_worker"
    model += f'<bind nodeset="{path}/worker/case/@case_id" calculate={quoteattr(WORKER_TARGET)}/>'
    return _form(data=f"<save/>{data}", model=model, body=body)


@pytest.mark.parametrize(("outer", "inner", "condition", "expected"), [
    pytest.param(None, "count", False, "repeat", id="one-counted-repeat"),
    pytest.param(None, "query", False, "repeat", id="one-model-iteration"),
    pytest.param(None, "count", True, "repeat", id="one-repeat-under-a-condition"),
    pytest.param("count", "count", False, "nested", id="counted-in-counted"),
    pytest.param("count", "count", True, "nested", id="counted-in-counted-under-a-condition"),
    pytest.param("query", "count", False, "nested", id="counted-in-a-model-iteration-row"),
    pytest.param("count", "query", False, None, id="model-iteration-in-a-counted-row"),
])
def test_a_worker_update_in_a_repeat_is_decided_by_its_repeat_levels(manifest, outer, inner, condition, expected):
    """A model iteration's container and its rows' repeat are one level, so one model iteration is one repeat; a
    worker update two levels down is the nested class; a model iteration inside another repeat is left to its own
    refused class."""
    xml = _worker_block_form(outer, inner, condition=condition)
    use, = (use for use in _uses(xml, manifest, "vellum-markup:model/instance//*@vellum:role")
            if use.at.element.get("{http://commcarehq.org/xforms/vellum}role") == "SaveToCase")
    assert classes.worker_record_save_to_case_shape(use) == expected

def _android_callout_payload(mutation=None):
    appearance = "intent:other" if mutation == "orphan" else "intent:meter"
    ref = "/data/missing" if mutation == "missing-destination" else "/data/reading"
    action = classes.PRINT_ACTION if mutation == "print" else "org.example.MEASURE"
    quick = 'appearance="quick"' if mutation == "quick" else ""
    return _form(
        data="<meter/><reading/>",
        model='<bind nodeset="/data/meter" type="intent"/>',
        body=f'<input ref="/data/meter" appearance="{appearance}"/><input ref="/data/reading"/>',
        head=(f'<o:intent xmlns:o="{classes.OPENDATAKIT}" id="meter" class="{action}" {quick}>'
              f'<extra key="unit" ref="/data/reading"/><response key="measurement" ref="{ref}"/></o:intent>'),
    )


@pytest.mark.parametrize("mutation", [None, "orphan", "missing-destination", "quick", "print"])
def test_android_callout_inventory_holds_only_the_supported_owner_and_payload(manifest, mutation):
    source = _android_callout_payload(mutation)
    for artifact in ("form:0.0", "local.ccz/modules-0/forms-0.xml"):
        found = manifest_usage.Uses()
        manifest_usage.xform_uses(source, manifest, artifact, found)
        verdicts = {use.key: manifest_usage.standing(manifest, use)[0] for use in found.uses
                    if use.key == "jr-type:intent" or use.key.startswith("xform:intent")}
        expected = {
            "jr-type:intent", "xform:intent", "xform:intent@id", "xform:intent@class",
            "xform:intent/extra", "xform:intent/extra@key", "xform:intent/extra@ref",
            "xform:intent/response", "xform:intent/response@key", "xform:intent/response@ref",
        }
        assert expected <= verdicts.keys()
        assert {verdicts[key] for key in expected} == {
            manifest_usage.HELD if mutation is None else manifest_usage.UNHELD
        }


@pytest.mark.parametrize("screen", ["earlier", "later", "grouped", "hidden-data-parent"])
def test_model_iteration_visibility_reads_the_root_control_order(manifest, screen):
    group = "/data/receiving"
    answer = f"{group}/first"
    data = '<rounds ids="" vellum:role="Repeat"><item jr:template=""/></rounds><receiving><first/></receiving>'
    condition = f"if(position() = 0, {answer} = 'yes', {answer} = 'no')"
    group_bind = f'<bind nodeset="{group}" relevant="false()"/>' if screen == "hidden-data-parent" else ""
    model = (
        f'<bind nodeset="/data/rounds/item" relevant="{condition}"/>'
        f'<bind nodeset="{answer}" type="xsd:string"/>{group_bind}'
        """<setvalue event="xforms-ready" ref="/data/rounds/@ids" value="join(' ', 'a b c')"/>"""
    )
    question = f'<input ref="{answer}"><label>First</label></input>'
    repeat = '<group><label>Rounds</label><repeat nodeset="/data/rounds/item"/></group>'
    group_control = f'<group ref="{group}"><label>Receiving</label>{question if screen == "grouped" else ""}</group>'
    body = repeat + question if screen == "later" else ("" if screen == "grouped" else question) + repeat
    uses = _uses(
        _form(data=data, model=model, body=body + group_control),
        manifest,
        "vellum-markup:model/instance//*@vellum:role",
    )
    use, = uses
    assert classes.model_iteration_hides_earlier_row(use, manifest) is (screen == "earlier")


def _read(reader, uses, manifest):
    return {use.where: reader(use, manifest) for use in uses}


def _protected_cases():
    accepted_cases = {name: _protected_form(control=name) for name in sorted(classes.QUESTION_CONTROLS)}
    accepted_cases.update(
        {
            "one-locale": _protected_form(languages=("en",)),
            "no-literal-pieces": _protected_form(pieces=()),
            "literal-only": _protected_form(pieces=(2,), typed=False),
            "sparse-piece-ordinals": _protected_form(pieces=(0, 2, 8)),
            "nested-collision": _protected_form(nested=True, collision=True),
            "media-and-blank-localized-pieces": _protected_form(languages=("en", "fr", "es"), media=True),
            "without-media-modes": _protected_form(media_modes=False),
            "without-markdown-copy": _protected_form(media_modes=False, markdown_copy=False),
        }
    )
    refused_cases = {}
    for name in (
        "custom-form",
        "unknown-helper",
        "unknown-mode-suffix",
        "unowned-group",
        "wrong-owner-label",
        "wrong-identity",
        "wrong-mode",
        "invalid-json",
        "missing-piece-markdown",
        "raw-message",
        "unowned-computed-message",
        "without-constraint",
        "calculated-carrier",
        "nonempty-carrier",
        "some-media-modes",
        "media-modes-in-one-translation",
    ):
        root = etree.fromstring(_protected_form())
        model = root.find(f"{{{classes.XHTML}}}head/{{{classes.XFORMS}}}model")
        binds = model.findall(f"{{{classes.XFORMS}}}bind")
        text = model.find(f"{{{classes.XFORMS}}}itext/{{{classes.XFORMS}}}translation/{{{classes.XFORMS}}}text")
        values = {value.get("form"): value for value in text}
        if name in ("custom-form", "unknown-helper", "unknown-mode-suffix"):
            extra = deepcopy(values["__nova_mode"])
            extra.set(
                "form",
                {
                    "custom-form": "custom",
                    "unknown-helper": "__nova_unfamiliar",
                    "unknown-mode-suffix": "__nova_mode;tts",
                }[name],
            )
            text.append(extra)
        elif name == "unowned-group":
            other = deepcopy(text)
            other.set("id", "unowned")
            text.getparent().append(other)
        elif name == "wrong-owner-label":
            label = root.find(f"{{{classes.XHTML}}}body/{{{classes.XFORMS}}}input[2]/{{{classes.XFORMS}}}label")
            label.set("ref", "jr:itext('unowned')")
        elif name == "wrong-identity":
            values["__nova_identity"].text = "unowned"
        elif name == "wrong-mode":
            values["__nova_mode;image"].text = "plain"
        elif name == "invalid-json":
            values["__nova_piece_1"].text = '{"other": "text"}'
        elif name == "missing-piece-markdown":
            text.remove(values["__nova_piece_1;markdown"])
        elif name == "raw-message":
            binds[0].set(f"{{{classes.JAVAROSA}}}constraintMsg", "Literal raw warning")
        elif name == "unowned-computed-message":
            binds[0].set(f"{{{classes.JAVAROSA}}}constraintMsg", "concat('raw ', /data/other)")
        elif name == "without-constraint":
            del binds[0].attrib["constraint"]
        elif name == "calculated-carrier":
            binds[1].set("calculate", "'authored'")
        elif name == "nonempty-carrier":
            node = model.find(f"{{{classes.XFORMS}}}instance")[0][1]
            node.text = "authored"
        elif name == "some-media-modes":
            text.remove(values["__nova_mode;video-inline"])
        elif name == "media-modes-in-one-translation":
            for medium in ("image", "audio", "video", "video-inline"):
                text.remove(values[f"__nova_mode;{medium}"])
        refused_cases[name] = etree.tostring(root)
    return accepted_cases, refused_cases


@pytest.fixture(scope="module")
def protected_cases(hq, core_runner):
    accepted_cases, refused_cases = _protected_cases()
    authored_readonly = etree.fromstring(accepted_cases["input"])
    bind = authored_readonly.find(f"{{{classes.XHTML}}}head/{{{classes.XFORMS}}}model/{{{classes.XFORMS}}}bind")
    bind.set("readonly", "true()")
    table = observed_manifest.readings(
        core_runner, forms=[*accepted_cases.values(), *refused_cases.values(), etree.tostring(authored_readonly)]
    )
    return accepted_cases, refused_cases, manifest_usage.Readings.of(table)


def _protected_uses(xml, manifest, readings):
    found = manifest_usage.Uses()
    manifest_usage.xform_uses(xml, manifest, "form:0.0", found)
    manifest_usage.read_observed(found, manifest, readings)
    return found


def test_protected_messages_use_their_owned_forms_and_the_recorded_expression_grammar(manifest, protected_cases):
    accepted_cases, _, readings = protected_cases
    for name, xml in accepted_cases.items():
        found = _protected_uses(xml, manifest, readings)
        assert not [use.key for use in found.uses if use.key.startswith("itext-form:*/")], name
        message = next(use for use in found.uses if use.key == "xform:model/bind@jr:constraintMsg")
        readonly = next(use for use in found.uses if use.key == "xform:model/bind@readonly")
        assert classes.literal_validation_message(message, manifest) is False, name
        assert classes.authored_readonly(readonly, manifest) is False, name
        assert manifest_usage.standing(manifest, message)[0] == manifest_usage.HELD, name
        assert manifest_usage.standing(manifest, readonly)[0] == manifest_usage.HELD, name
        grammar = {use.key for use in found.uses if use.where == message.where}
        assert {"jr-handler:jr:itext", "jr-fn:if"} <= grammar, name
        if name != "literal-only":
            assert {"jr-fn:count", "jr-fn:starts-with"} <= grammar, name
        assert any(key.startswith("xpath-expr:") for key in grammar), name
        if name != "literal-only":
            assert any(key.startswith("xpath-axis:") for key in grammar), name
        if name != "no-literal-pieces":
            assert "jr-fn:json-property" in grammar, name


def test_custom_forms_and_unowned_messages_keep_their_manifest_refusals(manifest, protected_cases):
    _, refused_cases, readings = protected_cases
    for name, xml in refused_cases.items():
        found = _protected_uses(xml, manifest, readings)
        unknown = [use for use in found.uses if use.key.startswith("itext-form:*/")]
        assert unknown, name
        assert all(manifest_usage.standing(manifest, use)[0] == manifest_usage.UNNAMED for use in unknown), name
        message = next(use for use in found.uses if use.key == "xform:model/bind@jr:constraintMsg")
        readonly = next(use for use in found.uses if use.key == "xform:model/bind@readonly")
        # Identical helper names on a different group must remain unknown even beside a valid graph.
        if name == "unowned-group":
            assert all(use.at.element.getparent().get("id") == "unowned" for use in unknown)
            assert classes.literal_validation_message(message, manifest) is False
            assert classes.authored_readonly(readonly, manifest) is False
        else:
            assert classes.literal_validation_message(message, manifest) is True, name
            assert classes.authored_readonly(readonly, manifest) is True, name
            assert "jr-fn:json-property" not in {use.key for use in found.uses}, name


def test_a_protected_carrier_does_not_classify_the_authored_questions_readonly(manifest, protected_cases):
    accepted_cases, _, readings = protected_cases
    root = etree.fromstring(accepted_cases["input"])
    bind = root.find(f"{{{classes.XHTML}}}head/{{{classes.XFORMS}}}model/{{{classes.XFORMS}}}bind")
    bind.set("readonly", "true()")
    found = _protected_uses(etree.tostring(root), manifest, readings)
    readonly = [use for use in found.uses if use.key == "xform:model/bind@readonly"]
    assert [classes.authored_readonly(use, manifest) for use in readonly] == [True, False]


def test_protected_ownership_requires_the_recorded_core_parse_and_hq_structure(manifest, protected_cases):
    accepted_cases, _, readings = protected_cases
    xml = accepted_cases["input"]
    source = _protected_uses(xml, manifest, readings)
    message = next(use for use in source.uses if use.key == "xform:model/bind@jr:constraintMsg")
    text = message.at.element.get(f"{{{classes.JAVAROSA}}}constraintMsg")
    for incomplete in (
        replace(readings, expressions={key: value for key, value in readings.expressions.items() if key != text}),
        replace(readings, trees={key: value for key, value in readings.trees.items() if key != text}),
    ):
        found = _protected_uses(xml, manifest, incomplete)
        assert any(use.key.startswith("itext-form:*/") for use in found.uses)
        message = next(use for use in found.uses if use.key == "xform:model/bind@jr:constraintMsg")
        assert classes.literal_validation_message(message, manifest) is not False
    found = manifest_usage.Uses()
    manifest_usage.xform_uses(xml, manifest, "form:0.0", found)
    readonly = next(use for use in found.uses if use.key == "xform:model/bind@readonly")
    assert classes.authored_readonly(readonly, manifest) is None


def test_a_refused_class_names_novas_scaffolding_apart_from_the_ids_a_person_authors(manifest):
    """Nova's scaffolding nodes and the ids a person authors are two defects' symptoms in one REFUSED class
    (13 and 15), so the check names a scaffolding node's part of the class by its name, its minted part ``*``,
    and an authored id's by the class alone. The plausible failure: one path for both, so a fix of either
    leaves the other's register entry holding it."""
    xml = _form(
        data="<__nova_operations><__nova_guard_1f2e_text><x/></__nova_guard_1f2e_text></__nova_operations><_notes/>",
        model='<bind nodeset="/data/__nova_operations/__nova_guard_1f2e_text" calculate="1"/>',
    )
    found = manifest_usage.Uses()
    manifest_usage.xform_uses(xml, manifest, "form:0.0", found)
    paths = {
        (use.where.rsplit("}", 1)[-1], path)
        for use in found.uses
        for difference in manifest_usage.unclassified("d", [use], manifest)
        for path in [difference.path]
        if "/refused/" in path
    }
    assert (
        "__nova_operations[1]",
        "/xform:model~1instance~1*~1*/refused/invalid-question-id/__nova_operations",
    ) in paths
    assert ("_notes[1]", "/xform:model~1instance~1*~1*/refused/invalid-question-id") in paths
    assert (
        "__nova_guard_1f2e_text[1]",
        "/xform:model~1instance~1~1*/refused/hidden-value-with-children/__nova_guard_*",
    ) in paths


# Each name the allocator gives a generated node (``lib/commcare/xform/generatedNodes.ts``) and the part of a
# REFUSED class it is: a fixed name kept, a minted name its family with the minted part ``*``, and a count node or
# a validation message carrier none, as an authored id's, though a family's prefix starts it.
GENERATED_PARTS = {
    "nova_operations": "nova_operations",
    "nova_subcases": "nova_subcases",
    "nova_selected_cases": "nova_selected_cases",
    "nova_update_selected_cases": "nova_update_selected_cases",
    "nova_close_selected_cases": "nova_close_selected_cases",
    "nova_close": "nova_close",
    "nova_url_photo": "nova_url_*",
    "nova_datetime_when": "nova_datetime_*",
    "nova_constraint_q_0": "nova_constraint_*",
    "nova_trimmed_name": "nova_trimmed_*",
    "nova_keyed_create_visit": "nova_keyed_*",
    "nova_guard_create_visit_text": "nova_guard_*",
    "nova_condition_update_selected_cases": "nova_condition_*",
    "nova_subcase_0": "nova_subcase_*",
    "nova_constraint_message_x_0": None,
    "nova_count_nova_keyed_create_visit": None,
}


@pytest.mark.parametrize(("name", "part"), GENERATED_PARTS.items())
def test_a_refused_class_names_each_generated_node_by_its_family(manifest, name, part):
    """A form whose generated node Vellum would keep as a Hidden Value with children names the class's part by the
    node's fixed name or family, as a comparison writes the node, so one REFUSED class over a guard and a
    condition group is two parts. The plausible failures: a family read as a fixed name (every guard its own
    part), or a constraint count of a field whose id starts ``message_``, or a keyed create's count node, read as
    the family its prefix names, which moves the path defect 30's entries hold."""
    xml = _form(data=f"<{name}><x/></{name}>", model=f'<bind nodeset="/data/{name}/x" calculate="1"/>')
    found = manifest_usage.Uses()
    manifest_usage.xform_uses(xml, manifest, "form:0.0", found)
    paths = {
        difference.path
        for use in found.uses
        if use.where.rsplit("}", 1)[-1] == f"{name}[1]"
        for difference in manifest_usage.unclassified("d", [use], manifest)
        if "/refused/hidden-value-with-children" in difference.path
    }
    suffix = "" if part is None else f"/{part}"
    assert paths == {f"/xform:model~1instance~1*~1*/refused/hidden-value-with-children{suffix}"}


def test_types_vellum_drops_or_rewrites_on_selects_secrets_and_savetocase_leaves(manifest):
    xml = _form(
        data="<choice/><word/><pin/><op><case xmlns='http://commcarehq.org/case/transaction/v2' case_id=''"
        " date_modified='' user_id=''><update><when/></update></case></op>".replace(
            "<op>", '<op vellum:role="SaveToCase">'
        ),
        model="""<bind nodeset="/data/choice" type="xsd:int"/><bind nodeset="/data/word" type="xsd:string"/>
          <bind nodeset="/data/pin" type="xsd:int"/>
          <bind nodeset="/data/op/case/update/when" type="xsd:dateTime" calculate="now()"/>
          <bind nodeset="/data/op/case/@date_modified" type="xsd:dateTime" calculate="now()"/>""",
        body="""<select1 ref="/data/choice"><item><value>a</value></item></select1>
          <select1 ref="/data/word"><item><value>a</value></item></select1><secret ref="/data/pin"/>""",
    )
    binds = {
        use.where.rsplit("/", 2)[-2]: use
        for use in _uses(xml, manifest, "jr-type:int")
        + _uses(xml, manifest, "jr-type:string")
        + _uses(xml, manifest, "jr-type:dateTime")
    }

    def verdicts(reader):
        return {where: reader(use, manifest) for where, use in sorted(binds.items())}

    assert verdicts(classes.non_choice_type_on_select) == {
        "bind[1]": True,  # xsd:int on a select1: Vellum drops it
        "bind[2]": False,  # a string on a select1 is Vellum's own
        "bind[3]": False,  # not a select
        "bind[4]": False,
        "bind[5]": False,
    }
    assert verdicts(classes.numeric_type_on_secret)["bind[3]"] is True
    assert verdicts(classes.numeric_type_on_secret)["bind[1]"] is False
    leaf = verdicts(classes.savetocase_leaf_type)
    # A type on an update leaf is dropped; the @date_modified Vellum types itself is no leaf.
    assert (leaf["bind[4]"], leaf["bind[5]"], leaf["bind[1]"]) == (True, False, False)


def test_an_inputs_type_and_appearance_as_vellum_reads_them(manifest):
    xml = _form(
        data="<a/><b/><c/><d/><e/><f/><g/>",
        model="""<bind nodeset="/data/a" type="xsd:decimal"/><bind nodeset="/data/b" type="xsd:Int"/>
          <bind nodeset="/data/c" type="int"/><bind nodeset="/data/d" type="xsd:long"/>
          <bind nodeset="/data/f" type="xsd:string"/>""",
        body="""<input ref="/data/a"/><input ref="/data/b"/><input ref="/data/c"/><input ref="/data/d"/>
          <input ref="/data/e" appearance="Numbers"/><input ref="/data/f" appearance="numeric"/>
          <input ref="/data/g" readonly="true()"/>""",
    )
    inputs = {use.where.rsplit("/", 1)[-1]: use for use in _uses(xml, manifest, "jr-control:input")}
    order = sorted(inputs)

    def verdicts(reader):
        return [reader(inputs[where], manifest) for where in order]

    # Vellum writes xsd:string for a type it does not know, and xsd:int for xsd:Int, which Core reads apart
    # (its type names are case-sensitive); "int" without its prefix is the same state as xsd:int.
    assert verdicts(classes.type_vellum_does_not_write) == [True, True, False, False, False, False, False]
    assert verdicts(classes.long_input) == [False, False, False, True, False, False, False]
    # Untyped with Numbers as the whole appearance; a typed one with numeric is Vellum's phone number.
    assert verdicts(
        classes.VALUE_CLASSES["questions/an-input-whose-bind-has-no-type-with-numeric-or-numbers-ignoring"]
    ) == [
        False,
        False,
        False,
        False,
        True,
        False,
        False,
    ]
    assert verdicts(classes.readonly_input) == [False] * 6 + [True]


def test_setvalues_vellum_keeps_as_defaults_its_plugins_take_and_the_rest(manifest):
    xml = _form(
        data="""<top/><rows jr:template=""><cell/></rows>
          <iter vellum:role="Repeat" ids="" count="" current_index="">
           <item id="" index="" jr:template=""><v/></item></iter>
          <made vellum:role="SaveToCase"><case xmlns="http://commcarehq.org/case/transaction/v2" case_id=""
          date_modified="" user_id=""><create><case_name/></create></case></made><flag x=""/>""",
        model="""<setvalue event="xforms-ready" ref="/data/top" value="1"/>
          <setvalue event="xforms-ready" ref="/data/rows/cell" value="1"/>
          <setvalue event="jr-insert" ref="/data/rows/cell" value="1"/>
          <setvalue event="xforms-value-changed" ref="/data/top" value="2"/>
          <setvalue event="xforms-revalidate" ref="/data/top" value="now()"/>
          <setvalue event="xforms-ready" ref="/data/iter/@ids" value="join(' ', /data/top)"/>
          <setvalue event="xforms-ready" ref="/data/iter/@count" value="count-selected(/data/iter/@ids)"/>
          <setvalue event="jr-insert" ref="/data/iter/item/@index" value="int(/data/iter/@current_index)"/>
          <setvalue event="jr-insert" ref="/data/iter/item/@id" value="selected-at(/data/iter/@ids, ../@index)"/>
          <setvalue event="xforms-ready" ref="/data/made/case/@case_id" value="uuid()"/>
          <setvalue event="xforms-ready" ref="/data/flag/@x" value="1"/>
          <x:setvalue event="xforms-ready" ref="/data/top" value="3"/>""",
        body="""<input ref="/data/top"><setvalue event="xforms-value-changed" ref="/data/top" value="4"/></input>
          <group ref="/data/rows"><repeat nodeset="/data/rows"><input ref="/data/rows/cell"/></repeat></group>""",
    )
    uses = _uses(xml, manifest, "jr-action:setvalue")
    model = [use for use in uses if "/model[1]/" in use.where]
    nested = [use for use in uses if "/h:body[1]/" in use.where]
    # Core dispatches the foreign-namespace one by its local name too (the last of the model's).
    assert len(model) == 12 and len(nested) == 1
    assert [classes.foreign_namespace_model_child(use, manifest) for use in model] == [False] * 11 + [True]
    model = model[:11]

    def verdicts(reader, among):
        return [reader(use, manifest) for use in among]

    assert verdicts(classes.default_event_mismatching_placement, model) == [
        False,  # a default outside repeats at form load
        True,  # xforms-ready inside a repeat: a save rewrites it to jr-insert
        False,
        False,  # not a default's event
        False,
        False,  # a model iteration's
        False,
        False,
        False,
        False,  # a SaveToCase create's Case ID
        False,  # an attribute is no question
    ]
    assert verdicts(classes.form_level_setvalue, model) == [
        False,
        False,
        False,
        True,  # xforms-value-changed
        True,  # an authored xforms-revalidate
        False,
        False,
        False,
        False,
        False,
        True,  # a setvalue on a non-question ref no plugin takes
    ]
    assert verdicts(classes.form_level_setvalue, nested) == [False]
    assert verdicts(classes.action_nested_in_control, nested + model[:1]) == [True, False]


def test_a_setvalue_core_reads_otherwise_than_nova_writes_is_form_level_and_no_default(manifest):
    """Core reads a setvalue's ``bind`` before its ``ref``, a relative ``ref`` from ``/``, an attribute of the name
    in any namespace (the form builder's ``vellum:`` shadows stripped before a device reads the form), and the
    element's text where there is no ``value`` (``XFormParser.parseSetValueAction``), while the form builder reads
    the plain ``ref`` alone. Nova's reader holds a setvalue's target only where the two agree, in the spelling Nova
    writes (``xform/model.ts::heldSetvalueRef``), and refuses every other model setvalue under the form-level
    setvalue's entry, so the classes read it so too: form-level, and no question's default, first or second. The
    plausible failure is the form builder's reading, which takes the first five as defaults of ``top``."""
    xml = _form(
        data="<top/><other/>",
        model="""<bind nodeset="/data/other" id="other_bind"/>
          <setvalue event="xforms-ready" ref="/data/top" bind="other_bind" value="1"/>
          <setvalue event="xforms-ready" ref="data/top" value="1"/>
          <setvalue event="xforms-ready" x:ref="/data/other" ref="/data/top" value="1"/>
          <setvalue event="xforms-ready" ref="/data/top">1</setvalue>
          <setvalue x:event="xforms-revalidate" event="xforms-ready" ref="/data/top" value="1"/>
          <setvalue event="xforms-ready" vellum:ref="#form/top" ref="/data/top" value="1"/>
          <setvalue event="xforms-ready" ref="/data/top" value="2"/>""",
        body="""<input ref="/data/top"/><input ref="/data/other"/>""",
    )
    uses = [use for use in _uses(xml, manifest, "jr-action:setvalue") if "/model[1]/" in use.where]
    assert len(uses) == 7
    assert [classes.form_level_setvalue(use, manifest) for use in uses] == [True] * 5 + [False, False]
    assert [classes.default_event_mismatching_placement(use, manifest) for use in uses] == [False] * 7
    # The sixth is the first default of ``top`` Core and the form builder agree on, so the seventh is its second.
    assert [classes.second_default(use, manifest) for use in uses] == [False] * 6 + [True]


def test_a_body_element_binds_to_its_node_as_core_binds_it(manifest):
    """Core binds a control by its ``bind`` wherever it holds one, a repeat by its ``nodeset`` and any other control
    by its ``ref`` (``XFormParser.parseControl``, ``parseGroup``); a group holding only ``nodeset`` binds none of its
    own. The plausible failure is the form builder's order (``ref``, else ``nodeset``, else ``bind``), which binds
    the first input to ``a`` and the group to ``g``."""
    xml = _form(
        data="<a/><b/><g><c/></g><r><d/></r>",
        model="""<bind nodeset="/data/a"/><bind nodeset="/data/b" id="b_bind"/><bind ref="/data/c" id="c_bind"/>""",
        body="""<input ref="/data/a" bind="b_bind"/><group nodeset="/data/g"><input ref="/data/g/c"/></group>
          <repeat nodeset="/data/r"><input ref="/data/r/d"/></repeat><repeat ref="/data/r"/>
          <input nodeset="/data/a"/><input bind="c_bind"/>""",
    )
    form = classes.Form(etree.fromstring(xml), "form:0.0")
    body = form.root.find("{http://www.w3.org/1999/xhtml}body")
    controls = [element for element in body if isinstance(element.tag, str)]
    assert [form.control_path(control) for control in controls] == [
        "/data/b",  # its bind, before its ref
        None,  # a group holding only nodeset
        "/data/r",  # a repeat's nodeset
        None,  # a repeat holding only ref
        None,  # a question holding only nodeset
        None,  # a bind holding only ref has no path
    ]
    assert [classes._local(control) for control in form.question_controls("/data/b")] == ["input"]
    assert form.question_controls("/data/a") == []
    assert form.question_controls("/data/g") == []


def test_hqs_build_output_is_in_no_source_class_of_a_setvalue(manifest):
    """HQ's meta block and case blocks are its build's (``XForm._add_meta_2``, ``_create_casexml``): a
    local archive carries them as HQ's build does, and they are no authored setvalue."""
    xml = _form(
        data="""<q/><case xmlns="http://commcarehq.org/case/transaction/v2" case_id="" date_modified=""
          user_id=""><create><case_name/></create></case><orx:meta xmlns:orx="http://openrosa.org/jr/xforms">
          <orx:timeEnd/><orx:drift/></orx:meta>""",
        model="""<setvalue ref="/data/case/@case_id" event="xforms-ready"
            value="instance('commcaresession')/session/data/case_id_new_patient_0"/>
          <setvalue ref="/data/meta/timeEnd" value="now()" event="xforms-revalidate"/>
          <setvalue ref="/data/meta/drift" value="now()" event="xforms-revalidate"/>""",
        body="""<input ref="/data/q"/>""",
    )
    uses = _uses(xml, manifest, "jr-action:setvalue")
    # The case block's and HQ's own timeEnd are the build's; a drift HQ never writes so is authored.
    assert [classes.form_level_setvalue(use, manifest) for use in uses] == [False, False, True]


def test_a_head_child_core_dispatches_other_than_hqs_own(manifest):
    xml = _form(
        data="<q/>",
        body="""<input ref="/data/q"/>""",
        head="""<odkx:intent id="q" class="org.example.CALLOUT"/><x:extra><x:input ref="/data/q"/></x:extra>
          <vellum:hashtags>{}</vellum:hashtags>""",
    )
    controls = {
        use.where: classes.head_child(use, manifest)
        for key in ("jr-control:model", "jr-control:title", "jr-control:intent", "jr-control:input")
        for use in _uses(xml, manifest, key)
    }
    assert controls == {
        "/h:html/h:head[1]/model[1]": False,
        "/h:html/h:head[1]/h:title[1]": False,
        "/h:html/h:head[1]/odkx:intent[1]": False,  # HQ's own callout tag, by its namespace
        "/h:html/h:head[1]/{http://example.org/elsewhere}extra[1]/{http://example.org/elsewhere}input[1]": True,
        "/h:html/h:body[1]/input[1]": False,
    }


def test_an_upload_mediatype_as_vellum_and_core_read_it(manifest):
    xml = _form(
        data="<a/><b/><c/><d/>",
        body="""<upload ref="/data/a" mediatype="image/*"/><upload ref="/data/b" mediatype="IMAGE/*"/>
          <upload ref="/data/c" mediatype="application/*,text/*"/><upload ref="/data/d"/>""",
    )
    uses = _uses(xml, manifest, "jr-control:upload")
    assert [classes.other_upload_mediatype(use, manifest) for use in uses] == [False, True, False, True]


COUNTED = _form(
    data="""<n/><d/><t/><size/><nova_count_a/><nova_count_b/><nova_count_c/><nova_count_e/><nova_count_k/>
      <a jr:template=""><x/></a><b jr:template=""><x/></b><c jr:template=""><x/></c><e jr:template=""><x/></e>
      <f jr:template=""><x/></f><g jr:template=""><x/></g><h jr:template=""><x/></h><k jr:template=""><x/></k>
      <iter vellum:role="Repeat" ids="" count="" current_index=""><item id="" index="" jr:template=""/></iter>""",
    model="""<bind nodeset="/data/n" type="xsd:int"/><bind nodeset="/data/d" type="xsd:double"/>
      <bind nodeset="/data/t" type="xsd:string"/><bind nodeset="/data/size" type="xsd:int"/>
      <bind nodeset="/data/nova_count_a" type="xsd:int" calculate="3"/>
      <bind nodeset="/data/nova_count_b" type="xsd:int" calculate="/data/size + 0.7"/>
      <bind nodeset="/data/nova_count_c" type="xsd:int" calculate="if(/data/t = 'pump', 2, 0)"/>
      <bind nodeset="/data/nova_count_k" type="xsd:int" calculate="if(/data/t = 'pump', 2, count(/data/a))"/>
      <bind nodeset="/data/nova_count_e" type="xsd:int" calculate="/data/size div 2"/>
      <bind nodeset="/data/iter/@count" calculate="count-selected(/data/iter/@ids)"/>""",
    body="""<input ref="/data/n"/><input ref="/data/d"/><input ref="/data/t"/><input ref="/data/size"/>
      <group><repeat nodeset="/data/a" jr:count="/data/nova_count_a"/></group>
      <group><repeat nodeset="/data/b" jr:count="/data/nova_count_b"/></group>
      <group><repeat nodeset="/data/c" jr:count="/data/nova_count_c"/></group>
      <group><repeat nodeset="/data/e" jr:count="/data/nova_count_e"/></group>
      <group><repeat nodeset="/data/f" jr:count="/data/d"/></group>
      <group><repeat nodeset="/data/g" jr:count="/data/t"/></group>
      <group><repeat nodeset="/data/h" jr:count="instance('casedb')/casedb/case[1]/n"/></group>
      <group ref="/data/iter"><repeat nodeset="/data/iter/item" jr:count="/data/iter/@count"/></group>
      <group><repeat nodeset="/data/k" jr:count="/data/nova_count_k"/></group>""",
)


def test_a_repeat_count_by_what_it_names(hq, manifest, core_runner):
    """Each count class read on the repeat and the group around it alike, over the readings the observation
    makes (Core's parse of the count; HQ's XPath grammar's structure of a hidden value's calculate, typed as
    Nova's types type it)."""
    readings = manifest_usage.Readings.of(observed_manifest.readings(core_runner, forms=[COUNTED]))
    repeats = _uses(COUNTED, manifest, "jr-control:repeat", readings=readings)
    groups = _uses(COUNTED, manifest, "jr-control:group", readings=readings)
    assert len(repeats) == len(groups) == 9

    def verdicts(reader):
        on_repeats = [reader(use, manifest) for use in repeats]
        assert on_repeats == [reader(use, manifest) for use in groups]
        return on_repeats

    # literal 3, size + 0.7, if(_, 2, 0), size div 2, decimal q, text q, other instance, model iteration, and a
    # call after a comma (if()'s third argument), which eulxml's lexer refuses and the observation's grammar reads
    assert verdicts(classes.count_from_non_integer_hidden_value) == [False, True, False, True] + [False] * 5
    assert verdicts(classes.count_from_decimal_question) == [False] * 4 + [True, False, False, False, False]
    assert verdicts(classes.count_from_other_question) == [False] * 4 + [False, True, False, False, False]
    assert verdicts(classes.count_outside_form_data) == [False] * 6 + [True, False, False]


RELATIVE_COUNTS = _form(
    data="""<iter vellum:role="Repeat" ids="" count="" current_index=""><item id="" index="" jr:template=""/></iter>
      <rows jr:template=""/><n/>""",
    model="""<bind nodeset="/data/iter/@count" calculate="count-selected(../@ids)"/>
      <bind nodeset="/data/n" type="xsd:int" calculate="count(current()/../rows)"/>""",
    body="""<group ref="/data/iter"><repeat nodeset="/data/iter/item" jr:count="/data/iter/@count"/></group>
      <group><repeat nodeset="/data/rows" jr:count="/data/n"/></group>""",
)


def test_a_count_read_through_a_calculate_from_its_own_node(hq, manifest, core_runner):
    """A calculate's relative path, and its path from ``current()``, are read from the calculate's own node: a model
    iteration's count reads its container's ids (``../@ids`` from ``@count``), not its rows, and a count reading
    ``current()/../rows`` from a hidden value beside the repeat reads the rows it creates."""
    readings = manifest_usage.Readings.of(observed_manifest.readings(core_runner, forms=[RELATIVE_COUNTS]))
    counts = _uses(RELATIVE_COUNTS, manifest, "xform:repeat@jr:count", readings=readings)
    assert [classes.count_reading_its_rows(use, manifest) for use in counts] == [False, True]


# The app JSON -------------------------------------------------------------------------


def _app(modules, **fields):
    return {"doc_type": "Application", "langs": ["en"], "modules": modules, **fields}


def _module(forms=(), **fields):
    return {
        "doc_type": "Module",
        "unique_id": fields.pop("unique_id", "m"),
        "case_type": "patient",
        "forms": list(forms),
        **fields,
    }


def _app_uses(app, manifest, key):
    found = manifest_usage.Uses()
    manifest_usage.app_json_uses(app, manifest, "app.json", found)
    return [use for use in found.uses if use.key == key]


def _form_json(requires="case", **actions):
    return {"doc_type": "Form", "unique_id": "f", "requires": requires, "actions": actions}


ALWAYS, NEVER = {"type": "always"}, {"type": "never"}


CONDITIONAL_REGISTER = {"type": "if", "question": "/data/accept", "answer": "yes", "operator": "="}


def _conditional_registration_app(condition, *, inline=True, workflow="case_list", form_workflow="default", bare=False):
    registration = {
        **_form_json("none", open_case={"condition": condition}),
        "unique_id": "register",
        "post_form_workflow": form_workflow,
    }
    host = _module(
        [] if bare else [_form_json()],
        search_config={"inline_search": inline, "auto_launch": True, "properties": [{"name": "patient_name"}]},
        case_list={"show": True},
        case_list_form={"form_id": "register", "post_form_workflow": workflow},
    )
    return _app([host, _module([registration], unique_id="registration-menu")])


def test_inline_search_reads_the_new_case_on_return_from_conditional_registration(manifest):
    def returned(condition, **options):
        app = _conditional_registration_app(condition, **options)
        [use] = _app_uses(app, manifest, "schema:Module.case_list_form")
        return classes.registration_return_search_needs_created_case(use, manifest)

    assert returned(CONDITIONAL_REGISTER, workflow="default") is True
    assert returned(NEVER) is False
    assert returned(CONDITIONAL_REGISTER, inline=False) is False
    assert returned(CONDITIONAL_REGISTER, form_workflow="root") is False
    assert returned(CONDITIONAL_REGISTER, bare=True) is False


def test_a_forms_case_actions_by_the_action_a_use_sits_in(manifest):
    extension = {"case_type": "child", "condition": ALWAYS, "relationship": "extension"}
    survey_child = _form_json("none", subcases=[extension])
    lone_never = _form_json("case", update_case={"condition": NEVER}, close_case={"condition": NEVER})
    closing = _form_json("case", update_case={"condition": NEVER}, close_case={"condition": ALWAYS})
    conditional = _form_json(
        "none", open_case={"condition": {"type": "if", "question": "/data/q"}}, subcases=[extension]
    )
    app = _app([_module([survey_child, lone_never, closing, conditional])])
    actions = _app_uses(app, manifest, "schema:Form.actions")
    assert [classes.child_cases_without_open(use, manifest) for use in actions] == [True, False, False, False]
    assert [classes.extension(use, manifest) for use in actions] == [True, False, False, True]
    assert [classes.update_never_followup_alone(use, manifest) for use in actions] == [False, True, False, False]
    # A use in another action of the same form is in no class about this one: the open case's condition type
    # is not the child case's.
    types = [use for use in _app_uses(app, manifest, "schema:FormActionCondition.type") if "/forms/3/" in use.where]
    open_condition = next(use for use in types if "/open_case/" in use.where)
    child_condition = next(use for use in types if "/subcases/" in use.where)
    assert classes.extension(open_condition, manifest) is False
    assert classes.extension(child_condition, manifest) is True


def test_a_case_list_columns_value_by_the_column_a_use_sits_in(manifest):
    columns = [
        {"doc_type": "DetailColumn", "field": "dob", "format": "date", "date_format": "%Y-%m-%d %I"},
        {"doc_type": "DetailColumn", "field": "dob", "format": "date", "date_format": "%d/%m/%Y"},
        {"doc_type": "DetailColumn", "field": "seen", "format": "time-ago", "time_ago_interval": 7.0},
        {"doc_type": "DetailColumn", "field": "seen", "format": "time-ago", "time_ago_interval": 3.0},
        {"doc_type": "DetailColumn", "field": "kind", "format": "enum", "enum": [{"key": "a&b", "value": {}}]},
        {"doc_type": "DetailColumn", "field": "loc", "format": "geo-points"},
    ]
    module = _module(case_details={"short": {"columns": columns}, "long": {"columns": []}})
    formats = _app_uses(_app([module]), manifest, "schema:DetailColumn.format")
    assert [classes.date_with_another_pattern(use, manifest) for use in formats] == [True] + [False] * 5
    assert [classes.time_ago_with_another_interval(use, manifest) for use in formats] == [False] * 3 + [
        True,
        False,
        False,
    ]
    assert [classes.enum_xml_special_key(use, manifest) for use in formats] == [False] * 4 + [True, False]
    # geo-points needs an address column beside it in the detail.
    assert [classes.geo_without_dependency(use, manifest) for use in formats] == [False] * 5 + [True]


def test_suite_field_widths_do_not_inherit_another_fields_icon_action(manifest):
    def field(action):
        return (
            '<field><header width="10%"><text><locale id="h"/></text></header>'
            '<template width="10%" form="image"><text><locale id="v"/></text></template>'
            + action + '</field>'
        )

    suite = (
        '<suite version="1"><detail id="m0_case_short"><title><text><locale id="t"/></text></title>'
        + field('') + field('<endpoint_action background="true"/>')
        + field('<endpoint_action endpoint_id="visit" background="true"/>')
        + '</detail></suite>'
    ).encode()
    found = manifest_usage.Uses()
    manifest_usage.runtime_xml_uses(suite, "SuiteParser", manifest, "local.ccz/suite.xml", found)
    for slot in ("header@width", "template@width", "template@form"):
        key = f"parser:DetailFieldParser/{slot}"
        uses = [use for use in found.uses if use.key == key]
        assert [classes.clickable_icon_unusable(use, manifest) for use in uses] == [False, True, None]
        assert manifest_usage.standing(manifest, uses[0])[0] == manifest_usage.HELD
        assert manifest_usage.standing(manifest, uses[1])[0] == manifest_usage.REFUSED
        assert manifest_usage.standing(manifest, uses[2])[0] == manifest_usage.UNDECIDED


def test_an_apps_settings_by_their_values(manifest):
    app = _app(
        [_module()],
        build_spec={"doc_type": "BuildSpec", "version": "2.54.0"},
        langs=["en", "EN-us", "en"],
        profile={"custom_properties": {"cc-index-case-search-results": "yes", "cc-auto-purge": "yes"}},
    )
    [spec] = _app_uses(app, manifest, "schema:Application.build_spec")
    [langs] = _app_uses(app, manifest, "schema:Application.langs")
    [profile] = _app_uses(app, manifest, "schema:Application.profile")
    assert classes.below_floor(spec, manifest) is True
    assert classes.invalid_or_repeated_code(langs, manifest) is True
    assert classes.custom_property_other(profile, manifest) is True
    held = _app([_module()], build_spec={"doc_type": "BuildSpec", "version": "2.57.0"}, langs=["en", "pt-br"])
    assert classes.below_floor(_app_uses(held, manifest, "schema:Application.build_spec")[0], manifest) is False
    assert classes.invalid_or_repeated_code(_app_uses(held, manifest, "schema:Application.langs")[0], manifest) is False


def test_menus_by_where_they_sit(manifest):
    parent = _module(unique_id="p")
    child = _module(unique_id="c", root_module_id="p")
    stranger = _module(unique_id="s")
    grandchild = _module(unique_id="g", root_module_id="c")
    app = _app([parent, stranger, child, grandchild])
    roots = {use.where: use for use in _app_uses(app, manifest, "schema:Module.root_module_id")}
    assert classes.grandchild(roots["/modules/3/root_module_id"], manifest) is True
    assert classes.grandchild(roots["/modules/2/root_module_id"], manifest) is False
    [modules] = _app_uses(app, manifest, "schema:Application.modules")
    # c is separated from p by s; HQ's menu moves keep a parent's children right after it.
    assert classes.child_menu_separated_from_its_parent(modules, manifest) is True
    ordered = _app([parent, child, grandchild, stranger])
    [kept] = _app_uses(ordered, manifest, "schema:Application.modules")
    assert classes.child_menu_separated_from_its_parent(kept, manifest) is False


def test_search_settings_and_prompts(manifest):
    search = {
        "properties": [
            {"name": "indices.parent"},
            {"name": "dob", "appearance": "address", "validations": [{"test": "true()"}]},
            # A date range over an address appearance is no address field: HQ's build writes the ``input_`` over
            # the appearance's ``input="address"``, and its Case List page shows the date range.
            {
                "name": "seen",
                "appearance": "address",
                "input_": "daterange",
                "validations": [{"test": "true()"}, {"test": "false()"}],
            },
        ],
        "default_properties": [{"property": "x_commcare_data_registry", "defaultValue": "'r'"}, {"property": "status"}],
        "search_button_label": {"en": "Search"},
    }
    app = _app([_module(search_config=search)], cloudcare_enabled=True)
    names = _app_uses(app, manifest, "schema:CaseSearchProperty.name")
    assert [classes.reserved_request_key(use, manifest) for use in names] == [True, False, False]
    appearance = _app_uses(app, manifest, "schema:CaseSearchProperty.appearance")
    assert [classes.address_with_required_or_validations(use, manifest) for use in appearance] == [True, False]
    validations = _app_uses(app, manifest, "schema:CaseSearchProperty.validations")
    assert [classes.later_validations(use, manifest) for use in validations] == [False, True]
    [defaults] = _app_uses(app, manifest, "schema:CaseSearch.default_properties")
    assert classes.data_registry_key(defaults, manifest) is True
    # A filter with no value is its own use, at the filter; the list that holds it is no use of that class.
    assert classes.missing_default_value(defaults, manifest) is False
    [unvalued] = _app_uses(app, manifest, "schema:DefaultCaseSearchProperty")
    assert unvalued.where == "/modules/0/search_config/default_properties/1"
    assert classes.missing_default_value(unvalued, manifest) is True
    [label] = _app_uses(app, manifest, "schema:CaseSearch.search_button_label")
    assert classes.other_search_button_label(label, manifest) is True
    # auto_launch false in an app that declares Web Apps (cloudcare_enabled) is the retiring legacy workflow.
    [auto] = _app_uses(
        _app([_module(search_config={**search, "auto_launch": True})], cloudcare_enabled=True),
        manifest,
        "schema:CaseSearch.auto_launch",
    ) or [None]
    assert auto is None or classes.list_first_with_web_apps(auto, manifest) is False
    [properties] = _app_uses(app, manifest, "schema:CaseSearch.properties")
    assert classes.list_first_with_web_apps(properties, manifest) is True


SEARCH_SUITE = b"""<suite version="1">
 <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="f"/></text></command>
  <instance id="results" src="jr://instance/remote/results"/>
  <session><datum id="case_id" nodeset="x" value="y"/></session></entry>
 <entry><form>http://example.org/g</form><command id="m0-f1"><text><locale id="g"/></text></command>
  <instance id="results:inline" src="jr://instance/remote/results:inline"/>
  <session><query url="https://example.org/s" storage-instance="results:inline" template="case" default_search="false">
   <prompt key="indices.parent"><display><text><locale id="p"/></text></display></prompt></query></session></entry>
 <detail id="d"><title><text><locale id="t"/></text></title>
  <variables/><field><header><text><locale id="h"/></text></header>
  <template><text><xpath function="."/></text></template></field>
 </detail>
</suite>"""


# A search's prompts with an input type no runtime names (``slider``) and one Core names (``date``).
# Two case lists with a Search action each: the first's condition reads the session, which its entry does not declare,
# and the second's the case database, which its entry's datum reads; the third action pushes another command.
BUTTON_SUITE = b"""<suite version="1">
 <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="f"/></text></command>
  <instance id="casedb" src="jr://instance/casedb"/>
  <session><datum id="case_id" nodeset="instance('casedb')/casedb/case[@case_type='client']" value="./@case_id"
   detail-select="m0_case_short"/></session></entry>
 <entry><form>http://example.org/g</form><command id="m1-f0"><text><locale id="g"/></text></command>
  <instance id="casedb" src="jr://instance/casedb"/>
  <session><datum id="case_id" nodeset="instance('casedb')/casedb/case[@case_type='client']" value="./@case_id"
   detail-select="m1_case_short"/></session></entry>
 <detail id="m0_case_short"><title><text><locale id="t"/></text></title>
  <field><header><text><locale id="h"/></text></header><template><text><xpath function="."/></text></template></field>
  <action auto_launch="false()" redo_last="false" relevant="instance('commcaresession')/session/context/username != 'demo'">
   <display><text><locale id="case_search.m0"/></text></display>
   <stack><push><mark/><command value="'search_command.m0'"/></push></stack></action>
 </detail>
 <detail id="m1_case_short"><title><text><locale id="t"/></text></title>
  <field><header><text><locale id="h"/></text></header><template><text><xpath function="."/></text></template></field>
  <action auto_launch="false()" redo_last="false" relevant="count(instance('casedb')/casedb/case) &gt; 0">
   <display><text><locale id="case_search.m1"/></text></display>
   <stack><push><mark/><command value="'search_command.m1'"/></push></stack></action>
  <action relevant="instance('commcaresession')/session/context/username != 'demo'">
   <display><text><locale id="r"/></text></display>
   <stack><push><command value="'m1-f1'"/></push></stack></action>
 </detail>
</suite>"""


INPUT_SUITE = b"""<suite version="1">
 <entry><form>http://example.org/g</form><command id="m0-f0"><text><locale id="g"/></text></command>
  <instance id="results:inline" src="jr://instance/remote/results:inline"/>
  <session><query url="https://example.org/s" storage-instance="results:inline" template="case" default_search="false">
   <prompt key="dob" input="slider"><display><text><locale id="p"/></text></display></prompt>
   <prompt key="seen" input="date" exclude="true()"><display><text><locale id="q"/></text></display></prompt>
  </query></session></entry>
</suite>"""


def _prompt_key_suite(key):
    """``SEARCH_SUITE`` with its one Search field keyed ``key``."""
    return SEARCH_SUITE.replace(b'key="indices.parent"', f"key={quoteattr(key)}".encode())


def test_a_suites_search_instances_and_prompts(manifest):
    found = manifest_usage.Uses()
    manifest_usage.runtime_xml_uses(SEARCH_SUITE, "SuiteParser", manifest, "local.ccz/suite.xml", found)
    schemes = [use for use in found.uses if use.key == "instance-scheme:results"]
    reader = classes.non_inline_search_form("results")
    # The first entry reads results with no query in its session: the search's rewind drops it.
    assert [reader(use, manifest) for use in schemes] == [True, False]
    [prompt] = [use for use in found.uses if use.key == "parser:QueryPromptParser/prompt@key"]
    assert classes.reserved_request_key(prompt, manifest) is True


# A registration form HQ's Register action opens after an empty inline search, its menu held off the menu: the action
# sits on the list a searching entry shows, by a ``<datum>`` where the list selects one case and by an
# ``<instance-datum>`` where it selects several (``suite_xml/xml_models.py::InstanceDatum``).
REGISTER_AFTER_SEARCH_SUITE = """<suite version="1">
  <detail id="m0_case_short"><title><text><locale id="t"/></text></title>
    <field><header><text><locale id="h"/></text></header><template><text><xpath function="."/></text></template></field>
    <action relevant="count(instance('results:inline')/results/case) = 0">
      <display><text><locale id="r"/></text></display>
      <stack><push><command value="'m1-f0'"/><datum id="case_id_new_patient_0" value="uuid()"/></push></stack>
    </action></detail>
  <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="c"/></text></command>
    <instance id="results:inline" src="jr://instance/remote/results:inline"/>
    <session>{query}
      <{datum} id="{datum_id}" nodeset="instance('results:inline')/results/case" value="./@case_id"
        detail-select="m0_case_short"/></session></entry>
  <entry><form>http://example.org/r</form><command id="m1-f0"><text><locale id="c"/></text></command>
    <session><datum id="case_id_new_patient_0" function="uuid()"/></session></entry>
  <menu id="m0"><text><locale id="m"/></text><command id="m0-f0"/></menu>
  <menu id="m1" relevant="false()"><text><locale id="m"/></text><command id="m1-f0"/></menu>
</suite>"""
INLINE_QUERY = (
    '<query url="https://example.org/s" storage-instance="results:inline" template="case" default_search="false">'
    '<data key="case_type" ref="\'patient\'"/></query>'
)


@pytest.mark.parametrize("datum,datum_id", [("datum", "case_id"), ("instance-datum", "selected_cases")])
def test_a_form_the_register_action_opens_is_reached_through_the_searching_entry_s_frame(datum, datum_id):
    """Contract: the form a list's Register action pushes is reached on the frame of the entry that shows the list,
    whether that entry's list selects one case or several. The plausible failure: a several-case list's
    ``<instance-datum>`` read as showing no list, so the form reads as reached with no query and its read of the
    Search answer is refused (``no-matches-multiple-home``)."""

    def register_entry(query):
        root = etree.fromstring(
            REGISTER_AFTER_SEARCH_SUITE.format(query=query, datum=datum, datum_id=datum_id).encode()
        )
        [entry] = [entry for entry in root if entry.tag == "entry" and entry.find("command").get("id") == "m1-f0"]
        return entry

    assert classes._reached_without_a_query(register_entry(INLINE_QUERY), "results:inline") is False
    assert classes._reached_without_a_query(register_entry(""), "results:inline") is True
    assert classes._reached_without_a_query(register_entry(INLINE_QUERY), "results:Family") is True
    named = INLINE_QUERY.replace("results:inline", "results:Family")
    assert classes._reached_without_a_query(register_entry(named), "results:Family") is False



ENDPOINT_SUITE = """<suite version="1">
  <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="c"/></text></command>
    <instance id="results:inline" src="jr://instance/remote/results:inline"/>
    <session>{query}<datum id="case_id" nodeset="instance('results:inline')/results/case" value="./@case_id"/>
    </session></entry>
  <endpoint id="visit"><argument id="case_id"/><stack><push><command value="'m0'"/>{pushed}
    <datum id="case_id" value="$case_id"/><command value="'m0-f0'"/></push></stack></endpoint>
  {other}
</suite>"""
ENDPOINT_QUERY = (
    '<query id="results:inline" value="https://example.org/case_fixture"><data key="case_id" ref="$case_id"/></query>'
)
ENDPOINT_MENU = '<menu id="m0"><text><locale id="m"/></text><command id="m0-f0"/></menu>'


def test_a_deep_link_s_push_starts_its_own_frame():
    """Contract: a deep link runs its stack on a session it starts empty (Formplayer's
    ``MenuController.navigateToEndpoint`` builds a new menu session; Android's ``AndroidSessionWrapper.
    executeEndpointStack``), so the form its ``<push>`` opens is reached after a query exactly where the push's steps
    before the form's command, or the entry's own session, hold one, as a ``<create>``'s. The plausible failures: an
    endpoint's push read as saying nothing, so a deep link into an inline search form leaves its read of the answers
    undecided (``endpoint-inline``), and one read as holding a query it does not hold."""

    def entry(query, pushed, other=""):
        root = etree.fromstring(ENDPOINT_SUITE.format(query=query, pushed=pushed, other=other).encode())
        [found] = [each for each in root if each.tag == "entry"]
        return found

    # Reached by the menu and by the link: each holds the query.
    both = entry(INLINE_QUERY, ENDPOINT_QUERY, ENDPOINT_MENU)
    assert classes._reached_without_a_query(both, "results:inline") is False
    # Reached by the link alone: its push's query is the frame's.
    assert classes._reached_without_a_query(entry("", ENDPOINT_QUERY), "results:inline") is False
    assert classes._reached_without_a_query(entry("", ""), "results:inline") is True
    # The menu reaches the form with no query, whatever the link holds.
    assert classes._reached_without_a_query(entry("", ENDPOINT_QUERY, ENDPOINT_MENU), "results:inline") is True
    # A push in no endpoint and on no case list still says nothing.
    stray = "<detail-free><stack><push><command value=\"'m0-f0'\"/></push></stack></detail-free>"
    assert classes._reached_without_a_query(entry(INLINE_QUERY, ENDPOINT_QUERY, stray), "results:inline") is None


def test_csql_comparisons_by_what_stands_on_their_value_side(hq, manifest, core_runner):
    queries = {
        "time": "'dob > \"10:30\"'",
        "date": "'dob > \"2024-01-01\"'",
        "number": "'visits >= 3'",
        "blank_metadata": "'date_opened > \"\"'",
        "today_metadata": "'date_opened >= today()'",
        "runtime": "concat('visits > ', /data/n)",
        # The device's today(), quoted: only the run time knows it, but Core always writes it as a date.
        "today": "concat('due <= \"', today(), '\"')",
        # A related case's property: eulxml builds the path with "/", which is no CSQL operator.
        "ancestor": 'concat("parent/@case_id = \'", /data/p, "\'")',
        # A unit only the run time knows names no unit of its own.
        "unit": "concat('within-distance(gps, ', \"'0 0'\", ', 200, \"', /data/u, '\")')",
    }
    suite = (
        b'<suite version="1"><remote-request><session><query url="u" storage-instance="results">'
        + b"".join(
            f'<data key="_xpath_query" ref="{text.replace(chr(34), "&quot;").replace("<", "&lt;")}"/>'.encode()
            for text in queries.values()
        )
        + b"</query></session></remote-request></suite>"
    )
    readings = manifest_usage.Readings.of(observed_manifest.readings(core_runner, runtimes=[suite]))
    found = manifest_usage.Uses()
    manifest_usage.runtime_xml_uses(suite, "SuiteParser", manifest, "local.ccz/suite.xml", found)
    manifest_usage.read_observed(found, manifest, readings)

    def verdict(reader, key, index):
        [use] = [use for use in found.uses if use.key == key and f"/data[{index}]/" in use.where]
        return reader(use, manifest)

    assert verdict(classes.untyped_right_side, "csql-op:>", 1) is True  # a time of day is no date
    assert verdict(classes.untyped_right_side, "csql-op:>", 2) is False
    assert verdict(classes.untyped_right_side, "csql-op:>=", 3) is False
    assert verdict(classes.non_date_value, "csql-metadata:date_opened", 4) is True  # '' is no date
    assert verdict(classes.non_date_value, "csql-metadata:date_opened", 5) is False
    # A value only the run time knows, spliced in unquoted: whether a guard keeps it a number is not read.
    assert verdict(classes.untyped_right_side, "csql-op:>", 6) is None
    assert verdict(classes.untyped_right_side, "csql-op:<=", 7) is False

    def keys(index):
        return {use.key for use in found.uses if f"/data[{index}]/" in use.where and use.key.startswith("csql-")}

    assert {"csql-op:=", "csql-metadata:@case_id"} <= keys(8)
    assert not {key for key in keys(8) if key.startswith("csql-op:") and key != "csql-op:="}
    assert "csql-fn:within-distance" in keys(9)
    assert not {key for key in keys(9) if key.startswith("csql-unit:")}


# Every reader, by its class's shapes ----------------------------------------------------------------------------
#
# Each value class the check reads has a refused shape (its reader says True) and an accepted shape beside it (the
# reader says False), each a use of a key the class's entry names, in an export as HQ, Vellum and Nova write one,
# found by the check's own extraction. A class the export cannot settle has the shape it leaves open (None) in place
# of a refused one, and a class every use of whose keys it takes has no accepted shape; both are named below with
# why. The shapes that need what HQ's and Core's readers read (a parse, a CSQL string, a calculate's structure, a
# media file) are read with the observation's readings of the same artifacts.


@dataclass(frozen=True)
class Shape:
    """One use of a value class's key and the verdict its reader gives it: the export (``form``: XForm bytes,
    ``app``: an app JSON, ``suite``: suite bytes), the key, where the use sits (its ``where``, or the end of it),
    and whether it needs the observation's readings (``media``: what a local archive holds beside it). A shape whose
    key the class's entry does not name (``named``) is a use of the class the check never consults its reader on,
    a gap in the inventory's keys (``UNCONSULTED``)."""

    export: str
    source: object
    key: str
    where: str
    verdict: bool | None
    readings: bool = False
    media: tuple = ()
    named: bool = True  # whether the class's entry names the key (False: a use of the class the check never sees)
    address_options: dict | None = None
    case_types: dict | None = None  # declared types, supplied beside the recorded export as a retained control's are
    # The configurations an app JSON was sent under (``App.configurations``), which a flag's class reads.
    configurations: tuple | None = None
    # How many uses of the key sit there: one, but where the expression reads the key more than once (a guard and
    # the read it guards), each read is a use and each takes the verdict.
    uses: int = 1
    # Builds linked to the form when a positive class needs its entry frame.
    entry_suites: tuple[bytes, ...] = ()
    # Whether the app JSON is the one HQ made (``App.authored``), which a class only Nova's reader settles there reads.
    authored: bool = False
    # Whether Nova's reader read that app (``App.read``): a corpus document's, which a class only that reader
    # settles takes as held.
    read: bool = False
    lookup_fields: tuple = ()
    legacy_lookup: bool = False
    # Positive rules whose supporting class is the only one that names the marker leave other shapes unheld.
    standing: str | None = None


def refused(export, source, key, where, **kw):
    return Shape(export, source, key, where, True, **kw)


def accepted(export, source, key, where, **kw):
    return Shape(export, source, key, where, False, **kw)


def unsettled(export, source, key, where, **kw):
    return Shape(export, source, key, where, None, **kw)


ARTIFACTS = {"form": "form:0.0", "app": "app.json", "suite": "local.ccz/suite.xml"}
# An itext value's own ``form`` attribute, a use beside each ``itext-form`` use at the same place, which takes the
# class of the form it names: a markdown class by the markdown rule, a big image by the text its reference names.
VALUE_FORM = "xform:model/itext/translation/text/value@form"
# Two project spaces an app JSON is sent to: one with DONT_INDEX_SAME_CASETYPE on, and one with no flag.
PLAIN = Configuration(
    name="minimum",
    flags=(),
    named_privileges=(),
    commcare_version="2.57.0",
    commtrack=False,
    sync_cases_on_form_entry=False,
    case_search_enabled=False,
)
SAME_TYPE_UNINDEXED = replace(PLAIN, name="DONT_INDEX_SAME_CASETYPE", flags=("DONT_INDEX_SAME_CASETYPE",))
CASE_NS = "http://commcarehq.org/case/transaction/v2"
ODKX = "http://opendatakit.org/xforms"


def _with_forms(app, **sources):
    """An app JSON carrying each form's XForm source in ``_attachments``, by the form's unique_id."""
    return {**app, "_attachments": {f"{unique_id}.xml": xml.decode() for unique_id, xml in sources.items()}}


def _detail_module(columns=(), long_columns=(), doc_type="Module", short=None, long=None, **fields):
    """A module whose case list holds ``columns`` and whose case detail ``long_columns``, each detail with the
    settings ``short`` and ``long`` give it."""
    details = {
        "doc_type": "DetailPair",
        "short": {"columns": list(columns), **(short or {})},
        "long": {"columns": list(long_columns), **(long or {})},
    }
    return _module(doc_type=doc_type, case_details=details, **fields)


def _column(field="name", fmt="plain", **fields):
    return {"doc_type": "DetailColumn", "field": field, "format": fmt, "header": {"en": field}, **fields}


def test_case_row_count_needs_the_direct_children_of_a_case(manifest):
    def classify(expr, search=()):
        app = _app([_detail_module(
            columns=[_column(expr, useXpathExpression=True), _column(expr)],
            long_columns=[_column(expr, useXpathExpression=True)],
            search_config={"doc_type": "CaseSearch", "properties": list(search)},
            short={"doc_type": "Detail", "filter": f"{expr} > 5"},
            long={"doc_type": "Detail"},
        )])
        return {use.where: kind for key in ("schema:Detail.filter", "schema:DetailColumn.field")
                for use in _app_uses(app, manifest, key) if (kind := classes.case_row_alternatives(use))}

    assert classify("count( * )") == {
        "/modules/0/case_details/short/columns/0/field": "calculated-lifting-into-value-expression",
        "/modules/0/case_details/short/filter": "lifts-into-predicate",
    }
    assert classify("count(*)", search=[_prompt("phone")]) == {
        "/modules/0/case_details/short/columns/0/field": "calculated-outside-value-expression",
        "/modules/0/case_details/short/filter": "outside-predicate",
    }
    for expr in ("*", "count(@*)", "count(index/*)", "count(*[1])", "count(child)", "count(*) + 1"):
        assert not classify(expr), expr


def test_case_row_position_and_debug_delay_depend_on_the_evaluation_site(manifest):
    def classify(predicate, field):
        app = _app([_detail_module(
            columns=[_column(field, useXpathExpression=True)],
            short={"doc_type": "Detail", "filter": predicate},
        )])
        [test] = _app_uses(app, manifest, "schema:Detail.filter")
        [cell] = _app_uses(app, manifest, "schema:DetailColumn.field")
        return (classes.case_row_alternatives(test), classes.outside_row_predicate(test, manifest),
                classes.outside_calculated_row(cell, manifest))

    assert classify("position() = 1", "case_name") == ("lifts-into-predicate", False, False)
    assert classify("position( phone ) >= 0", "sleep(1, case_name)") == ("outside-predicate", True, True)
    assert classify("sleep(1, true())", "sleep(0, case_name)") == ("lifts-into-predicate", False, False)
    for test in ("position(case_name) >= 0", "position(*) >= 0", "position(a/b) = 1", "position(phone, 2) = 0"):
        assert classify(test, "'sleep(1, case_name)'") == (None, False, False)
    for cell in ("sleep(1)", "sleep(-1, case_name)", "sleep(phone, case_name)", "sleep(1, unknown())"):
        assert classify("true()", cell) == (None, False, False)


def _case_count_shapes():
    def menu(search):
        prompts = [_prompt("phone")] if search else []
        return _app([_detail_module(
            columns=[_column("count(*)", useXpathExpression=True)],
            short={"doc_type": "Detail", "filter": "count(*) > 5"},
            search_config={"doc_type": "CaseSearch", "properties": prompts, "auto_launch": search, "inline_search": search},
        )])

    return {
        f"menus-and-case-lists/{entry}": (
            refused("app", menu(True), key, where),
            accepted("app", menu(False), key, where),
        )
        for entry, key, where in (
            ("detail-filter-value-outside-predicate", "schema:Detail.filter", "/case_details/short/filter"),
            ("usexpathexpression-field-xpath-outside-valueexpression", "schema:DetailColumn.field",
             "/case_details/short/columns/0/field"),
        )
    }


def _search_module(**config):
    return _module(search_config={"doc_type": "CaseSearch", **config})


def _prompt(name, **fields):
    return {"doc_type": "CaseSearchProperty", "name": name, **fields}


# A Search prompt's choice list, which Formplayer sends the client as ``itemsetChoices`` (``QueryResponseBean``).
OWNER_CHOICES = {
    "doc_type": "Itemset", "instance_id": "item-list:owners",
    "nodeset": "instance('item-list:owners')/owners_list/owners", "label": "name", "value": "id", "sort": "name",
}


def _default(prop, value=None):
    entry = {"doc_type": "DefaultCaseSearchProperty", "property": prop}
    return entry if value is None else {**entry, "defaultValue": value}


def _update(path):
    return {"doc_type": "ConditionalCaseUpdate", "question_path": path}


IF = {"type": "if", "question": "/data/q", "answer": "yes", "operator": "="}


def _if(question, answer="yes"):
    return {**IF, "question": question, "answer": answer}


def _subcase(**fields):
    return {"doc_type": "OpenSubCaseAction", "case_type": "child", "condition": ALWAYS, **fields}


# A form holding an input (q), a single select (s), a label (t), an upload (u) and a repeat (rep, with its name).
QUESTIONS = _form(
    data='<q/><s/><t/><u/><rep jr:template=""><name/></rep>',
    body="""<input ref="/data/q"/><select1 ref="/data/s"><item><value>a</value></item></select1>
      <trigger ref="/data/t"/><upload ref="/data/u" mediatype="image/*"/>
      <group><repeat nodeset="/data/rep"><input ref="/data/rep/name"/></repeat></group>""",
)


# A form whose one SaveToCase block creates a patient named by the answer and writes its risk, and the map Vellum
# computes from it (logic.js::LogicManager.caseReferences, saveToCase.js::getCaseSaveData), doc_type and all.
SAVE_TO_CASE_FORM = _form(
    data=f"""<q/><save vellum:role="SaveToCase" vellum:case_type="patient"><case xmlns="{CASE_NS}" case_id=""
     date_modified="" user_id=""><create><case_type/><case_name/></create><update><risk/></update></case></save>""",
    model="""<bind nodeset="/data/save/case/create/case_type" calculate="'patient'"/>
     <bind nodeset="/data/save/case/create/case_name" calculate="/data/q"/>
     <bind nodeset="/data/save/case/update/risk" calculate="/data/q"/>""",
    body='<input ref="/data/q"><label>Q</label></input>',
)
SAVED = {
    "/data/save": {
        "doc_type": "CaseSaveReference",
        "case_type": "patient",
        "properties": ["risk", "case_type", "case_name"],
        "create": True,
        "close": False,
    }
}


ORX = "http://openrosa.org/jr/xforms"


def _pollsensor_form(ref=None):
    """A form holding a GPS question and the ``pollsensor`` HQ's build writes: the bare one (``_add_pollsensor``'s
    ``elif``), or, with ``ref``, the one capturing the location into the meta block (``auto_gps_capture``)."""
    attributes = 'event="xforms-ready"' + (f' ref="{ref}"' if ref else "")
    return _form(
        data="<place/>",
        model=f'<bind nodeset="/data/place" type="geopoint"/><orx:pollsensor xmlns:orx="{ORX}" {attributes}/>',
        body='<input ref="/data/place"><label>P</label></input>',
    )


# A question and a Hidden Value its bind calculates.
HIDDEN_CALCULATED = _form(
    data="<q/><h/>",
    model='<bind nodeset="/data/h" calculate="/data/q"/>',
    body='<input ref="/data/q"><label>Q</label></input>',
)


def _question_app(form, **fields):
    """An app whose one module holds ``form`` (unique_id ``f``), its XForm being QUESTIONS."""
    return _with_forms(_app([_module([form])], **fields), f=QUESTIONS)


def _usercase_form(preload):
    """A follow-up whose active ``usercase_update`` writes the worker's ``visits`` and whose ``usercase_preload``
    loads ``preload`` (``{path: property}``)."""
    return _form_json(
        usercase_preload={"condition": ALWAYS, "preload": preload},
        usercase_update={"condition": ALWAYS, "update": {"visits": _update("/data/q")}},
    )


def _linked(link, target_requires="case", **target_module):
    """A form linking to the form of another module (``f2``), by ``link``."""
    source = {**_form_json("none"), "form_links": [link]}
    target = {**_form_json(target_requires), "unique_id": "f2"}
    return _app([_module([source]), _module([target], unique_id="m2", **target_module)])


def _advanced_linked(link):
    """A form linking to the advanced form ``f2`` of an advanced menu (``m2``) holding a load of a person chosen
    from the list (``case_id_person``) and a load of the worker's record (``case_id_worker``), which selects
    itself."""
    source = {**_form_json("none"), "form_links": [link]}
    target = {
        "doc_type": "AdvancedForm",
        "unique_id": "f2",
        "actions": {
            "doc_type": "AdvancedFormActions",
            "load_update_cases": [
                {"doc_type": "LoadUpdateAction", "case_tag": "worker", "case_type": "commcare-user",
                 "auto_select": {"doc_type": "AutoSelectCase", "mode": "usercase", "value_key": ""}},
                {"doc_type": "LoadUpdateAction", "case_tag": "person", "case_type": "patient"},
            ],
            "open_cases": [],
        },
    }
    advanced = {"doc_type": "AdvancedModule", "unique_id": "m2", "case_type": "patient", "forms": [target]}
    return _app([_module([source]), advanced])


def _root_linked(link, *, root_case_type, target_case_type="visit"):
    """A form linking to the case form (``f2``) of a child menu (``m2``, of ``target_case_type``) whose root's
    first form requires a case of ``root_case_type``."""
    source = {**_form_json("none"), "form_links": [link]}
    root = {**_module([{**_form_json("case"), "unique_id": "f3"}], unique_id="tp"), "case_type": root_case_type}
    target = _module([{**_form_json("case"), "unique_id": "f2"}], unique_id="m2", root_module_id="tp")
    return _app([_module([source]), root, {**target, "case_type": target_case_type}])


# A menu that selects its case's parent first, in the linking form's menu (``m``, of case type ``patient``).
PARENT_SELECT = {"parent_select": {"active": True, "relationship": "parent", "module_id": "m"}, "case_type": "visit"}


# A menu's search: one prompt (``util.py::module_offers_search``).
SEARCHING = {"doc_type": "CaseSearch", "properties": [{"doc_type": "CaseSearchProperty", "name": "name"}]}


def _child_linked(*, source_parent):
    """A form linking to a child menu (``m2``, under a parent of case type ``patient``), from a top-level menu
    (``source_parent`` None) or from a child menu whose parent has case type ``source_parent``."""
    source = {**_form_json("none"), "form_links": [{"doc_type": "FormLink", "module_unique_id": "m2"}]}
    modules = [
        _module(unique_id="tp"),
        _module([{**_form_json("case"), "unique_id": "f2"}], unique_id="m2", root_module_id="tp"),
    ]
    if source_parent is None:
        return _app([_module([source]), *modules])
    parent = {**_module(unique_id="sp"), "case_type": source_parent}
    return _app([_module([source], root_module_id="sp"), parent, *modules])


def _media_app(path, media_type, **fields):
    return _app(
        [_module()],
        multimedia_map={f"jr://file/{path}": {"doc_type": "HQMediaMapItem", "media_type": media_type}},
        **fields,
    )


def _labelled_media_app(medium, path, mapped, **fields):
    """An app whose one form's question carries ``path`` as its label's ``medium``, with that path's
    ``multimedia_map`` entry where ``mapped``, beside an entry for another file, so the map is used either way."""
    form = _form(
        data="<q/>",
        model=(
            '<itext><translation lang="en" default=""><text id="q-label"><value>Q</value>'
            f'<value form="{medium}">jr://file/{path}</value></text></translation></itext>'
            '<bind nodeset="/data/q" type="xsd:string"/>'
        ),
        body='<input ref="/data/q"><label ref="jr:itext(\'q-label\')"/></input>',
    )
    entries = {"jr://file/commcare/other.png": {"doc_type": "HQMediaMapItem", "media_type": "CommCareImage"}}
    if mapped:
        entries[f"jr://file/{path}"] = {
            "doc_type": "HQMediaMapItem",
            "media_type": "CommCareAudio" if medium == "audio" else "CommCareImage",
        }
    return _with_forms(_app([_module([_form_json("none")])], multimedia_map=entries, **fields), f=form)


def _image_column_app(mapped, **fields):
    """An app whose case list maps a status to the picture ``commcare/s.png`` in an image column, with that
    path's ``multimedia_map`` entry where ``mapped``, beside an entry for another file."""
    column = {
        "doc_type": "DetailColumn",
        "field": "status",
        "format": "enum-image",
        "enum": [{"key": "selected(., 'active')", "value": {"en": "jr://file/commcare/s.png"}}],
    }
    entries = {"jr://file/commcare/other.png": {"doc_type": "HQMediaMapItem", "media_type": "CommCareImage"}}
    if mapped:
        entries["jr://file/commcare/s.png"] = {"doc_type": "HQMediaMapItem", "media_type": "CommCareImage"}
    return _app([_detail_module([column])], multimedia_map=entries, **fields)


def _box(kind, body):
    return struct.pack(">I", 8 + len(body)) + kind + body


def _iso(brand, *tracks):
    """An ISO base media file: its ftyp brand and each track's handler and sample entry."""
    traks = b"".join(
        _box(
            b"trak",
            _box(
                b"mdia",
                _box(b"hdlr", b"\0" * 8 + handler + b"\0" * 12)
                + _box(b"minf", _box(b"stbl", _box(b"stsd", b"\0\0\0\0\0\0\0\1" + _box(codec, b"\0" * 16)))),
            ),
        )
        for handler, codec in tracks
    )
    return _box(b"ftyp", brand + b"\0\0\0\0" + brand) + _box(b"moov", traks)


def _wav(code, bits):
    fmt = struct.pack("<HHIIHH", code, 1, 8000, 8000 * bits // 8, bits // 8, bits)
    body = b"WAVE" + _box_le(b"fmt ", fmt) + _box_le(b"data", b"\0" * 16)
    return b"RIFF" + struct.pack("<I", len(body)) + body


def _box_le(kind, body):
    return kind + struct.pack("<I", len(body)) + body


def test_a_media_class_in_the_app_hq_made_is_read_from_the_file_hq_holds_at_its_path(manifest):
    """Contract: a multimedia map item of the app HQ made (``app_json_uses(..., authored=True)``) names the file HQ
    holds at the item's path, so its class is read from what the observation made of that file
    (``Readings.authored_media``, by the path the map gives it); an app Nova sends names the file of Nova's local
    archive at the reference's path (``Readings.media``). The plausible failures: a class left undecided at an
    item of HQ's app whose file Nova's archive does not hold under that path (a file Nova keeps elsewhere, or one
    no reference reads), one read from Nova's file where HQ holds another under the same path, and an item of HQ's
    app whose path HQ holds no file at (a starter app's stale item) left undecided where no format class can take
    it."""
    path = "commcare/b31d.png"
    readings = manifest_usage.Readings(
        questions={},
        expressions={},
        strings={},
        csql={},
        trees={},
        conditions={},
        media={path: {"mime": "image/png"}},
        authored_media={f"jr://file/{path}": {"mime": "image/svg+xml"}, "jr://file/unread.png": {"mime": "image/png"}},
    )
    app = _app(
        [_module()],
        multimedia_map={
            f"jr://file/{path}": {"doc_type": "HQMediaMapItem", "media_type": "CommCareImage"},
            "jr://file/unread.png": {"doc_type": "HQMediaMapItem", "media_type": "CommCareImage"},
            "jr://file/gone.png": {"doc_type": "HQMediaMapItem", "media_type": "CommCareImage"},
        },
    )

    def verdicts(authored):
        found = manifest_usage.Uses()
        manifest_usage.app_json_uses(app, manifest, "app.json", found, authored=authored)
        manifest_usage.read_observed(found, manifest, readings)
        uses = [use for use in found.uses if use.key == "media-class:CommCareImage"]
        return {use.where.split("/")[2]: classes.svg_image(use, manifest) for use in uses}

    # HQ holds no file at gone.png (its media view answers 404), so no format class takes the item.
    assert verdicts(True) == {
        "jr:~1~1file~1commcare~1b31d.png": True,
        "jr:~1~1file~1unread.png": False,
        "jr:~1~1file~1gone.png": False,
    }
    assert verdicts(False) == {
        "jr:~1~1file~1commcare~1b31d.png": False,
        "jr:~1~1file~1unread.png": None,
        "jr:~1~1file~1gone.png": None,
    }


def _png():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"\0\0\0\0")) + chunk(b"IEND", b"")
    )


TIFF = b"II*\x00\x08\x00\x00\x00\x00\x00\x00\x00\x00\x00"
SVG = b'<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>\n'
OGG_THEORA = b"OggS\x00\x02" + b"\0" * 22 + b"\x01\x2a\x80theora\x03\x02\x01" + b"\0" * 40
OGG_VORBIS = b"OggS\x00\x02" + b"\0" * 22 + b"\x01\x1e\x01vorbis" + b"\0" * 40


def _media_shapes(media_type, key, refused_file, accepted_file):
    """The refused and accepted shapes of a media class: a multimedia map item of ``media_type`` naming a file Nova's
    archive holds as ``refused_file`` and as ``accepted_file`` (each ``(name, bytes)``)."""
    shapes = []
    for make, (name, data) in ((refused, refused_file), (accepted, accepted_file)):
        path = f"commcare/{name}"
        shapes.append(
            make(
                "app",
                _media_app(path, media_type),
                key,
                f"/jr:~1~1file~1{path.replace('/', '~1')}/media_type",
                readings=True,
                media=((path, data),),
            )
        )
    return tuple(shapes)


def _questions():
    form = _form
    combobox = form(
        data="<a/><b/><c/>",
        body="""<select1 ref="/data/a" appearance="combobox2"><item><value>x</value></item></select1>
          <select1 ref="/data/b" appearance="combobox"><item><value>x</value></item></select1>
          <select1 ref="/data/c" appearance="compactcombobox"><item><value>x</value></item></select1>""",
    )
    setvalues = form(
        data='<top/><rows jr:template=""><cell/></rows>',
        model="""<setvalue event="xforms-ready" ref="/data/rows/cell" value="1"/>
          <setvalue event="xforms-ready" ref="/data/top" value="1"/>
          <setvalue event="xforms-value-changed" ref="/data/top" value="2"/>
          <x:setvalue event="xforms-ready" ref="/data/top" value="3"/>""",
        body="""<input ref="/data/top"><setvalue event="xforms-value-changed" ref="/data/top" value="4"/></input>
          <group><repeat nodeset="/data/rows"><input ref="/data/rows/cell"/></repeat></group>""",
    )
    case = f'<case xmlns="{CASE_NS}" case_id="" date_modified="" user_id="">'
    created = form(
        data=f'<made vellum:role="SaveToCase">{case}<create><case_name/></create></case></made>'
        f'<other vellum:role="SaveToCase">{case}<create><case_name/></create></case></other>',
        model="""<setvalue event="xforms-ready" ref="/data/made/case/@case_id" value="''"/>
          <setvalue event="xforms-ready" ref="/data/other/case/@case_id" value="uuid()"/>""",
    )
    # A blank and a file name on two attachment questions, and a text question's default beside them.
    capture_defaults = form(
        data="<photo/><report/><note/>",
        model="""<bind nodeset="/data/photo" type="binary"/><bind nodeset="/data/report" type="binary"/>
          <bind nodeset="/data/note" type="xsd:string"/>
          <setvalue event="xforms-ready" ref="/data/photo" value="''"/>
          <setvalue event="xforms-ready" ref="/data/report" value="'carry-forward.pdf'"/>
          <setvalue event="xforms-ready" ref="/data/note" value="'x'"/>""",
        body="""<upload ref="/data/photo" mediatype="image/*"/>
          <upload ref="/data/report" mediatype="application/*,text/*"/><input ref="/data/note"/>""",
    )
    data_defaults = form(
        data="<photo> \t </photo><report>carry-forward.pdf</report><note>x</note><group><audio>later.mp3</audio></group>",
        model="""<bind nodeset="/data/photo" type="binary"/><bind nodeset="/data/report" type="binary"/>
          <bind nodeset="/data/group/audio" type="binary"/>""",
        body="""<upload ref="/data/photo" mediatype="image/*"/><upload ref="/data/report" mediatype="application/*,text/*"/>
          <input ref="/data/note"/><group ref="/data/group"><upload ref="/data/group/audio" mediatype="audio/*"/></group>""",
    )
    data_path = "data[1]/{http://example.org/t}"
    root_child = "xform:model/instance/*/*"
    leaves = form(
        data=f'<q/><op vellum:role="SaveToCase">{case}<update><when/></update></case></op>',
        model="""<bind nodeset="/data/q" type="xsd:dateTime"/>
          <bind nodeset="/data/op/case/update/when" type="xsd:dateTime" calculate="now()"/>""",
        body='<input ref="/data/q"/>',
    )
    pair = form(
        data="<a/><b/>",
        model='<bind nodeset="/data/a" type="xsd:int"/><bind nodeset="/data/b" type="xsd:int"/>',
        body="""<select1 ref="/data/a"><item><value>x</value></item></select1><input ref="/data/b"/>""",
    )
    secret = form(
        data="<a/><b/>",
        model='<bind nodeset="/data/a" type="xsd:int"/><bind nodeset="/data/b" type="xsd:int"/>',
        body='<secret ref="/data/a"/><input ref="/data/b"/>',
    )

    def inputs(first, second, control="input", appearances=("", "")):
        binds = "".join(
            f'<bind nodeset="/data/{name}" type="{kind}"/>' for name, kind in (("a", first), ("b", second)) if kind
        )
        body = "".join(
            f'<{control} ref="/data/{name}"' + (f' appearance="{appearance}"' if appearance else "") + "/>"
            for name, appearance in zip("ab", appearances, strict=True)
        )
        return form(data="<a/><b/>", model=binds, body=body)

    callouts = form(
        data="<p/><c/>",
        model='<bind nodeset="/data/p" type="intent"/><bind nodeset="/data/c" type="intent"/>',
        head=f"""<odkx:intent id="p" class="{classes.PRINT_ACTION}"/>
          <odkx:intent id="c" class="org.example.CALLOUT"/>""",
        body='<input ref="/data/p" appearance="intent:c"/><input ref="/data/c" appearance="intent:p"/>',
    )
    meter_questions = form(
        data="<old_meter/><meter/><count/>",
        model='<bind nodeset="/data/old_meter" type="intent"/><bind nodeset="/data/meter" type="intent"/>',
        head="""<odkx:intent id="scanner" class="org.example.MEASURE"/>
                <odkx:intent id="meter" class="org.example.MEASURE"><response key="reading" ref="/data/count"/></odkx:intent>""",
        body='<input ref="/data/old_meter" appearance="intent:scanner"/><input ref="/data/meter" appearance="intent:meter"/>',
    )
    action_links = form(
        data="<meter/><auxiliary/><unowned/><stale/>",
        model='<bind nodeset="/data/meter" type="intent"/>',
        head='<odkx:intent id="meter" class="org.example.MEASURE"/><odkx:intent id="unowned" class="org.example.OLD"/>',
        body='<input ref="/data/meter" appearance="intent:meter"/><input ref="/data/auxiliary" appearance="intent:meter"/>'
             '<input ref="/data/unowned" appearance="intent:unowned"/><input ref="/data/stale" appearance="intent:lost"/>',
    )
    labels = form(
        data="<r/><t/>",
        body="""<input ref="/data/r" readonly="true()"><label>R</label></input>
          <trigger ref="/data/t"><label>T</label></trigger>""",
    )
    heads = form(data="<q/>", body='<input ref="/data/q"/>', head='<x:extra><x:input ref="/data/q"/></x:extra>')
    uploads = form(
        data="<a/><b/>", body='<upload ref="/data/a" mediatype="IMAGE/*"/><upload ref="/data/b" mediatype="image/*"/>'
    )
    image_sizes = form(
        data="<a/><b/>",
        model='<bind nodeset="/data/a" type="binary"/><bind nodeset="/data/b" type="binary"/>',
        body='<upload ref="/data/a" mediatype="image/*" jr:imageDimensionScaledMax="0px"/>'
        '<upload ref="/data/b" mediatype="image/*" jr:imageDimensionScaledMax="731px"/>',
    )
    setvalue = "jr-action:setvalue"
    group = "body[1]/group[{}]/repeat[1]"
    return {
        "questions/authored-orx-pollsensor": (
            refused("form", _pollsensor_form(), "jr-action:pollsensor", "pollsensor[1]"),
            refused("form", _pollsensor_form(), "jr-extension:PollSensorExtensionParser", "pollsensor[1]"),
        ),
        "questions/other-h-head-children-whose-local-name-or-a-descendant-s-core-or": (
            refused("form", heads, "jr-control:input", "{http://example.org/elsewhere}input[1]"),
            accepted("form", heads, "jr-control:input", "h:body[1]/input[1]"),
        ),
        "questions/type-on-a-savetocase-property-leaf-a-create-update-or-index": (
            refused("form", leaves, "xform:model/bind@type", "model[1]/bind[2]/@type"),
            accepted("form", leaves, "xform:model/bind@type", "model[1]/bind[1]/@type"),
            refused("form", leaves, "jr-type:dateTime", "model[1]/bind[2]/@type"),
            accepted("form", leaves, "jr-type:dateTime", "model[1]/bind[1]/@type"),
        ),
        "questions/a-select-whose-bind-type-is-neither-a-choice-type-nor-a-string": (
            refused("form", pair, "jr-type:int", "model[1]/bind[1]/@type"),
            accepted("form", pair, "jr-type:int", "model[1]/bind[2]/@type"),
        ),
        "questions/secret-with-a-numeric-bind-type": (
            refused("form", secret, "jr-type:int", "model[1]/bind[1]/@type"),
            accepted("form", secret, "jr-type:int", "model[1]/bind[2]/@type"),
        ),
        "questions/input-whose-bind-type-vellum-does-not-write-xsd-decimal-xsd": (
            refused("form", inputs("xsd:decimal", "xsd:int"), "jr-control:input", "body[1]/input[1]"),
            accepted("form", inputs("xsd:decimal", "xsd:int"), "jr-control:input", "body[1]/input[2]"),
        ),
        "questions/an-input-whose-bind-has-no-type-with-numeric-or-numbers-ignoring": (
            refused(
                "form",
                inputs("", "xsd:string", appearances=("Numbers", "numeric")),
                "jr-control:input",
                "body[1]/input[1]",
            ),
            accepted(
                "form",
                inputs("", "xsd:string", appearances=("Numbers", "numeric")),
                "jr-control:input",
                "body[1]/input[2]",
            ),
        ),
        "questions/a-secret-whose-bind-has-no-type-with-numeric-or-numbers-ignoring": (
            refused(
                "form",
                inputs("", "xsd:int", "secret", ("numeric", "numeric")),
                "jr-control:secret",
                "body[1]/secret[1]",
            ),
            accepted(
                "form",
                inputs("", "xsd:int", "secret", ("numeric", "numeric")),
                "jr-control:secret",
                "body[1]/secret[2]",
            ),
        ),
        "questions/long-xsd-long": (
            refused("form", inputs("xsd:long", "xsd:int"), "jr-control:input", "body[1]/input[1]"),
            accepted("form", inputs("xsd:long", "xsd:int"), "jr-control:input", "body[1]/input[2]"),
        ),
        "questions/intent-id-naming-an-odkx-intent-that-no-callout-question-writes": (
            refused("form", action_links, "appearance:android/intent:", "body[1]/input[3]/@appearance"),
            accepted("form", action_links, "appearance:android/intent:", "body[1]/input[2]/@appearance"),
        ),
        "questions/intent-id-on-any-input-naming-no-odkx-intent-in-the-form": (
            refused("form", action_links, "appearance:android/intent:", "body[1]/input[4]/@appearance"),
            accepted("form", action_links, "appearance:android/intent:", "body[1]/input[3]/@appearance"),
        ),
        "questions/android-app-callout-that-cannot-be-recreated": (
            refused("form", meter_questions, "jr-extension:IntentExtensionParser", "head[1]/odkx:intent[1]"),
            accepted("form", meter_questions, "jr-extension:IntentExtensionParser", "head[1]/odkx:intent[2]"),
        ),
        "questions/print-callout-class-org-commcare-dalvik-action-print-extra-cc": (
            refused("form", callouts, "jr-control:input", "body[1]/input[1]"),
            accepted("form", callouts, "jr-control:input", "body[1]/input[2]"),
            refused("form", callouts, "appearance:android/intent:", "body[1]/input[2]/@appearance"),
            accepted("form", callouts, "appearance:android/intent:", "body[1]/input[1]/@appearance"),
        ),
        "questions/input-readonly-true-control-attribute": (
            refused("form", labels, "jr-control:input", "body[1]/input[1]"),
            accepted("form", labels, "mug:Trigger", "data[1]/{http://example.org/t}t[1]", readings=True),
        ),
        "questions/jr-imagedimensionscaledmax-that-is-not-an-integer-or-is-greater": (
            refused("form", image_sizes, "jr-extension:UploadQuestionExtensionParser", "body[1]/upload[1]"),
            accepted("form", image_sizes, "jr-extension:UploadQuestionExtensionParser", "body[1]/upload[2]"),
        ),
        "questions/upload-with-any-other-mediatype-or-none": (
            refused("form", uploads, "jr-control:upload", "body[1]/upload[1]"),
            accepted("form", uploads, "jr-control:upload", "body[1]/upload[2]"),
        ),
        "questions/a-default-value-s-setvalue-whose-event-does-not-match-where-the": (
            refused("form", setvalues, setvalue, "model[1]/setvalue[1]"),  # xforms-ready inside a repeat
            accepted("form", setvalues, setvalue, "model[1]/setvalue[2]"),
        ),
        "questions/setvalue-event-xforms-value-changed-authored-xforms-revalidate": (
            refused("form", setvalues, setvalue, "model[1]/setvalue[3]"),
            accepted("form", setvalues, setvalue, "model[1]/setvalue[2]"),  # a question's default value
        ),
        "questions/default-other-than-blank-on-a-capture-question": (
            refused("form", capture_defaults, "xform:setvalue@value", "model[1]/setvalue[2]/@value"),
            accepted("form", capture_defaults, "xform:setvalue@value", "model[1]/setvalue[1]/@value"),
            accepted("form", capture_defaults, "xform:setvalue@value", "model[1]/setvalue[3]/@value"),
            refused("form", data_defaults, root_child, f"{data_path}report[1]"),
            refused("form", data_defaults, "xform:model/instance//*", f"{data_path}group[1]/{{http://example.org/t}}audio[1]"),
            accepted("form", data_defaults, root_child, f"{data_path}photo[1]"),
            accepted("form", data_defaults, root_child, f"{data_path}note[1]"),
        ),
        "questions/savetocase-create-at-the-form-root-whose-authored-case-id-xpath": (
            refused("form", created, setvalue, "model[1]/setvalue[1]", readings=True),
            accepted("form", created, setvalue, "model[1]/setvalue[2]", readings=True),
        ),
        "questions/actions-nested-inside-controls": (
            refused("form", setvalues, setvalue, "body[1]/input[1]/setvalue[1]"),
            accepted("form", setvalues, setvalue, "model[1]/setvalue[2]"),
        ),
        "questions/unknown-namespace-model-children-named-itext-instance-bind": (
            refused("form", setvalues, setvalue, "model[1]/{http://example.org/elsewhere}setvalue[1]"),
            accepted("form", setvalues, setvalue, "model[1]/setvalue[2]"),
        ),
        "questions/jr-count-naming-a-node-in-a-secondary-instance-or-no-node": (
            refused("form", COUNTED, "jr-control:repeat", group.format(7), readings=True),
            accepted("form", COUNTED, "jr-control:repeat", group.format(1), readings=True),
        ),
        "questions/jr-count-naming-a-decimal-question": (
            refused("form", COUNTED, "jr-control:repeat", group.format(5), readings=True),
            accepted("form", COUNTED, "jr-control:repeat", group.format(1), readings=True),
        ),
        "questions/jr-count-naming-any-other-question-kind-text-barcode-multi": (
            refused("form", COUNTED, "jr-control:repeat", group.format(6), readings=True),
            accepted("form", COUNTED, "jr-control:repeat", group.format(1), readings=True),
        ),
        "questions/jr-count-naming-a-hidden-value-whose-calculate-is-not-an-integer": (
            refused("form", COUNTED, "jr-control:repeat", group.format(2), readings=True),
            accepted("form", COUNTED, "jr-control:repeat", group.format(1), readings=True),
            accepted("form", COUNTED, "jr-control:repeat", group.format(9), readings=True),  # a call after a comma
        ),
        "questions/any-other-single-string-no-row-names-that-holds-a-value-android": (
            refused("form", combobox, "appearance:android/combobox", "select1[1]/@appearance"),
            accepted("form", combobox, "appearance:android/combobox", "select1[2]/@appearance"),
            accepted("form", combobox, "appearance:android/combobox", "select1[3]/@appearance"),  # a grid
        ),
    }


def _settings_and_forms():
    def app(**fields):
        return _app([_module()], **fields)

    def one_form(form, **module):
        return (
            _question_app(form, **module) if not module else _with_forms(_app([_module([form], **module)]), f=QUESTIONS)
        )

    actions = "/modules/0/forms/0/actions"
    subcases = f"{actions}/subcases"
    update = f"{actions}/update_case"
    multi = {"case_details": {"doc_type": "DetailPair", "short": {"multi_select": True}, "long": {}}}
    survey_child = _form_json("none", subcases=[_subcase(relationship="extension")])
    closing = _form_json("case", update_case={"condition": NEVER}, close_case={"condition": ALWAYS})
    lone_never = _form_json("case", update_case={"condition": NEVER}, close_case={"condition": NEVER})

    def named(names, langs=("en",)):
        """An app whose one form is named ``names``, its languages ``langs`` (the first the default)."""
        return _app([_module([{**_form_json("none"), "name": names}])], langs=list(langs))

    def advanced_named(names):
        app = _advanced_app()
        app["modules"][0]["forms"][0]["name"] = names
        return app

    form_name = "/modules/0/forms/0/name"

    def links(**link):
        return {"doc_type": "FormLink", "form_id": "f2", **link}

    def automatic(requires="none", case_type="patient", *, source=QUESTIONS, several=False, subcases=()):
        """A form of a ``case_type`` menu (choosing several cases where ``several``) whose XForm is ``source``,
        linked automatically to a patient follow-up (``f2``)."""
        form = {**_form_json(requires, subcases=list(subcases)), "form_links": [links(datums=[])]}
        module = _module([form], case_type=case_type, **(multi if several else {}))
        target = {**_form_json("case"), "unique_id": "f2"}
        return _with_forms(_app([module, _module([target], unique_id="m2")]), f=source, f2=QUESTIONS)

    translated_icon = "jr://file/commcare/image/mapped.png"

    def icon_profile(languages, carrier):
        return _with_forms(_app([
            _module([{
                **_form_json("none"),
                "media_image": {carrier: translated_icon},
            }], media_image={"en": "jr://file/commcare/image/menu.png"}),
        ], langs=["en", "fr"], build_profiles={"field": {
            "doc_type": "BuildProfile", "name": "Field", "langs": languages,
        }}, multimedia_map={translated_icon: {
            "media_type": "CommCareImage", "multimedia_id": "mapped-image",
        }}, translations={"en": {"modules.m0.icon": translated_icon}}), f=QUESTIONS)

    recording = "jr://file/commcare/audio/data/recording.mp3"

    def audio_profile(languages=None, carrier=None):
        form = _form_json("none")
        if carrier is not None:
            form["media_audio"] = {carrier: recording}
        source = _with_forms(_app([
            _module([form], media_audio={"en": "jr://file/commcare/audio/data/menu.mp3"}),
        ], langs=["en", "fr"], multimedia_map={recording: {
            "media_type": "CommCareAudio", "multimedia_id": "mapped-recording",
        }}, translations={"en": {"modules.m0.audio": recording}}), f=QUESTIONS)
        if languages is not None:
            source["build_profiles"] = {"field": {
                "doc_type": "BuildProfile", "name": "Field", "langs": languages,
            }}
        return source

    case_id = "instance('commcaresession')/session/data/case_id"
    workflow = "/modules/0/forms/0/post_form_workflow"
    translations = "schema:Application.translations"
    def generated_case_image(key):
        rule = {"model": "case", "field": "status", "format": "enum-image", "enum": [{"key": "active"}]}
        detail = {"doc_type": "DetailPair", "short": {"doc_type": "Detail", "columns": [rule]}}
        return _app([_module(case_type="person", case_details=detail)],
                    translations={"en": {key: "jr://file/commcare/image/patient.png"}})

    def navigation_icon(value):
        return _app([_module(media_image={"en": "jr://file/commcare/image/menu.png"})],
                    translations={"en": {"modules.m0.icon": value}})

    return {
        # Application and settings
        "application-and-settings/34p-hq-build-spec-below-nova-s-floor": (
            refused(
                "app",
                app(build_spec={"doc_type": "BuildSpec", "version": "2.54.0"}),
                "schema:Application.build_spec",
                "/build_spec",
            ),
            accepted(
                "app",
                app(build_spec={"doc_type": "BuildSpec", "version": "2.57.0"}),
                "schema:Application.build_spec",
                "/build_spec",
            ),
        ),
        "application-and-settings/50pp-hq-location-fixture-restore-only-hierarchical-fixture": (
            refused(
                "app",
                app(location_fixture_restore="only_hierarchical_fixture"),
                "schema:Application.location_fixture_restore",
                "/location_fixture_restore",
            ),
            accepted(
                "app",
                app(location_fixture_restore="both_fixtures"),
                "schema:Application.location_fixture_restore",
                "/location_fixture_restore",
            ),
        ),
        "application-and-settings/a-non-empty-langs-code-outside-that-grammar-or-repeated": (
            refused("app", app(langs=["en", "EN-us"]), "schema:Application.langs", "/langs"),
            refused("app", app(langs=["en", "fr", "en"]), "schema:Application.langs", "/langs"),
            accepted("app", app(langs=["en", "pt-br"]), "schema:Application.langs", "/langs"),
        ),
        "application-and-settings/translations-generated-case-image": (
            refused("app", generated_case_image("m0.case_short.case_status_1.enum.kactive"),
                    translations, "/translations"),
            accepted("app", generated_case_image("m0.search_short.case_status_1.enum.kactive"),
                     translations, "/translations", standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-navigation-icon-address": (
            refused("app", navigation_icon("https://example.invalid/icon.png"), translations, "/translations"),
            refused("app", navigation_icon("https://example.invalid/icon.png\rsource note"), translations, "/translations"),
            accepted("app", navigation_icon("jr://file/commcare/image/missing.png"), translations, "/translations",
                     standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-navigation-relative-icon-address": (
            refused("app", navigation_icon("./clinic.png"), translations, "/translations"),
            accepted("app", navigation_icon("clinic.png"), translations, "/translations",
                     standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-navigation-unresolved-icon-address": (
            refused("app", navigation_icon("not-an-installation-file"), translations, "/translations"),
            refused("app", navigation_icon("/hq/multimedia/file/missing.png"), translations, "/translations"),
            refused("app", navigation_icon("jr://unmapped/icon.png"), translations, "/translations"),
            # A mapped key no ordinary carrier requests leaves the release with HQ's pruning.
            refused("app", {**navigation_icon("commcare/image/pruned.png"),
                            "multimedia_map": {"commcare/image/pruned.png": {"media_type": "CommCareImage"}}},
                    translations, "/translations"),
            accepted("app", navigation_icon("http://example.invalid/icon.png"), translations, "/translations",
                     standing=manifest_usage.HELD),
            accepted("app", navigation_icon("jr://file/commcare/image/missing.png"), translations, "/translations",
                     standing=manifest_usage.HELD),
            accepted("app", navigation_icon("jr://file/commcare/image/missing.png\rnote"), translations, "/translations",
                     standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-navigation-local-address-without-file": (
            refused("app", navigation_icon("jr://file/commcare/image/missing.png"), translations, "/translations"),
            accepted("app", navigation_icon("https://example.invalid/icon.png"), translations, "/translations",
                     standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-menu-icon-without-mapping": (
            refused("app", _app([_module(media_image={"en": "jr://file/commcare/image/menu.png"})],
                    translations={"en": {"modules.m0.icon": "jr://file/commcare/image/missing.png"}}),
                    translations, "/translations"),
            refused("app", navigation_icon("jr://file/commcare/image/missing.png\rnote"), translations, "/translations"),
            accepted("app", _app([_module(media_image={"en": "jr://file/commcare/image/menu.png"})],
                     translations={"en": {"modules.m0.icon": "http://example.invalid/icon.png"}}),
                     translations, "/translations", standing=manifest_usage.HELD),
            accepted("app", _app([_module(media_image={"en": "jr://file/commcare/image/menu.png"})],
                     multimedia_map={"jr://file/commcare/image/mapped.png": {"multimedia_id": "supplied"}},
                     translations={"en": {"modules.m0.icon": "jr://file/commcare/image/mapped.png"}}),
                     translations, "/translations", standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-menu-audio-only-in-media-map": (
            refused("app", audio_profile(), translations, "/translations"),
            accepted("app", audio_profile(carrier="en"), translations, "/translations", standing=manifest_usage.HELD),
            accepted("app", audio_profile(carrier="fr"), translations, "/translations", standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-menu-audio-outside-installation-languages": (
            refused("app", audio_profile(["en"], "fr"), translations, "/translations"),
            accepted("app", audio_profile(["en"], "en"), translations, "/translations", standing=manifest_usage.HELD),
            accepted("app", audio_profile(["en", "fr"], "fr"), translations, "/translations", standing=manifest_usage.HELD),
            accepted("app", audio_profile(["fr"], "fr"), translations, "/translations", standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-menu-icon-only-in-media-map": (
            refused("app", _app([_module(media_image={"en": "jr://file/commcare/image/menu.png"})],
                    multimedia_map={"jr://file/commcare/image/mapped.png": {
                        "media_type": "CommCareImage", "multimedia_id": "mapped-image"
                    }}, translations={"en": {"modules.m0.icon": "jr://file/commcare/image/mapped.png"}}),
                    translations, "/translations"),
            accepted("app", _app([_module(media_image={"en": "jr://file/commcare/image/menu.png"})],
                     translations={"en": {"modules.m0.icon": "jr://file/commcare/image/mapped.png"}}),
                     translations, "/translations", standing=manifest_usage.HELD),
            unsettled("app", _app([_module(media_image={"en": "jr://file/commcare/image/menu.png",
                                                        "fr": "jr://file/commcare/image/mapped.png"})],
                     langs=["en", "fr"], multimedia_map={"jr://file/commcare/image/mapped.png": {
                         "media_type": "CommCareImage", "multimedia_id": "mapped-image"
                     }}, translations={"en": {"modules.m0.icon": "jr://file/commcare/image/mapped.png"}}),
                     translations, "/translations", standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-generated-menu-icon-outside-installation-languages": (
            refused("app", icon_profile(["en"], "fr"), translations, "/translations"),
            accepted("app", icon_profile(["en"], "en"), translations, "/translations", standing=manifest_usage.HELD),
            accepted("app", icon_profile(["en", "fr"], "fr"), translations, "/translations", standing=manifest_usage.HELD),
            accepted("app", icon_profile(["fr"], "fr"), translations, "/translations", standing=manifest_usage.HELD),
        ),
        "application-and-settings/translations-key-that-is-no-locale-record-under-its-own-name": (
            refused("app", app(translations={"en": {" home.start": "Begin"}}), translations, "/translations"),
            refused(
                "app", app(translations={"en": {"home.sync\nmodules.m0": "Rounds"}}), translations, "/translations"
            ),
            refused("app", app(translations={"en": {"tourn#e": "Tour"}}), translations, "/translations"),
            refused("app", app(translations={"en": {"x=y": "Begin"}}), translations, "/translations"),
            accepted("app", app(translations={"en": {"home.start": "Begin"}}), translations, "/translations"),
            # A language the app does not hold is read by nothing.
            accepted("app", app(translations={"fra": {" home.start": "Commencer"}}), translations, "/translations"),
            # The rest after a carriage return defines a string: the carriage-return entry refuses the key first.
            accepted("app", app(translations={"en": {"x=y": "Begin\rhome.start=Go"}}), translations, "/translations"),
        ),
        "application-and-settings/logo-refs-slot-path-other-than-the-uploader-s-jr-file-commcare": (
            refused(
                "app",
                app(logo_refs={"hq_logo_android_home": {"path": "jr://file/commcare/logo/abc.png"}}),
                "schema:Application.logo_refs",
                "/logo_refs",
            ),
            refused(
                "app",
                app(
                    logo_refs={
                        "hq_logo_android_home": {"path": "jr://file/commcare/logo/data/hq_logo_android_home.png"}
                    }
                ),
                "schema:Application.logo_refs",
                "/logo_refs",
            ),
            accepted(
                "app",
                app(
                    logo_refs={
                        "hq_logo_android_home": {
                            "path": "jr://file/commcare/logo/data/hq_logo_android_home.png",
                            "m_id": "6c4f0e1b2d3a",
                        }
                    }
                ),
                "schema:Application.logo_refs",
                "/logo_refs",
            ),
        ),
        "application-and-settings/menu-layout-outside-editor-choices": (
            refused("app", app(use_grid_menus="tiles"), "schema:Application.use_grid_menus", "/use_grid_menus"),
            accepted("app", app(use_grid_menus=True), "schema:Application.use_grid_menus", "/use_grid_menus"),
            refused("app", app(grid_form_menus="columns"), "schema:Application.grid_form_menus", "/grid_form_menus"),
            accepted("app", app(grid_form_menus="some"), "schema:Application.grid_form_menus", "/grid_form_menus"),
        ),
        "menus-and-case-lists/module-layout-outside-editor-choices": (
            refused("app", _app([_module(display_style="columns")]), "schema:Module.display_style", "/modules/0/display_style"),
            accepted("app", _app([_module(display_style="grid")]), "schema:Module.display_style", "/modules/0/display_style"),
        ),
        "application-and-settings/repeated-android-app-dependency": (
            refused("app", app(profile={"features": {"dependencies": ["org.rdtoolkit", "org.rdtoolkit"]}}),
                    "setting:features.dependencies", "/profile/features/dependencies"),
            accepted("app", app(profile={"features": {"dependencies": ["org.rdtoolkit", "com.simprints.id"]}}),
                     "setting:features.dependencies", "/profile/features/dependencies"),
        ),
        "application-and-settings/profile-properties-or-features-dependencies-value-outside-its": (
            refused(
                "app",
                app(profile={"properties": {"cc-autoup-freq": "freq-hourly"}}),
                "setting:properties.cc-autoup-freq",
                "/profile/properties/cc-autoup-freq",
            ),
            accepted(
                "app",
                app(profile={"properties": {"cc-autoup-freq": "freq-never"}}),
                "setting:properties.cc-autoup-freq",
                "/profile/properties/cc-autoup-freq",
            ),
            # The number HQ's own save stores for the GPS accuracy is the row before's, not one outside the choices.
            accepted(
                "app",
                app(profile={"properties": {"cc-gps-auto-capture-accuracy": 10}}),
                "setting:properties.cc-gps-auto-capture-accuracy",
                "/profile/properties/cc-gps-auto-capture-accuracy",
            ),
        ),
        "application-and-settings/profile-custom-properties-any-other-entry-incl-formplayer-keys": (
            refused(
                "app",
                app(profile={"custom_properties": {"cc-auto-purge": "yes"}}),
                "schema:Application.profile",
                "/profile",
            ),
            accepted(
                "app",
                app(profile={"custom_properties": {"cc-index-case-search-results": "yes"}}),
                "schema:Application.profile",
                "/profile",
            ),
        ),
        "application-and-settings/profile-features-sense-true-or-profile-properties-cc-entry-mode": (
            refused("app", app(profile={"features": {"sense": "true"}}), "schema:Application.profile", "/profile"),
            refused(
                "app",
                app(profile={"properties": {"cc-entry-mode": "cc-entry-review"}}),
                "schema:Application.profile",
                "/profile",
            ),
            accepted(
                "app", app(profile={"properties": {"cc-show-saved": "no"}}), "schema:Application.profile", "/profile"
            ),
        ),
        # Forms and case writes
        "forms-and-case-writes/form-name-read-as-an-instance": (
            refused("app", named({"en": "instance('abc') practice"}), "schema:Form.name", form_name),
            refused(
                "app",
                named({"fr": 'instance( "item-list:v" )', "en": "Visit"}, ("fr", "en")),
                "schema:Form.name",
                form_name,
            ),
            refused("app", advanced_named({"en": "instance('casedb')"}), "schema:AdvancedForm.name", form_name),
            # The spelling Nova offers: a space before the bracket, which HQ's pattern does not read.
            accepted("app", named({"en": "instance ('abc') practice"}), "schema:Form.name", form_name),
            # A name in another language reaches only the app's strings.
            accepted(
                "app", named({"en": "Visit", "fr": "instance('abc')"}, ("en", "fr")), "schema:Form.name", form_name
            ),
            accepted("app", advanced_named({"en": "Visit"}), "schema:AdvancedForm.name", form_name),
            # No default-language name: what the source's title holds is not in the app JSON.
            unsettled("app", named({"fr": "instance('abc')"}, ("en", "fr")), "schema:Form.name", form_name),
        ),
        "forms-and-case-writes/form-type-other-than-the-form-s-own-kind": (
            refused(
                "app",
                _app([_module([{**_form_json(), "form_type": "advanced_form"}])]),
                "schema:Form.form_type",
                "/modules/0/forms/0/form_type",
            ),
        ),
        "forms-and-case-writes/form-requires-referral": (
            refused(
                "app", _app([_module([_form_json("referral")])]), "schema:Form.requires", "/modules/0/forms/0/requires"
            ),
            accepted(
                "app", _app([_module([_form_json("case")])]), "schema:Form.requires", "/modules/0/forms/0/requires"
            ),
        ),
        "forms-and-case-writes/form-requires-none-with-child-cases-but-no-open": (
            refused("app", _app([_module([survey_child, closing])]), "schema:Form.actions", actions),
            accepted(
                "app", _app([_module([survey_child, closing])]), "schema:Form.actions", "/modules/0/forms/1/actions"
            ),
        ),
        "forms-and-case-writes/subcases-condition-never": (
            refused(
                "app",
                _app([_module([_form_json(subcases=[_subcase(condition=NEVER)])])]),
                "schema:FormActions.subcases",
                subcases,
            ),
            accepted(
                "app", _app([_module([_form_json(subcases=[_subcase()])])]), "schema:FormActions.subcases", subcases, standing=manifest_usage.HELD
            ),
        ),
        "forms-and-case-writes/subcases-reference-id-any-other-value": (
            refused(
                "app",
                _app([_module([_form_json(subcases=[_subcase(reference_id="mother")])])]),
                "schema:FormActions.subcases",
                subcases,
            ),
            accepted(
                "app",
                _app([_module([_form_json(subcases=[_subcase(reference_id="")])])]),
                "schema:FormActions.subcases",
                subcases, standing=manifest_usage.HELD,
            ),
        ),
        "forms-and-case-writes/subcases-reference-id-unicode-writer": (
            refused(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="métrique")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
            accepted(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="mother")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
                standing=manifest_usage.HELD,
            ),
        ),
        "forms-and-case-writes/subcases-reference-id-invalid-xml-name": (
            refused(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="parent/region")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
            refused(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="not a name")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
            accepted(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="mother")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
        ),
        "forms-and-case-writes/subcases-ineffective-reference-id-invalid-xml-name": (
            refused(
                "app", _app([_module([_form_json("none", subcases=[_subcase(reference_id="parent/region")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
            accepted(
                "app", _app([_module([_form_json("none", subcases=[_subcase(reference_id="mother")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
        ),
        "forms-and-case-writes/subcases-reference-id-invalid-name": (
            refused(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id=123)])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
            accepted(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="mother")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
        ),
        "forms-and-case-writes/subcases-reference-id-outside-android-floor": (
            refused(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="ʰ")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
            accepted(
                "app", _app([_module([_form_json(subcases=[_subcase(reference_id="Ωhome")])])]),
                "schema:OpenSubCaseAction.reference_id", subcases + "/0/reference_id",
            ),
        ),
        "forms-and-case-writes/subcases-relationship-extension": (
            refused(
                "app",
                _app([_module([_form_json(subcases=[_subcase(relationship="extension")])])]),
                "schema:FormActions.subcases",
                subcases,
            ),
            accepted(
                "app",
                _app([_module([_form_json(subcases=[_subcase(relationship="child")])])]),
                "schema:FormActions.subcases",
                subcases,
            ),
        ),
        "forms-and-case-writes/subcases-repeat-context-other-than-the-name-question-s-innermost": (
            refused(
                "app",
                _question_app(_form_json(subcases=[_subcase(name_update=_update("/data/rep/name"))])),
                "schema:FormActions.subcases",
                subcases,
            ),
            accepted(
                "app",
                _question_app(
                    _form_json(subcases=[_subcase(name_update=_update("/data/rep/name"), repeat_context="/data/rep")])
                ),
                "schema:FormActions.subcases",
                subcases,
            ),
        ),
        "forms-and-case-writes/update-case-condition-never-on-a-follow-up-with-no-other-active": (
            refused("app", _app([_module([lone_never, closing])]), "schema:Form.actions", actions),
            accepted(
                "app", _app([_module([lone_never, closing])]), "schema:Form.actions", "/modules/0/forms/1/actions"
            ),
        ),
        "forms-and-case-writes/update-key-with-any-other-index-segment-or-user-where-the": (
            refused(
                "app",
                _app(
                    [
                        _module(
                            [
                                _form_json(
                                    update_case={"condition": ALWAYS, "update": {"mother/dob": _update("/data/q")}}
                                )
                            ]
                        )
                    ]
                ),
                "schema:FormActions.update_case",
                update,
            ),
            accepted(
                "app",
                _app(
                    [
                        _module(
                            [
                                _form_json(
                                    update_case={"condition": ALWAYS, "update": {"parent/dob": _update("/data/q")}}
                                )
                            ]
                        )
                    ]
                ),
                "schema:FormActions.update_case",
                update,
            ),
            unsettled(
                "app",
                _app(
                    [
                        _module(
                            [_form_json(update_case={"condition": ALWAYS, "update": {"user/dob": _update("/data/q")}})]
                        )
                    ]
                ),
                "schema:FormActions.update_case",
                update,
            ),
            # Under the condition never, HQ's build writes no key of the map, the inert class beside it.
            accepted(
                "app",
                _app(
                    [_module([_form_json(update_case={"condition": NEVER, "update": {"mother/dob": _update("/q")}})])]
                ),
                "schema:FormActions.update_case",
                update,
            ),
        ),
        "forms-and-case-writes/an-update-key-with-an-index-segment-on-a-form-that-opens-its": (
            refused(
                "app",
                _app(
                    [
                        _module(
                            [
                                _form_json(
                                    "none",
                                    open_case={"condition": ALWAYS},
                                    update_case={"condition": ALWAYS, "update": {"parent/dob": _update("/data/q")}},
                                )
                            ]
                        )
                    ]
                ),
                "schema:FormActions.update_case",
                update,
            ),
            accepted(
                "app",
                _app(
                    [
                        _module(
                            [
                                _form_json(
                                    update_case={"condition": ALWAYS, "update": {"parent/dob": _update("/data/q")}}
                                )
                            ]
                        )
                    ]
                ),
                "schema:FormActions.update_case",
                update,
            ),
        ),
        "forms-and-case-writes/any-other-usercase-preload": (
            refused(
                "app",
                _app([_module([_form_json(usercase_preload={"condition": ALWAYS, "preload": {"/data/q": "name"}})])]),
                "schema:FormActions.usercase_preload",
                f"{actions}/usercase_preload",
            ),
            accepted(
                "app",
                _app([_module([_form_json(usercase_preload={"condition": ALWAYS, "preload": {}})])]),
                "schema:FormActions.usercase_preload",
                f"{actions}/usercase_preload",
            ),
            # Beside an update that writes, a load into a question outside any repeat is the row above's, and one
            # into a repeat's question, or of a property a worker-record read cannot spell, is this class.
            accepted(
                "app",
                _question_app(_usercase_form({"/data/q": "name", "s": "district"})),
                "schema:FormActions.usercase_preload",
                f"{actions}/usercase_preload",
            ),
            refused(
                "app",
                _question_app(_usercase_form({"/data/q": "name", "/data/rep/name": "district"})),
                "schema:FormActions.usercase_preload",
                f"{actions}/usercase_preload",
            ),
            refused(
                "app",
                _question_app(_usercase_form({"/data/q": "parent/district"})),
                "schema:FormActions.usercase_preload",
                f"{actions}/usercase_preload",
            ),
            # Without the form's source the export does not say which questions the paths name.
            unsettled(
                "app",
                _app([_module([_usercase_form({"/data/q": "name"})])]),
                "schema:FormActions.usercase_preload",
                f"{actions}/usercase_preload",
            ),
        ),
        "forms-and-case-writes/a-source-only-record-load-with-no-equivalent-editable-initial-value": (
            # A worker load the row above holds, into a Hidden Value its bind calculates: no assignment holds a
            # worker value on a basic form, and the question takes no default to hold it as.
            refused(
                "app",
                _with_forms(_app([_module([_usercase_form({"/data/h": "name"})])]), f=HIDDEN_CALCULATED),
                "schema:PreloadAction.preload",
                f"{actions}/usercase_preload/preload",
            ),
            accepted(
                "app",
                _with_forms(_app([_module([_usercase_form({"/data/q": "name"})])]), f=HIDDEN_CALCULATED),
                "schema:PreloadAction.preload",
                f"{actions}/usercase_preload/preload",
            ),
            # A case child spelled only with its trailing newline: held as the question's default, but into a
            # calculated Hidden Value, or through an index other than parent, it has no equivalent.
            refused(
                "app",
                _with_forms(
                    _app([_module([_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/h": "date_opened\n"}})])]),
                    f=HIDDEN_CALCULATED,
                ),
                "schema:PreloadAction.preload",
                f"{actions}/case_preload/preload",
            ),
            refused(
                "app",
                _with_forms(
                    _app(
                        [
                            _module(
                                [_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/q": "host/date_opened\n"}})]
                            )
                        ]
                    ),
                    f=HIDDEN_CALCULATED,
                ),
                "schema:PreloadAction.preload",
                f"{actions}/case_preload/preload",
            ),
            accepted(
                "app",
                _with_forms(
                    _app([_module([_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/q": "date_opened\n"}})])]),
                    f=HIDDEN_CALCULATED,
                ),
                "schema:PreloadAction.preload",
                f"{actions}/case_preload/preload",
            ),
            # An ordinary property into the same Hidden Value is an ordered opening assignment.
            accepted(
                "app",
                _with_forms(
                    _app([_module([_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/h": "dob"}})])]),
                    f=HIDDEN_CALCULATED,
                ),
                "schema:PreloadAction.preload",
                f"{actions}/case_preload/preload",
            ),
        ),
        "forms-and-case-writes/case-preload-into-a-question-outside-any-repeat-in-a-multi-select-module": (
            refused(
                "app",
                one_form(_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/q": "dob"}}), **multi),
                "schema:FormActions.case_preload",
                f"{actions}/case_preload",
            ),
            accepted(
                "app",
                _question_app(_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/q": "dob"}})),
                "schema:FormActions.case_preload",
                f"{actions}/case_preload",
            ),
        ),
        "forms-and-case-writes/case-references-data-save-differing-from-that-computation": (
            refused(
                "app",
                _question_app(
                    {
                        **_form_json(),
                        "case_references_data": {"load": {}, "save": {"/data/q": {"case_type": "patient"}}},
                    }
                ),
                "schema:Form.case_references_data",
                "/modules/0/forms/0/case_references_data",
            ),
            accepted(
                "app",
                _question_app({**_form_json(), "case_references_data": {"load": {"/data/q": ["dob"]}, "save": {}}}),
                "schema:Form.case_references_data",
                "/modules/0/forms/0/case_references_data",
            ),
            # A form holding a SaveToCase block: the map Vellum computes from it, and the same map without the
            # case name the block's create binds.
            accepted(
                "app",
                _with_forms(
                    _app([_module([{**_form_json(), "case_references_data": {"load": {}, "save": SAVED}}])]),
                    f=SAVE_TO_CASE_FORM,
                ),
                "schema:Form.case_references_data",
                "/modules/0/forms/0/case_references_data",
            ),
            refused(
                "app",
                _with_forms(
                    _app(
                        [
                            _module(
                                [
                                    {
                                        **_form_json(),
                                        "case_references_data": {
                                            "load": {},
                                            "save": {
                                                "/data/save": {
                                                    **SAVED["/data/save"],
                                                    "properties": ["risk", "case_type"],
                                                }
                                            },
                                        },
                                    }
                                ]
                            )
                        ]
                    ),
                    f=SAVE_TO_CASE_FORM,
                ),
                "schema:Form.case_references_data",
                "/modules/0/forms/0/case_references_data",
            ),
        ),
        "forms-and-case-writes/a-basic-form-s-own-case-s-close-or-open-condition-on-another": (
            refused(
                "app",
                _question_app(_form_json("none", open_case={"condition": _if("/data/q")})),
                "schema:FormActions.open_case",
                f"{actions}/open_case",
            ),
            refused(
                "app",
                _question_app(_form_json("none", open_case={"condition": _if("/data/s", "'a'")})),
                "schema:FormActions.open_case",
                f"{actions}/open_case",
            ),
            accepted(
                "app",
                _question_app(_form_json("none", open_case={"condition": _if("/data/s")})),
                "schema:FormActions.open_case",
                f"{actions}/open_case",
            ),
            # Each action is read on its own condition: the open case's always beside a quoted close condition.
            accepted(
                "app",
                _question_app(
                    _form_json("none", open_case={"condition": ALWAYS}, close_case={"condition": _if("/data/s", "'a'")})
                ),
                "schema:FormActions.open_case",
                f"{actions}/open_case",
            ),
            refused(
                "app",
                _question_app(
                    _form_json("none", open_case={"condition": ALWAYS}, close_case={"condition": _if("/data/s", "'a'")})
                ),
                "schema:FormActions.close_case",
                f"{actions}/close_case",
            ),
        ),
        "forms-and-case-writes/a-subcase-or-advanced-action-condition-on-a-question-the-picker": (
            refused(
                "app",
                _question_app(_form_json(subcases=[_subcase(condition=_if("/data/q"))])),
                "schema:OpenSubCaseAction.condition",
                f"{subcases}/0/condition",
            ),
            accepted(
                "app",
                _question_app(_form_json(subcases=[_subcase(condition=_if("/data/s"))])),
                "schema:OpenSubCaseAction.condition",
                f"{subcases}/0/condition",
            ),
            # A condition's own slot is read on that condition, not on the close condition beside it.
            accepted(
                "app",
                _question_app(
                    _form_json(subcases=[_subcase(condition=_if("/data/s"), close_condition=_if("/data/q"))])
                ),
                "schema:OpenSubCaseAction.condition",
                f"{subcases}/0/condition",
            ),
        ),
        "forms-and-case-writes/an-open-close-child-case-or-advanced-action-condition-with": (
            refused(
                "app",
                _question_app(_form_json("none", open_case={"condition": _if("/data/s", "it's")})),
                "schema:OpenCaseAction.condition",
                f"{actions}/open_case/condition",
            ),
            accepted(
                "app",
                _question_app(_form_json("none", open_case={"condition": _if("/data/s", "its")})),
                "schema:OpenCaseAction.condition",
                f"{actions}/open_case/condition",
            ),
            # A condition's own slot is read on that condition, not on the close condition beside it.
            accepted(
                "app",
                _question_app(
                    _form_json(
                        "none", open_case={"condition": ALWAYS}, close_case={"condition": _if("/data/s", "it's")}
                    )
                ),
                "schema:OpenCaseAction.condition",
                f"{actions}/open_case/condition",
            ),
        ),
        "forms-and-case-writes/a-case-write-name-or-preload-on-a-question-the-picker-does-not": (
            refused(
                "app",
                _question_app(_form_json(update_case={"condition": ALWAYS, "update": {"note": _update("/data/t")}})),
                "schema:ConditionalCaseUpdate.question_path",
                f"{update}/update/note/question_path",
            ),
            refused(
                "app",
                _question_app(
                    _form_json(update_case={"condition": ALWAYS, "update": {"name": _update("/data/rep/name")}})
                ),
                "schema:ConditionalCaseUpdate.question_path",
                f"{update}/update/name/question_path",
            ),
            accepted(
                "app",
                _question_app(_form_json(update_case={"condition": ALWAYS, "update": {"note": _update("/data/q")}})),
                "schema:ConditionalCaseUpdate.question_path",
                f"{update}/update/note/question_path",
            ),
            # A basic preload on a label is in the class; one into a repeat question is the inert class beside it.
            refused(
                "app",
                _question_app(_form_json(case_preload={"doc_type": "PreloadAction", "preload": {"/data/t": "note"}})),
                "schema:PreloadAction.preload",
                "/modules/0/forms/0/actions/case_preload/preload",
            ),
            accepted(
                "app",
                _question_app(
                    _form_json(case_preload={"doc_type": "PreloadAction", "preload": {"/data/rep/name": "note"}})
                ),
                "schema:PreloadAction.preload",
                "/modules/0/forms/0/actions/case_preload/preload",
            ),
            # An advanced load takes no repeat question; an open action none outside its own repeat.
            refused(
                "app",
                _advanced_app([_load("load_patient_0", case_properties={"note": _update("/data/rep/name")})]),
                "schema:ConditionalCaseUpdate.question_path",
                "/modules/0/forms/0/actions/load_update_cases/0/case_properties/note/question_path",
            ),
            refused(
                "app",
                _advanced_app(
                    opens=[
                        _open(
                            "open_visit_0",
                            name_update=_update("/data/q"),
                            case_properties={"note": _update("/data/rep/name")},
                        )
                    ]
                ),
                "schema:ConditionalCaseUpdate.question_path",
                "/modules/0/forms/0/actions/open_cases/0/case_properties/note/question_path",
            ),
            # The advanced pickers offer labels, and an open action in a repeat that repeat's questions.
            accepted(
                "app",
                _advanced_app([_load("load_patient_0", case_properties={"note": _update("/data/t")})]),
                "schema:ConditionalCaseUpdate.question_path",
                "/modules/0/forms/0/actions/load_update_cases/0/case_properties/note/question_path",
            ),
            accepted(
                "app",
                _advanced_app(
                    opens=[
                        _open(
                            "open_visit_0",
                            repeat_context="/data/rep",
                            name_update=_update("/data/rep/name"),
                            case_properties={"note": _update("/data/q")},
                        )
                    ]
                ),
                "schema:ConditionalCaseUpdate.question_path",
                "/modules/0/forms/0/actions/open_cases/0/name_update/question_path",
            ),
        ),
        "forms-and-case-writes/update-from-an-upload-question-attachment-mode": (
            refused(
                "app",
                _question_app(_form_json(update_case={"condition": ALWAYS, "update": {"photo": _update("/data/u")}})),
                "schema:ConditionalCaseUpdate.question_path",
                f"{update}/update/photo/question_path",
            ),
            accepted(
                "app",
                _question_app(_form_json(update_case={"condition": ALWAYS, "update": {"photo": _update("/data/q")}})),
                "schema:ConditionalCaseUpdate.question_path",
                f"{update}/update/photo/question_path",
            ),
        ),
        "forms-and-case-writes/subcase-of-the-module-s-own-case-type-in-a-project-space-with": (
            refused(
                "app",
                _app([_module([_form_json(subcases=[_subcase(case_type="patient")])])]),
                "schema:OpenSubCaseAction.case_type",
                f"{subcases}/0/case_type",
                configurations=(SAME_TYPE_UNINDEXED, PLAIN),
            ),
            accepted(
                "app",
                _app([_module([_form_json(subcases=[_subcase(case_type="patient")])])]),
                "schema:OpenSubCaseAction.case_type",
                f"{subcases}/0/case_type",
                configurations=(PLAIN,),
            ),
            accepted(
                "app",
                _app([_module([_form_json(subcases=[_subcase(case_type="child")])])]),
                "schema:OpenSubCaseAction.case_type",
                f"{subcases}/0/case_type",
                configurations=(SAME_TYPE_UNINDEXED,),
            ),
            unsettled(
                "app",
                _app([_module([_form_json(subcases=[_subcase(case_type="patient")])])]),
                "schema:OpenSubCaseAction.case_type",
                f"{subcases}/0/case_type",
            ),
        ),
        "forms-and-case-writes/subcases-on-such-a-form-in-an-app-that-shares-cases-where-a": (
            refused(
                "app",
                _app([_module([_form_json(subcases=[_subcase()])], **multi)], case_sharing=True),
                "schema:FormActions.subcases",
                subcases,
            ),
            accepted(
                "app",
                _app(
                    [
                        _module(
                            [_form_json(subcases=[_subcase(case_properties={"owner_id": _update("/data/q")})])], **multi
                        )
                    ],
                    case_sharing=True,
                ),
                "schema:FormActions.subcases",
                subcases,
            ),
        ),
        "forms-and-case-writes/form-links-datums-that-leave-the-target-s-case-id-empty": (
            refused(
                "app",
                _linked(links(datums=[{"name": "case_id", "xpath": ""}])),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # An advanced target needs each load that asks for a selection: the person, never the worker's record.
            refused(
                "app",
                _advanced_linked(links(datums=[{"name": "case_id_person", "xpath": ""}])),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _advanced_linked(links(datums=[{"name": "case_id_person", "xpath": case_id}])),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _linked(links(datums=[{"name": "case_id", "xpath": case_id}])),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # A target menu that selects the parent first needs that selection too (``parent_id``).
            refused(
                "app",
                _linked(links(datums=[{"name": "case_id", "xpath": case_id}]), **PARENT_SELECT),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _linked(
                    links(datums=[{"name": "parent_id", "xpath": case_id}, {"name": "case_id", "xpath": case_id}]),
                    **PARENT_SELECT,
                ),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # A target menu that offers search selects its case under the same datum.
            refused(
                "app",
                _linked(links(datums=[{"name": "case_id", "xpath": ""}]), search_config=SEARCHING),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _linked(links(datums=[{"name": "case_id", "xpath": case_id}]), search_config=SEARCHING),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # An automatic link: HQ writes a datum it fills from nothing as the session's value of its own id,
            # which a registration's session does not hold, with or without a Save to Case create of its type.
            refused("app", automatic(), "schema:Form.form_links", "/modules/0/forms/0/form_links"),
            refused(
                "app",
                automatic(source=SAVE_TO_CASE_FORM),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # A follow-up of another type that creates no patient: its session's case_id, the household, fills the
            # datum's place, so Web Apps lists patients and Android opens the destination on the household
            # (``automatic-form-link-reading-the-form-s-own-case-of-another-type``), not this entry's empty case.
            accepted("app", automatic("case", "household"), "schema:Form.form_links", "/modules/0/forms/0/form_links"),
            # The same follow-up making a patient in a repeat, which HQ gives no session value, is no such link.
            refused(
                "app",
                automatic("case", "household", subcases=[_subcase(case_type="patient", repeat_context="/data/rep")]),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # Matched by type to the follow-up's own case, and the place of a Save to Case create's own entry.
            accepted("app", automatic("case"), "schema:Form.form_links", "/modules/0/forms/0/form_links"),
            accepted(
                "app",
                automatic("case", "household", source=SAVE_TO_CASE_FORM),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
        ),
        "forms-and-case-writes/form-links-datums-with-other-names-or-on-a-module-target": (
            refused(
                "app",
                _linked(links(datums=[{"name": "other_id", "xpath": case_id}])),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # An advanced target offers each load that asks for a selection, and no load that selects itself.
            accepted(
                "app",
                _advanced_linked(links(datums=[{"name": "case_id_person", "xpath": case_id}])),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            refused(
                "app",
                _advanced_linked(
                    links(datums=[{"name": "case_id_person", "xpath": case_id}, {"name": "case_id_worker", "xpath": case_id}])
                ),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _linked(links(datums=[{"name": "case_id", "xpath": case_id}])),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _linked(
                    links(datums=[{"name": "parent_id", "xpath": case_id}, {"name": "case_id", "xpath": case_id}]),
                    **PARENT_SELECT,
                ),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            # A child menu's case datum whose id its root's first form holds is renamed for its case type, and
            # takes the root's id back only where both select one case type (``add_parent_datums``).
            refused(
                "app",
                _root_linked(links(datums=[{"name": "case_id", "xpath": case_id}]), root_case_type="patient"),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _root_linked(links(datums=[{"name": "case_id_visit", "xpath": case_id}]), root_case_type="patient"),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
            accepted(
                "app",
                _root_linked(links(datums=[{"name": "case_id", "xpath": case_id}]), root_case_type="visit"),
                "schema:Form.form_links",
                "/modules/0/forms/0/form_links",
            ),
        ),
        "forms-and-case-writes/form-links-target-any-other-module": (
            refused(
                "app",
                _linked({"doc_type": "FormLink", "module_unique_id": "m2"}, put_in_root=True),
                "schema:FormLink.module_unique_id",
                "/form_links/0/module_unique_id",
            ),
            accepted(
                "app",
                _linked({"doc_type": "FormLink", "module_unique_id": "m2"}),
                "schema:FormLink.module_unique_id",
                "/form_links/0/module_unique_id",
            ),
            # A child menu: matched where the linking form's menu has a parent of the target's parent's case type.
            refused(
                "app",
                _child_linked(source_parent=None),
                "schema:FormLink.module_unique_id",
                "/form_links/0/module_unique_id",
            ),
            accepted(
                "app",
                _child_linked(source_parent="patient"),
                "schema:FormLink.module_unique_id",
                "/form_links/0/module_unique_id",
            ),
            refused(
                "app",
                _child_linked(source_parent="household"),
                "schema:FormLink.module_unique_id",
                "/form_links/0/module_unique_id",
            ),
        ),
        "forms-and-case-writes/any-other-post-form-workflow-outside-the-offered-set-previous": (
            refused(
                "app",
                _app([_module([{**_form_json(), "post_form_workflow": "previous_screen"}], **multi)]),
                "schema:Form.post_form_workflow",
                workflow,
            ),
            accepted(
                "app",
                _app([_module([{**_form_json(), "post_form_workflow": "module"}], **multi)]),
                "schema:Form.post_form_workflow",
                workflow,
            ),
        ),
        "forms-and-case-writes/post-form-workflow-fallback-module-parent-module-or-previous": (
            refused(
                "app",
                _app(
                    [
                        _module(
                            [
                                {
                                    **_form_json(),
                                    "post_form_workflow": "form",
                                    "post_form_workflow_fallback": "previous_screen",
                                    "form_links": [{"doc_type": "FormLink", "xpath": "true()", "form_id": "f"}],
                                }
                            ],
                            **multi,
                        )
                    ]
                ),
                "schema:Form.post_form_workflow_fallback",
                "/modules/0/forms/0/post_form_workflow_fallback",
            ),
            accepted(
                "app",
                _app(
                    [
                        _module(
                            [
                                {
                                    **_form_json(),
                                    "post_form_workflow": "form",
                                    "post_form_workflow_fallback": "module",
                                    "form_links": [{"doc_type": "FormLink", "xpath": "true()", "form_id": "f"}],
                                }
                            ]
                        )
                    ]
                ),
                "schema:Form.post_form_workflow_fallback",
                "/modules/0/forms/0/post_form_workflow_fallback",
            ),
        ),
        "forms-and-case-writes/session-endpoint-id-not-a-slug-fixed-point-or-duplicated": (
            refused(
                "app",
                _app([_module([{**_form_json(), "session_endpoint_id": "My Form"}])]),
                "schema:Form.session_endpoint_id",
                "/modules/0/forms/0/session_endpoint_id",
            ),
            refused(
                "app",
                _app([_module([{**_form_json(), "session_endpoint_id": "visit"}], session_endpoint_id="visit")]),
                "schema:Form.session_endpoint_id",
                "/modules/0/forms/0/session_endpoint_id",
            ),
            accepted(
                "app",
                _app([_module([{**_form_json(), "session_endpoint_id": "my-form"}])]),
                "schema:Form.session_endpoint_id",
                "/modules/0/forms/0/session_endpoint_id",
            ),
        ),
        "forms-and-case-writes/form-filter-using-fixture-value": (
            refused(
                "app",
                _app([_module([{**_form_json(), "form_filter": "$fixture_value = 1"}])]),
                "schema:Form.form_filter",
                "/modules/0/forms/0/form_filter",
            ),
            accepted(
                "app",
                _app([_module([{**_form_json(), "form_filter": "true()"}])]),
                "schema:Form.form_filter",
                "/modules/0/forms/0/form_filter",
            ),
        ),
    }


def _load(tag, **fields):
    return {"doc_type": "LoadUpdateAction", "case_type": "patient", "case_tag": tag, **fields}


def _open(tag, **fields):
    return {"doc_type": "AdvancedOpenCaseAction", "case_type": "visit", "case_tag": tag, **fields}


def _index(tag, **fields):
    return {"doc_type": "CaseIndex", "tag": tag, **fields}


def _advanced_app(loads=(), opens=(), modules_before=(), **module):
    """An app whose advanced menu (after ``modules_before``) holds one advanced form (unique_id ``f``) with these
    loads and open actions, its XForm being QUESTIONS (a repeat ``/data/rep`` holding ``name``)."""
    form = {
        "doc_type": "AdvancedForm",
        "unique_id": "f",
        "actions": {"doc_type": "AdvancedFormActions", "load_update_cases": list(loads), "open_cases": list(opens)},
    }
    advanced = {"doc_type": "AdvancedModule", "unique_id": "m", "case_type": "patient", "forms": [form], **module}
    return _with_forms(_app([*modules_before, advanced]), f=QUESTIONS)


def _scheduled_app(schedule):
    """An app whose advanced menu's one form (``_advanced_app``) holds this visit schedule."""
    app = _advanced_app()
    app["modules"][0]["forms"][0]["schedule"] = schedule
    return app


def _shadow_app(source_loads, extra_loads):
    """An app whose advanced menu holds the advanced form ``f`` with these loads and the mirror form ``s`` of it whose
    ``extra_actions`` hold ``extra_loads``."""
    app = _advanced_app(source_loads)
    shadow = {
        "doc_type": "ShadowForm",
        "unique_id": "s",
        "shadow_parent_form_id": "f",
        "extra_actions": {"doc_type": "AdvancedFormActions", "load_update_cases": list(extra_loads), "open_cases": []},
    }
    app["modules"][0]["forms"].append(shadow)
    return app


def _shadow_of_shadow():
    """``_shadow_app`` with a second mirror form ``t`` whose parent is the mirror ``s``."""
    app = _shadow_app([_load("load_patient_0")], [])
    app["modules"][0]["forms"].append(
        {
            "doc_type": "ShadowForm",
            "unique_id": "t",
            "shadow_parent_form_id": "s",
            "extra_actions": {"doc_type": "AdvancedFormActions", "load_update_cases": [], "open_cases": []},
        }
    )
    return app


def parent_id_of(index):
    return f"/modules/0/forms/{index}/shadow_parent_form_id"


def _advanced_actions():
    """The classes of an advanced form's loads and open actions, each read in the action a use sits in."""
    loads = "/modules/0/forms/0/actions/load_update_cases"
    opens = "/modules/0/forms/0/actions/open_cases"
    load_tag, open_tag = "schema:LoadUpdateAction.case_tag", "schema:AdvancedOpenCaseAction.case_tag"
    household = _load("load_household_0", case_type="household")
    linked = _load("load_patient_1", case_index=_index("load_household_0"))
    worker = _load("usercase", auto_select={"doc_type": "AutoSelectCase", "mode": "usercase", "value_key": ""})
    in_repeat = {"repeat_context": "/data/rep", "name_update": _update("/data/rep/name")}
    to_household = {"case_indices": [_index("load_household_0")]}
    # A child menu under a basic case-selecting root of the same type: HQ gives its load the root's ``case_id``.
    root = _module([_form_json("case")], unique_id="r")
    automatic_root = _advanced_app([_load("load_patient_0", auto_select={
        "doc_type": "AutoSelectCase", "mode": "raw", "value_key": "'parent-case'",
    })], unique_id="r")["modules"][0]
    automatic_root["forms"][0]["unique_id"] = "root-form"
    child_menu = {"root_module_id": "r"}
    renamed_index = "/modules/1/forms/0/actions/open_cases/0/case_indices/0/tag"
    question = {"relationship": "question", "relationship_question": "/data/q"}
    by_case = {"doc_type": "AutoSelectCase", "mode": "case", "value_key": "parent"}
    from_table = {"doc_type": "AutoSelectCase", "mode": "fixture", "value_source": "regions", "value_key": "region_id"}
    extra = "/modules/0/forms/1/extra_actions/load_update_cases"
    return {
        "forms-and-case-writes/an-auto-select-load-with-a-blank-mode-or-a-blank-case-type": (
            refused(
                "app",
                _advanced_app([{**worker, "case_type": ""}]),
                "schema:LoadUpdateAction.case_type",
                f"{loads}/0/case_type",
            ),
            refused(
                "app",
                _advanced_app([{**worker, "auto_select": {**worker["auto_select"], "mode": ""}}]),
                "schema:AutoSelectCase.mode",
                f"{loads}/0/auto_select/mode",
            ),
            accepted("app", _advanced_app([worker]), "schema:AutoSelectCase.mode", f"{loads}/0/auto_select/mode"),
            # A load that does not select its case itself takes its case type from its list.
            accepted(
                "app",
                _advanced_app([_load("load_patient_0", case_type="")]),
                "schema:LoadUpdateAction.case_type",
                f"{loads}/0/case_type",
            ),
        ),
        "forms-and-case-writes/auto-select-mode-case-naming-itself-a-later-load-or-an-open": (
            refused(
                "app",
                _advanced_app(
                    [household, _load("load_patient_1", auto_select={**by_case, "value_source": "load_patient_1"})]
                ),
                "schema:AutoSelectCase.value_source",
                f"{loads}/1/auto_select/value_source",
            ),
            accepted(
                "app",
                _advanced_app(
                    [household, _load("load_patient_1", auto_select={**by_case, "value_source": "load_household_0"})]
                ),
                "schema:AutoSelectCase.value_source",
                f"{loads}/1/auto_select/value_source",
            ),
            accepted("app", _advanced_app([worker]), "schema:AutoSelectCase.mode", f"{loads}/0/auto_select/mode"),
        ),
        "forms-and-case-writes/show-product-stock-true-or-a-non-empty-product-program": (
            refused(
                "app",
                _advanced_app([_load("load_patient_0", show_product_stock=True)]),
                "schema:LoadUpdateAction.show_product_stock",
                f"{loads}/0/show_product_stock",
            ),
            refused(
                "app",
                _advanced_app([_load("load_patient_0", product_program="p")]),
                "schema:LoadUpdateAction.product_program",
                f"{loads}/0/product_program",
            ),
            # The advanced editor's new load: ``show_product_stock`` false and a blank ``product_program``.
            accepted(
                "app",
                _advanced_app([_load("load_patient_0", product_program="", show_product_stock=False)]),
                "schema:LoadUpdateAction.product_program",
                f"{loads}/0/product_program",
            ),
        ),
        "forms-and-case-writes/advancedform-schedule-with-enabled-true-visits-transition": (
            refused(
                "app",
                _scheduled_app({"doc_type": "FormSchedule", "enabled": True}),
                "schema:AdvancedForm.schedule",
                "/modules/0/forms/0/schedule",
            ),
            # The schedule HQ writes on every new advanced form (``AdvancedModule.new_form``): off.
            accepted(
                "app",
                _scheduled_app({"doc_type": "FormSchedule", "enabled": False}),
                "schema:AdvancedForm.schedule",
                "/modules/0/forms/0/schedule",
            ),
            accepted(
                "app",
                _scheduled_app({"doc_type": "FormSchedule", "enabled": False}),
                "schema:FormSchedule.enabled",
                "/modules/0/forms/0/schedule/enabled",
            ),
        ),
        "forms-and-case-writes/extra-actions-load-update-cases-show-product-stock-true-or-a-non": (
            refused(
                "app",
                _shadow_app([_load("load_patient_0")], [_load("load_patient_0", show_product_stock=True)]),
                "schema:LoadUpdateAction.show_product_stock",
                f"{extra}/0/show_product_stock",
            ),
            accepted(
                "app",
                _shadow_app([_load("load_patient_0")], [_load("load_patient_0")]),
                "schema:AdvancedFormActions.load_update_cases",
                extra,
            ),
            # A load of an advanced form's own is ``commtrack-on``'s.
            accepted(
                "app",
                _advanced_app([_load("load_patient_0", show_product_stock=True)]),
                "schema:LoadUpdateAction.show_product_stock",
                f"{loads}/0/show_product_stock",
            ),
        ),
        "forms-and-case-writes/shadow-parent-form-id-naming-a-basic-form-or-another-shadowform": (
            # A shadow of a shadow: the editor offers advanced forms alone.
            refused("app", _shadow_of_shadow(), "schema:ShadowForm.shadow_parent_form_id", parent_id_of(2)),
            accepted("app", _shadow_app([_load("load_patient_0")], []), "schema:ShadowForm.shadow_parent_form_id", parent_id_of(1)),
        ),
        "forms-and-case-writes/a-parent-load-tag-not-repeated-in-extra-actions-where-the-parent": (
            refused(
                "app",
                _shadow_app(
                    [_load("load_patient_0", case_properties={"note": _update("/data/q")})], [_load("load_other_0")]
                ),
                "schema:AdvancedFormActions.load_update_cases",
                extra,
            ),
            # A source load the source XForm neither reads nor writes through may be left out.
            accepted(
                "app",
                _shadow_app([_load("load_patient_0")], [_load("load_other_0")]),
                "schema:AdvancedFormActions.load_update_cases",
                extra,
            ),
            accepted(
                "app",
                _shadow_app(
                    [_load("load_patient_0", case_properties={"note": _update("/data/q")})], [_load("load_patient_0")]
                ),
                "schema:AdvancedFormActions.load_update_cases",
                extra,
            ),
            accepted("app", _advanced_app([household]), "schema:AdvancedFormActions.load_update_cases", loads),
        ),
        "forms-and-case-writes/a-load-or-open-action-s-case-tag-containing-which-the-advanced": (
            refused("app", _advanced_app([_load("load/patient")]), load_tag, f"{loads}/0/case_tag"),
            refused("app", _advanced_app(opens=[_open("open/visit")]), open_tag, f"{opens}/0/case_tag"),
            accepted("app", _advanced_app([_load("load_patient_0")]), load_tag, f"{loads}/0/case_tag"),
        ),
        "forms-and-case-writes/case-actions-using-the-same-tag": (
            refused("app", _advanced_app([_load("load_patient_0"), _load("load_patient_0")]), load_tag, f"{loads}/1/case_tag"),
            refused("app", _advanced_app([household], [_open("load_household_0")]), open_tag, f"{opens}/0/case_tag"),
            accepted("app", _advanced_app([household, linked]), load_tag, f"{loads}/1/case_tag"),
        ),
        "forms-and-case-writes/worker-record-selection-with-another-case-type": (
            # ``_load`` gives the worker's load the patient type, which the editor would have replaced.
            refused("app", _advanced_app([worker]), "schema:LoadUpdateAction.case_type", f"{loads}/0/case_type"),
            accepted(
                "app",
                _advanced_app([{**worker, "case_type": "commcare-user"}]),
                "schema:LoadUpdateAction.case_type",
                f"{loads}/0/case_type",
            ),
        ),
        "forms-and-case-writes/automatic-choice-with-an-unknown-mode": (
            refused(
                "app",
                _advanced_app([{**worker, "auto_select": {**worker["auto_select"], "mode": "location"}}]),
                "schema:AutoSelectCase.mode",
                f"{loads}/0/auto_select/mode",
            ),
            accepted("app", _advanced_app([worker]), "schema:AutoSelectCase.mode", f"{loads}/0/auto_select/mode"),
        ),
        "forms-and-case-writes/automatic-table-choice-without-its-table-or-column": (
            refused(
                "app",
                _advanced_app([_load("region", auto_select={**from_table, "value_key": ""})]),
                "schema:AutoSelectCase.value_source",
                f"{loads}/0/auto_select/value_source",
            ),
            accepted(
                "app",
                _advanced_app([household, _load("region", auto_select={**by_case, "value_source": "load_household_0"})]),
                "schema:AutoSelectCase.value_source",
                f"{loads}/1/auto_select/value_source",
            ),
            unsettled(
                "app",
                _advanced_app([_load("region", auto_select=from_table)]),
                "schema:AutoSelectCase.value_source",
                f"{loads}/0/auto_select/value_source",
            ),
        ),
        "forms-and-case-writes/opening-values-sharing-a-physical-session-name": (
            # Two loads of one tag both write ``case_id_load_patient_0``.
            refused("app", _advanced_app([_load("load_patient_0"), _load("load_patient_0")]), load_tag, f"{loads}/0/case_tag"),
            accepted("app", _advanced_app([household, linked]), load_tag, f"{loads}/0/case_tag"),
            # Under another menu the ids are HQ's once aligned: the root's household selection takes no load of
            # this form's, whose own ids stay distinct.
            accepted(
                "app",
                _advanced_app([household, linked], modules_before=[root], **child_menu),
                load_tag,
                "/modules/1/forms/0/actions/load_update_cases/0/case_tag",
            ),
            # A root whose first form opens a visit joins its new case id to the entry, which this form's own
            # open action of a visit takes too (``add_parent_datums``, then ``get_new_case_id_datums_meta``).
            refused(
                "app",
                _advanced_app(
                    [household],
                    [_open("open_visit_0")],
                    modules_before=[
                        _module(
                            [_form_json("none", open_case={"condition": {"type": "always"}})],
                            unique_id="r",
                            case_type="visit",
                        )
                    ],
                    **child_menu,
                ),
                load_tag,
                "/modules/1/forms/0/actions/load_update_cases/0/case_tag",
            ),
        ),
        "forms-and-case-writes/automatic-connection-to-a-load-renamed-by-its-parent": (
            accepted(
                "app",
                _advanced_app([household, _load("load_patient_1", auto_select={**by_case, "value_source": "load_household_0"})]),
                "schema:LoadUpdateAction.auto_select",
                f"{loads}/1/auto_select",
            ),
            unsettled(
                "app",
                _advanced_app(
                    [household, _load("load_patient_1", auto_select={**by_case, "value_source": "load_household_0"})],
                    modules_before=[root],
                    **child_menu,
                ),
                "schema:LoadUpdateAction.auto_select",
                "/modules/1/forms/0/actions/load_update_cases/1/auto_select",
            ),
        ),
        "forms-and-case-writes/case-tag-blank-on-a-non-auto-select-action": (
            refused("app", _advanced_app([_load("")]), load_tag, f"{loads}/0/case_tag"),
            refused("app", _advanced_app(opens=[_open("")]), open_tag, f"{opens}/0/case_tag"),
            # The editor checks no tag of a load that selects its case itself.
            accepted("app", _advanced_app([{**worker, "case_tag": ""}]), load_tag, f"{loads}/0/case_tag"),
            accepted("app", _advanced_app([_load("load_patient_0")]), load_tag, f"{loads}/0/case_tag"),
        ),
        "forms-and-case-writes/case-tag-of-a-non-auto-select-action-failing-actions-js": (
            refused("app", _advanced_app([_load("0patient")]), load_tag, f"{loads}/0/case_tag"),
            # JavaScript's ``$`` matches no trailing newline, so the editor refuses this tag.
            refused("app", _advanced_app([_load("patient\n")]), load_tag, f"{loads}/0/case_tag"),
            # One tag on a load and an open action: the open action's is the second the page counts.
            refused("app", _advanced_app([household], [_open("load_household_0")]), open_tag, f"{opens}/0/case_tag"),
            accepted("app", _advanced_app([{**worker, "case_tag": "0user"}]), load_tag, f"{loads}/0/case_tag"),
            accepted("app", _advanced_app([household], [_open("open_visit_0")]), open_tag, f"{opens}/0/case_tag"),
        ),
        "forms-and-case-writes/loadupdateaction-preload-or-case-properties-property-with-on-a": (
            refused(
                "app",
                _advanced_app([household, {**linked, "case_properties": {"parent/name": _update("/data/q")}}]),
                "schema:LoadUpdateAction.case_properties",
                f"{loads}/1/case_properties",
            ),
            refused(
                "app",
                _advanced_app([household, {**linked, "preload": {"/data/q": "parent/name"}}]),
                "schema:LoadUpdateAction.preload",
                f"{loads}/1/preload",
            ),
            # The same parent write on a load with no index is a write HQ's builder resolves.
            accepted(
                "app",
                _advanced_app(
                    [household, _load("load_patient_1", case_properties={"parent/name": _update("/data/q")})]
                ),
                "schema:LoadUpdateAction.case_properties",
                f"{loads}/1/case_properties",
            ),
        ),
        "forms-and-case-writes/loadupdateaction-case-index-on-an-auto-selected-load-or-on-the": (
            refused(
                "app",
                _advanced_app([{**linked, "case_index": _index("open_visit_0")}], [_open("open_visit_0")]),
                "schema:LoadUpdateAction.case_index",
                f"{loads}/0/case_index",
            ),
            refused(
                "app",
                _advanced_app([household, {**worker, "case_index": _index("load_household_0")}]),
                "schema:LoadUpdateAction.case_index",
                f"{loads}/1/case_index",
            ),
            accepted(
                "app", _advanced_app([household, linked]), "schema:LoadUpdateAction.case_index", f"{loads}/1/case_index"
            ),
        ),
        "forms-and-case-writes/loadupdateaction-case-index-tag-naming-a-load-other-than-the-one": (
            refused(
                "app",
                _advanced_app([household, _load("load_patient_1"), {**linked, "case_tag": "load_patient_2"}]),
                "schema:CaseIndex.tag",
                f"{loads}/2/case_index/tag",
            ),
            accepted("app", _advanced_app([household, linked]), "schema:CaseIndex.tag", f"{loads}/1/case_index/tag"),
            # A tag naming no action is HQ's build's refusal (``missing parent tag``), another entry's.
            accepted(
                "app",
                _advanced_app([household, {**linked, "case_index": _index("load_nothing_9")}]),
                "schema:CaseIndex.tag",
                f"{loads}/1/case_index/tag",
            ),
        ),
        "forms-and-case-writes/advancedopencaseaction-case-properties-key-with-parent-p": (
            refused(
                "app",
                _advanced_app(opens=[_open("open_visit_0", case_properties={"parent/name": _update("/data/q")})]),
                "schema:AdvancedOpenCaseAction.case_properties",
                f"{opens}/0/case_properties",
            ),
            accepted(
                "app",
                _advanced_app(opens=[_open("open_visit_0", case_properties={"name": _update("/data/q")})]),
                "schema:AdvancedOpenCaseAction.case_properties",
                f"{opens}/0/case_properties",
            ),
        ),
        "forms-and-case-writes/two-or-more-open-actions-whose-repeat-context-is-one-repeat": (
            refused(
                "app",
                _advanced_app([household], [_open("open_visit_0", **in_repeat), _open("open_visit_1", **in_repeat)]),
                "schema:AdvancedOpenCaseAction.repeat_context",
                f"{opens}/1/repeat_context",
            ),
            # Two indexed open actions in the repeat: HQ nests each block under its own ``case_<tag>``.
            accepted(
                "app",
                _advanced_app(
                    [household],
                    [
                        _open("open_visit_0", **in_repeat, **to_household),
                        _open("open_visit_1", **in_repeat, **to_household),
                    ],
                ),
                "schema:AdvancedOpenCaseAction.repeat_context",
                f"{opens}/1/repeat_context",
            ),
        ),
        "forms-and-case-writes/advancedopencaseaction-repeat-context-other-than-the-name": (
            refused(
                "app",
                _advanced_app(
                    opens=[_open("open_visit_0", name_update=_update("/data/q"), repeat_context="/data/rep")]
                ),
                "schema:AdvancedOpenCaseAction.repeat_context",
                f"{opens}/0/repeat_context",
            ),
            accepted(
                "app",
                _advanced_app(opens=[_open("open_visit_0", **in_repeat)]),
                "schema:AdvancedOpenCaseAction.repeat_context",
                f"{opens}/0/repeat_context",
            ),
        ),
        "forms-and-case-writes/advancedopencaseaction-case-indices-naming-its-own-or-a-later": (
            refused(
                "app",
                _advanced_app(
                    opens=[_open("open_visit_0", case_indices=[_index("open_visit_1")]), _open("open_visit_1")]
                ),
                "schema:CaseIndex.tag",
                f"{opens}/0/case_indices/0/tag",
            ),
            accepted(
                "app",
                _advanced_app(
                    opens=[_open("open_visit_0"), _open("open_visit_1", case_indices=[_index("open_visit_0")])]
                ),
                "schema:CaseIndex.tag",
                f"{opens}/1/case_indices/0/tag",
            ),
        ),
        "forms-and-case-writes/an-advanced-open-action-s-index-to-a-load-whose-datum-hq-renames": (
            refused(
                "app",
                _advanced_app(
                    [_load("load_patient_0")],
                    [_open("open_visit_0", case_indices=[_index("load_patient_0")])],
                    modules_before=[root],
                    **child_menu,
                ),
                "schema:CaseIndex.tag",
                renamed_index,
            ),
            # Under a root of another case type HQ keeps the load's own datum id.
            accepted(
                "app",
                _advanced_app(
                    [_load("load_patient_0")],
                    [_open("open_visit_0", case_indices=[_index("load_patient_0")])],
                    modules_before=[{**root, "case_type": "household"}],
                    **child_menu,
                ),
                "schema:CaseIndex.tag",
                renamed_index,
            ),
            accepted(
                "app",
                _advanced_app(
                    [_load("load_patient_0")],
                    [_open("open_visit_0", case_indices=[_index("load_patient_0")])],
                    modules_before=[automatic_root],
                    **child_menu,
                ),
                "schema:CaseIndex.tag",
                renamed_index,
            ),
        ),
        "forms-and-case-writes/caseindex-relationship-question-inside-a-repeat": (
            refused(
                "app",
                _advanced_app(
                    [household],
                    [
                        _open(
                            "open_visit_0",
                            case_indices=[
                                _index("load_household_0", **{**question, "relationship_question": "/data/rep/name"})
                            ],
                        )
                    ],
                ),
                "schema:CaseIndex.relationship_question",
                f"{opens}/0/case_indices/0/relationship_question",
            ),
            accepted(
                "app",
                _advanced_app(
                    [household], [_open("open_visit_0", case_indices=[_index("load_household_0", **question)])]
                ),
                "schema:CaseIndex.relationship_question",
                f"{opens}/0/case_indices/0/relationship_question",
            ),
        ),
        "forms-and-case-writes/caseindex-relationship-question-relationship-question-the-index-naming-an": (
            refused(
                "app",
                _advanced_app(
                    opens=[
                        _open("open_visit_0"),
                        _open("open_visit_1", case_indices=[_index("open_visit_0", **question)]),
                    ]
                ),
                "schema:CaseIndex.relationship",
                f"{opens}/1/case_indices/0/relationship",
            ),
            accepted(
                "app",
                _advanced_app(
                    [household], [_open("open_visit_0", case_indices=[_index("load_household_0", **question)])]
                ),
                "schema:CaseIndex.relationship",
                f"{opens}/0/case_indices/0/relationship",
            ),
        ),
        "forms-and-case-writes/caseindex-relationship-question-on-an-index-to-a-load-that": (
            refused(
                "app",
                _advanced_app(
                    [household],
                    [
                        _open("open_visit_0"),
                        _open(
                            "open_visit_1",
                            case_indices=[_index("open_visit_0"), _index("load_household_0", **question)],
                        ),
                    ],
                ),
                "schema:CaseIndex.relationship",
                f"{opens}/1/case_indices/1/relationship",
            ),
            # The index to the load first: HQ writes its binds on the child's own block.
            accepted(
                "app",
                _advanced_app(
                    [household],
                    [
                        _open("open_visit_0"),
                        _open(
                            "open_visit_1",
                            case_indices=[_index("load_household_0", **question), _index("open_visit_0")],
                        ),
                    ],
                ),
                "schema:CaseIndex.relationship",
                f"{opens}/1/case_indices/0/relationship",
            ),
        ),
        "forms-and-case-writes/an-advanced-open-action-indexed-to-an-open-action-that-has-a-neither": (
            refused(
                "app",
                _advanced_app(
                    opens=[
                        _open("open_visit_0", **in_repeat),
                        _open("open_visit_1", repeat_context="/data/rep2", case_indices=[_index("open_visit_0")]),
                    ]
                ),
                "schema:CaseIndex.tag",
                f"{opens}/1/case_indices/0/tag",
            ),
            accepted(
                "app",
                _advanced_app(
                    opens=[
                        _open("open_visit_0", **in_repeat),
                        _open("open_visit_1", **in_repeat, case_indices=[_index("open_visit_0")]),
                    ]
                ),
                "schema:CaseIndex.tag",
                f"{opens}/1/case_indices/0/tag",
            ),
        ),
    }


def _search_and_menus():
    config = "/modules/0/search_config"
    prompts = f"{config}/properties/0"
    short = "/modules/0/case_details/short"
    long_ = "/modules/0/case_details/long"
    tile = {"case_tile_template": "custom"}

    def cell(x, y, width, height=1):
        return {"grid_x": x, "grid_y": y, "width": width, "height": height}

    def stacked(count):
        """``count`` columns, one full line each from the top."""
        return [_column(**cell(0, row, 12)) for row in range(count)]

    village = {"patient": {"village": "text", "visits": "int"}, "visit": {"outcome": "single_select"}}

    def tab(start, **fields):
        return {"doc_type": "DetailTab", "header": {"en": "Tab"}, "starting_index": start, **fields}

    def tabbed(*tabs):
        """A menu whose case detail's three fields stand under ``tabs``."""
        return details(
            _detail_module(long_columns=[_column(), _column("village"), _column("visits")], long={"tabs": list(tabs)})
        )

    def lined(text):
        return {"persist_case_context": True, "persistent_case_context_xml": text}

    def search(*modules, **fields):
        return _app(list(modules), **fields)

    def answer_check(verdict, test, *, required=False, **settings):
        check = {"doc_type": "Assertion", "test": test, "text": {"en": "Choose a village."}}
        prompt = _prompt("village", **({"required": check} if required else {"validations": [check]}))
        key = "required" if required else "validations/0"
        return verdict("app", search(_search_module(properties=[prompt], **settings)),
                       "schema:Assertion.test", f"{prompts}/{key}/test")

    def answer_filter(verdict, test, **settings):
        row = _default("_xpath_query", f"""if({test}, "village = 'north'", "village = 'south'")""")
        return verdict("app", search(_search_module(default_properties=[row], **settings)),
                       "csql-key:_xpath_query", f"{config}/default_properties/0/property")

    def has_answer(source):
        return f"count(instance('{source}')/input/field[@name = 'village']) > 0"

    def guarded_name_check(checked, pattern, *, text=None, property_name="case_name"):
        fields = "instance('search-input:results')/input/field"
        answer = f"{fields}[@name = 'client_name']"
        query = f"""if(count({answer}), concat("{property_name} = '", {answer}, "'"), 'match-all()')"""
        rule = f"regex(if(count({fields}) > 0, {fields}[@name = '{checked}'], ''), '{pattern}')"
        return search(_search_module(
            properties=[
                _prompt("client_name", exclude=True, validations=[
                    {"doc_type": "Assertion", "test": rule, "text": text or {}},
                ]),
                _prompt("village"),
            ],
            default_properties=[_default("_xpath_query", query)],
        ))

    def details(*modules):
        return _app(list(modules))

    def columns_app(*columns, doc_type="Module", where="short", **fields):
        placed = {"columns": columns} if where == "short" else {"long_columns": columns}
        return details(_detail_module(**placed, doc_type=doc_type, **fields))

    def distance_shape(verdict, expression, *, sort_type="distance", field="_cc_calculated_0", later=None):
        order = {"doc_type": "SortElement", "field": field, "type": sort_type}
        sorts = [order]
        if later:
            sorts.append({**order, **later})
        source = columns_app(
            _column(expression, useXpathExpression=True), _column("gps"),
            short={"doc_type": "Detail", "sort_elements": sorts},
        )
        return verdict("app", source, "schema:DetailColumn.field", f"{short}/columns/0/field")

    def order_shape(verdict, key, *columns, readings=False, case_types=None, **sort):
        wire = {"doc_type": "SortElement", "field": "", "sort_calculation": "notes", "type": "plain", **sort}
        wire = {name: value for name, value in wire.items() if value is not None}
        return verdict(
            "app", columns_app(*columns, case_type="patient", short={"sort_elements": [wire]}),
            f"schema:SortElement.{key}", f"{short}/sort_elements/0/{key}", readings=readings, case_types=case_types,
        )

    def plain(**module):
        return _module(unique_id=module.pop("unique_id", "p"), **module)

    def icon_action(
        endpoint="visit", *, automatic=True, requires="case", grouping=None,
        template="custom", complete=True, body_action=None,
    ):
        target = {**_form_json(requires), "session_endpoint_id": "visit"}
        label = "Pragma-Submit-Automatically" if automatic else "survey-label"
        icon = _column(fmt="clickable-icon", endpoint_action_id=endpoint)
        if grouping is None:
            app = columns_app(icon, forms=[target])
        else:
            if template == "icon_text_grid":
                icon["case_tile_field"] = "top_left_image"
                fields = [
                    _column(slot, case_tile_field=slot)
                    for slot in sorted(classes.NAMED_TILE_FIELDS - {"top_left_image"})
                ] if complete else []
            else:
                icon.update(grid_x=0, grid_y=0, width=12, height=1)
                fields = [_column("notes", grid_x=0, grid_y=1, width=12, height=1)]
                if body_action:
                    fields = [{**icon, "grid_y": 1}]
                    if body_action == "no-heading-action":
                        icon = _column("heading", grid_x=0, grid_y=0, width=12, height=1)
            app = columns_app(
                icon,
                *fields,
                forms=[target],
                short={
                    "case_tile_template": template,
                    "case_tile_group": {"index_identifier": grouping, "header_rows": 1},
                },
            )
        return _with_forms(
            app,
            f=_form(
                data="<done />",
                body=f'<trigger ref="/data/done"><label ref="jr:itext(&apos;{label}&apos;)" /></trigger>',
            ),
        )

    # A form that returns to its own menu after it is sent.
    returns_to_its_menu = {**_form_json(), "post_form_workflow": "module"}
    # A form whose one after-submit link opens the menu ``p``.
    linked_to_p = {
        **_form_json(),
        "post_form_workflow": "form",
        "form_links": [{"doc_type": "FormLink", "xpath": "", "module_unique_id": "p", "datums": []}],
    }

    def product_app(short=None, long_columns=(), header=None, **column):
        """An advanced menu whose product details are the ones ``AdvancedModule.new_module`` writes, but for
        ``short``'s detail settings, the long detail's columns and the product column's ``header`` and fields."""
        product = {
            **_column(model="product"),
            "header": header or {"en": "Product"},
            "useXpathExpression": False,
            **column,
        }
        pair = {
            "doc_type": "DetailPair",
            "short": {"doc_type": "Detail", "display": "short", "columns": [product], **(short or {})},
            "long": {"doc_type": "Detail", "display": "long", "columns": list(long_columns)},
        }
        return details(_module(doc_type="AdvancedModule", product_details=pair))

    multi = {"short": {"multi_select": True}}
    icons = [{"doc_type": "MappingItem", "key": "yes", "value": {"en": "jr://file/commcare/image/yes.png"}}]

    # An instance a form declares and a calculate of it reads; the read's place, at the calculate.
    def read_in_form(instance_id, src):
        return _form(
            data="<q/>",
            model=(
                f'<instance id="{instance_id}" src="{src}"/>'
                f'<bind nodeset="/data/q" calculate="count(instance(\'{instance_id}\')/*)"/>'
            ),
        )

    # A menu whose display condition reads an instance.
    def read_in_slot(condition):
        return _app([_module(module_filter=condition)])

    read_at = ("instance-scheme:results", "model[1]/bind[1]/@calculate")
    input_at = ("instance-scheme:search-input", "model[1]/bind[1]/@calculate")
    places_at = ("instance-scheme:locations", "model[1]/bind[1]/@calculate")
    module_read = ("instance-scheme:results", "/modules/0/module_filter")
    module_input = ("instance-scheme:search-input", "/modules/0/module_filter")
    search_input = "instance('search-input:results')/input/field"
    legacy_input = "instance('search-input')/input/field"
    # A search with a field, on its own screen: one HQ offers (``util.py::module_offers_search``).
    searched = {"doc_type": "CaseSearch", "properties": [_prompt("village")]}
    return {
        # Case search
        "case-search/a-server-order-naming-a-property-nova-reserves": (
            refused(
                "app",
                search(_search_module(default_properties=[_default("commcare_sort", "'-status:exact'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("commcare_sort", "'-@status:exact,+priority,+hq_user_id:exact'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
                standing=manifest_usage.HELD,
            ),
            refused(
                "app",
                search(
                    _search_module(
                        default_properties=[_default("dob", "'x'")],
                        custom_sort_properties=[
                            {"doc_type": "CaseSearchCustomSortProperty", "property_name": "owner_id", "sort_type": "exact"}
                        ],
                    )
                ),
                "schema:CaseSearchCustomSortProperty.property_name",
                f"{config}/custom_sort_properties/0/property_name",
            ),
            accepted(
                "app",
                search(
                    _search_module(
                        default_properties=[_default("dob", "'x'")],
                        custom_sort_properties=[
                            {"doc_type": "CaseSearchCustomSortProperty", "property_name": "@owner_id", "sort_type": "exact"},
                            {"doc_type": "CaseSearchCustomSortProperty", "property_name": "location_id", "sort_type": "exact"},
                        ],
                    )
                ),
                "schema:CaseSearchCustomSortProperty.property_name",
                f"{config}/custom_sort_properties/1/property_name",
                standing=manifest_usage.HELD,
            ),
        ),
        "case-search/a-related-record-property-only-devices-hold": (
            refused(
                "app",
                search(_search_module(custom_related_case_property="location_id")),
                "schema:CaseSearch.custom_related_case_property",
                f"{config}/custom_related_case_property",
            ),
            accepted(
                "app",
                search(_search_module(custom_related_case_property="hq_user_id")),
                "schema:CaseSearch.custom_related_case_property",
                f"{config}/custom_related_case_property",
            ),
            refused(
                "app",
                search(_search_module(default_properties=[
                    _default("x_commcare_custom_related_case_property", "'location_id'")
                ])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[
                    _default("x_commcare_custom_related_case_property", "'hq_user_id'")
                ])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
        ),
        "case-search/a-server-order-naming-a-property-only-devices-hold": (
            refused(
                "app",
                search(_search_module(default_properties=[_default("commcare_sort", "'+location_id:exact'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("commcare_sort", "'+hq_user_id:exact'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
                standing=manifest_usage.HELD,
            ),
            refused(
                "app",
                search(_search_module(
                    default_properties=[_default("dob", "'x'")],
                    custom_sort_properties=[
                        {"doc_type": "CaseSearchCustomSortProperty", "property_name": "location_id", "sort_type": "exact"}
                    ],
                )),
                "schema:CaseSearchCustomSortProperty.property_name",
                f"{config}/custom_sort_properties/0/property_name",
            ),
            accepted(
                "app",
                search(_search_module(
                    default_properties=[_default("dob", "'x'")],
                    custom_sort_properties=[
                        {"doc_type": "CaseSearchCustomSortProperty", "property_name": "hq_user_id", "sort_type": "exact"}
                    ],
                )),
                "schema:CaseSearchCustomSortProperty.property_name",
                f"{config}/custom_sort_properties/0/property_name",
                standing=manifest_usage.HELD,
            ),
        ),
        "case-search/instance-name-containing-casedb-ledgerdb-fixture-or-session": (
            refused("app", search(_search_module(instance_name="Mycasedb2")), "schema:CaseSearch.instance_name", f"{config}/instance_name"),
            accepted("app", search(_search_module(instance_name="MyCaseDB2")), "schema:CaseSearch.instance_name", f"{config}/instance_name"),
        ),
        "case-search/results-name-outside-the-search-editor": (
            refused("app", search(_search_module(instance_name="2Search")), "schema:CaseSearch.instance_name", f"{config}/instance_name"),
            refused("app", search(_search_module(instance_name="Search-name")), "schema:CaseSearch.instance_name", f"{config}/instance_name"),
            accepted("app", search(_search_module(instance_name="Recherche_été2")), "schema:CaseSearch.instance_name", f"{config}/instance_name"),
        ),
        "case-search/a-commcare-sort-x-commcare-custom-related-case-property-or-case": (
            *(refused(
                "app",
                search(_search_module(default_properties=[_default(key, "concat('a', 'b')")])),
                "schema:CaseSearch.default_properties",
                f"{config}/default_properties",
                standing=manifest_usage.HELD, readings=True,
            ) for key in ("commcare_sort","case_type","x_commcare_custom_related_case_property")),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("commcare_sort", "'name'")])),
                "schema:CaseSearch.default_properties",
                f"{config}/default_properties",
                standing=manifest_usage.HELD, readings=True,
            ),
        ),
        "case-search/an-x-commcare-custom-related-case-property-entry-together-with": (
            refused(
                "app",
                search(
                    _search_module(
                        custom_related_case_property="parent/x",
                        default_properties=[_default("x_commcare_custom_related_case_property", "'parent/x'")],
                    )
                ),
                "schema:CaseSearch.custom_related_case_property",
                f"{config}/custom_related_case_property",
            ),
            accepted(
                "app",
                search(_search_module(custom_related_case_property="parent/x")),
                "schema:CaseSearch.custom_related_case_property",
                f"{config}/custom_related_case_property",
            ),
            # Another default filter beside the one keyed so is in no such class.
            accepted(
                "app",
                search(
                    _search_module(
                        custom_related_case_property="parent/x",
                        default_properties=[
                            _default("status", "'open'"),
                            _default("x_commcare_custom_related_case_property", "'parent/x'"),
                        ],
                    )
                ),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
        ),
        "case-search/x-commcare-custom-related-case-property-in-two-default-filters": (
            *(refused(
                "app",
                search(_search_module(default_properties=[
                    _default("x_commcare_custom_related_case_property", first),
                    _default("x_commcare_custom_related_case_property", second),
                ])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/1/property",
            ) for first, second in (("'care'", "'care'"), ("''", "'care'"), ("'care'", "concat('a', 'b')"))),
            accepted(
                "app",
                search(_search_module(default_properties=[
                    _default("status", "'open'"),
                    _default("x_commcare_custom_related_case_property", "'care'"),
                ])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/1/property",
            ),
            # Another default filter beside the two keyed so is in no such class.
            accepted(
                "app",
                search(_search_module(default_properties=[
                    _default("status", "'open'"),
                    _default("x_commcare_custom_related_case_property", "'care'"),
                    _default("x_commcare_custom_related_case_property", "'other'"),
                ])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
            # Beside the dedicated setting the key is the together-with entry's.
            accepted(
                "app",
                search(_search_module(
                    custom_related_case_property="care",
                    default_properties=[
                        _default("x_commcare_custom_related_case_property", "'care'"),
                        _default("x_commcare_custom_related_case_property", "'other'"),
                    ],
                )),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/1/property",
            ),
        ),
        "case-search/default-properties-entry-keyed-x-commcare-data-registry": (
            refused(
                "app",
                search(_search_module(default_properties=[_default("x_commcare_data_registry", "'r'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("status", "'open'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
        ),
        "case-search/data-registry-data-registry-workflow-additional-registry-cases": (
            refused(
                "app",
                search(_search_module(data_registry="r", data_registry_workflow="load_case")),
                "schema:CaseSearch.data_registry_workflow",
                f"{config}/data_registry_workflow",
            ),
            refused(
                "app",
                search(_search_module(data_registry="r")),
                "schema:CaseSearch.data_registry",
                f"{config}/data_registry",
            ),
            accepted(
                "app",
                search(_search_module(data_registry="", data_registry_workflow="load_case")),
                "schema:CaseSearch.data_registry_workflow",
                f"{config}/data_registry_workflow",
            ),
        ),
        "case-search/default-properties-entry-keyed-x-commcare-endpoint-id": (
            refused(
                "app",
                search(_search_module(default_properties=[_default("x_commcare_endpoint_id", "'e'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("status", "'open'")])),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
        ),
        "case-search/search-button-display-condition-reading-what-the-case-list-does-not-load": (
            refused("suite", BUTTON_SUITE, "parser:ActionParser/action@relevant", "detail[1]/action[1]/@relevant"),
            accepted("suite", BUTTON_SUITE, "parser:ActionParser/action@relevant", "detail[2]/action[1]/@relevant"),
            # another action of the list (a registration form's) is no Search button
            accepted("suite", BUTTON_SUITE, "parser:ActionParser/action@relevant", "detail[2]/action[2]/@relevant"),
            # an app Nova sends never holds the class (its gate admits only what the list declares)
            accepted(
                "app",
                search(
                    _search_module(
                        search_button_display_condition="instance('commcaresession')/session/context/username = 'x'"
                    )
                ),
                "schema:CaseSearch.search_button_display_condition",
                f"{config}/search_button_display_condition",
            ),
        ),
        "case-search/native-filter-value-outside-screen-scope": (
            # a form's answer, which no search screen holds
            refused(
                "app",
                search(_search_module(default_properties=[_default("status", "/data/name")])),
                "schema:DefaultCaseSearchProperty.defaultValue",
                f"{config}/default_properties/0/defaultValue",
                readings=True,
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("status", "'active'")])),
                "schema:DefaultCaseSearchProperty.defaultValue",
                f"{config}/default_properties/0/defaultValue",
                readings=True,
            ),
            accepted(
                "app",
                search(
                    _search_module(
                        default_properties=[_default("owner_id", "instance('commcaresession')/session/context/userid")]
                    )
                ),
                "schema:DefaultCaseSearchProperty.defaultValue",
                f"{config}/default_properties/0/defaultValue",
                readings=True,
            ),
            # an _xpath_query row is no native filter
            accepted(
                "app",
                search(_search_module(default_properties=[_default("_xpath_query", "concat(/data/p, ' = 1')")])),
                "schema:DefaultCaseSearchProperty.defaultValue",
                f"{config}/default_properties/0/defaultValue",
                readings=True,
            ),
            # a session datum: whether the search screen holds it is the menus' to say
            unsettled(
                "app",
                search(
                    _search_module(
                        default_properties=[_default("status", "instance('commcaresession')/session/data/case_id")]
                    )
                ),
                "schema:DefaultCaseSearchProperty.defaultValue",
                f"{config}/default_properties/0/defaultValue",
                readings=True,
            ),
        ),
        "case-search/default-properties-entry-with-no-defaultvalue-hq-stores-an-empty": (
            # The class stands at the filter, which Nova's reader refuses whole, never at the list that holds it.
            refused(
                "app",
                search(_search_module(default_properties=[_default("status")])),
                "schema:DefaultCaseSearchProperty",
                f"{config}/default_properties/0",
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("status")])),
                "schema:CaseSearch.default_properties",
                f"{config}/default_properties",
            ),
            # a value of white space alone is none, as JavaScript's trim reads it
            refused(
                "app",
                search(_search_module(default_properties=[_default("status", " \u3000")])),
                "schema:DefaultCaseSearchProperty",
                f"{config}/default_properties/0",
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("status", "'open'")])),
                "schema:CaseSearch.default_properties",
                f"{config}/default_properties",
            ),
        ),
        "case-search/that-entry-together-with-blacklisted-owner-ids-expression": (
            refused(
                "app",
                search(
                    _search_module(
                        blacklisted_owner_ids_expression="'a'",
                        default_properties=[_default("commcare_blacklisted_owner_ids", "'b'")],
                    )
                ),
                "schema:CaseSearch.blacklisted_owner_ids_expression",
                f"{config}/blacklisted_owner_ids_expression",
            ),
            accepted(
                "app",
                search(_search_module(blacklisted_owner_ids_expression="'a'")),
                "schema:CaseSearch.blacklisted_owner_ids_expression",
                f"{config}/blacklisted_owner_ids_expression",
            ),
            # Another default filter beside the one keyed so is in no such class.
            accepted(
                "app",
                search(
                    _search_module(
                        blacklisted_owner_ids_expression="'a'",
                        default_properties=[
                            _default("status", "'open'"),
                            _default("commcare_blacklisted_owner_ids", "'b'"),
                        ],
                    )
                ),
                "schema:DefaultCaseSearchProperty.property",
                f"{config}/default_properties/0/property",
            ),
        ),
        "case-search/a-default-filter-and-a-search-property-sharing-one-name": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("dob")], default_properties=[_default("dob", "'x'")])),
                "schema:CaseSearchProperty.name",
                f"{prompts}/name",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob")], default_properties=[_default("status", "'x'")])),
                "schema:CaseSearchProperty.name",
                f"{prompts}/name",
            ),
            # A prompt beside the one that shares a name is in no such class.
            accepted(
                "app",
                search(
                    _search_module(
                        properties=[_prompt("village"), _prompt("dob")], default_properties=[_default("dob", "'x'")]
                    )
                ),
                "schema:CaseSearchProperty.name",
                f"{prompts}/name",
            ),
        ),
        "case-search/legacy-address-input-without-address-appearance": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("place", appearance="barcode_scan", input_="address")])),
                "schema:CaseSearchProperty.input_",
                f"{prompts}/input_",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("place", input_="address")])),
                "schema:CaseSearchProperty.input_",
                f"{prompts}/input_",
            ),
        ),
        "case-search/legacy-address-input-kept-as-address-appearance": (
            refused("app", search(_search_module(properties=[_prompt("café", input_="address")])),
                    "schema:CaseSearchProperty.input_", f"{prompts}/input_"),
            accepted("app", search(_search_module(properties=[_prompt("1site", input_="address")])),
                     "schema:CaseSearchProperty.input_", f"{prompts}/input_", standing=manifest_usage.REFUSED),
        ),
        "case-search/address-picker-redundant-input": (
            refused("app", search(_search_module(properties=[_prompt("-", appearance="address", input_="address")])),
                    "schema:CaseSearchProperty.input_", f"{prompts}/input_"),
            accepted("app", search(_search_module(properties=[_prompt("home", input_="address")])),
                     "schema:CaseSearchProperty.input_", f"{prompts}/input_", standing=manifest_usage.HELD),
        ),
        "case-search/address-picker-name-begins-with-a-digit": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("1site", input_="address", appearance="address")])),
                "schema:CaseSearchProperty.appearance",
                f"{prompts}/appearance",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("site1", input_="address", appearance="address")])),
                "schema:CaseSearchProperty.appearance",
                f"{prompts}/appearance",
            ),
        ),
        "case-search/address-picker-name-web-apps-cannot-select": (
            *(refused("app", search(_search_module(properties=[_prompt(name, appearance="address", **fields)])),
                      "schema:CaseSearchProperty.appearance", f"{prompts}/appearance")
              for name, fields in (("-1home", {}), ("home.address", {}), ("home address", {}), ("a:b", {}),
                                   ("home.address", {"input_": "address"}),
                                   ("home.address", {"receiver_expression": "home-city"}),
                                   ("home.address", {"itemset": {"doc_type": "Itemset", "nodeset": "x"}}))),
            # A leading digit, a check and another input are other classes'; a plain identifier holds.
            *(accepted("app", search(_search_module(properties=[_prompt(name, appearance="address", **fields)])),
                       "schema:CaseSearchProperty.appearance", f"{prompts}/appearance")
              for name, fields in (("1home", {}), ("home", {}), ("été", {}), ("-", {}), ("--x", {}),
                                   ("home.address", {"input_": "select1"}),
                                   ("home.address", {"validations": [{"doc_type": "Assertion", "test": "true()"}]}))),
        ),
        "case-search/required-or-validation-test-outside-what-nova-types": (
            answer_check(refused, has_answer("search-input:results:inline"), required=True),
            answer_check(refused, f"""if(true(), {has_answer("search-input:results:inline")}, true())"""),
            answer_check(accepted, f"""if(false(), {has_answer("search-input:results:inline")}, true())"""),
            answer_check(accepted, f"""true() or {has_answer("search-input:results:inline")}"""),
            answer_check(refused, has_answer("search-input:results"), inline_search=True, auto_launch=True),
            answer_check(accepted, has_answer("search-input:results"), required=True, inline_search=True, auto_launch=False),
            answer_check(refused, has_answer("search-input:results:inline"), required=True, inline_search=True, auto_launch=False),
            answer_check(accepted, has_answer("search-input:results:inline"), inline_search=True, auto_launch=True),
            answer_check(accepted, has_answer("search-input:results:visits"),
                         inline_search=True, auto_launch=True, instance_name="visits"),
            answer_check(accepted, has_answer("search-input")),
            answer_check(accepted, "count(instance('item-list:districts')/districts_list/districts) > 0", required=True),
            answer_check(accepted, "join(' ', ., 'district') = 'north district'"),
        ),
        "case-search/xpath-query-condition-nova-s-checker-refuses": (
            answer_filter(refused, has_answer("search-input:results:inline")),
            answer_filter(accepted, f"""false() and {has_answer("search-input:results:inline")}"""),
            answer_filter(refused, f"""true() and {has_answer("search-input:results:inline")}"""),
            answer_filter(refused, has_answer("search-input:results"), inline_search=True, auto_launch=True),
            answer_filter(accepted, has_answer("search-input:results"), inline_search=True, auto_launch=False),
            answer_filter(refused, has_answer("search-input:results:inline"), inline_search=True, auto_launch=False),
            answer_filter(accepted, has_answer("search-input:results")),
            answer_filter(accepted, has_answer("search-input")),
            answer_filter(accepted, "regex(instance('commcaresession')/session/context/username, '')"),
            answer_filter(accepted, """\"instance('search-input:results:inline')\" = 'label'"""),
        ),
        "case-search/appearance-address-with-required-or-validations": (
            refused(
                "app",
                search(
                    _search_module(
                        properties=[
                            _prompt(
                                "dob", appearance="address", validations=[{"doc_type": "Assertion", "test": "true()"}]
                            )
                        ]
                    )
                ),
                "schema:CaseSearchProperty.appearance",
                f"{prompts}/appearance",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob", appearance="address")])),
                "schema:CaseSearchProperty.appearance",
                f"{prompts}/appearance",
            ),
        ),
        "case-search/hidden-together-with-required-or-validations": (
            refused(
                "app",
                search(
                    _search_module(
                        properties=[_prompt("dob", hidden=True, required={"doc_type": "Assertion", "test": "true()"})]
                    )
                ),
                "schema:CaseSearchProperty.hidden",
                f"{prompts}/hidden",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob", hidden=True)])),
                "schema:CaseSearchProperty.hidden",
                f"{prompts}/hidden",
            ),
        ),
        "case-search/additional-record-type-without-menu": (
            accepted(
                "app",
                search(
                    {**_search_module(additional_case_types=["household", "retired"]), "case_type": ""},
                    _module(case_type="household"),
                ),
                "schema:CaseSearch.additional_case_types",
                f"{config}/additional_case_types",
            ),
            refused(
                "app",
                search(
                    {**_search_module(additional_case_types=["household", "retired"]),
                     "case_type": "", "doc_type": "AdvancedModule"},
                    _module(case_type="household"),
                ),
                "schema:CaseSearch.additional_case_types",
                f"{config}/additional_case_types",
            ),
            refused(
                "app",
                search(
                    _search_module(additional_case_types=["facility", "household"]),
                    _module(case_type="facility"),
                ),
                "schema:CaseSearch.additional_case_types",
                f"{config}/additional_case_types",
            ),
            accepted(
                "app",
                search(
                    _search_module(additional_case_types=["patient", "household"]),
                    _module(case_type="household"),
                ),
                "schema:CaseSearch.additional_case_types",
                f"{config}/additional_case_types",
            ),
            accepted(
                "app",
                search(_search_module(additional_case_types=["patient", "household"])),
                "schema:CaseSearch.additional_case_types",
                f"{config}/additional_case_types",
            ),
            accepted(
                "app",
                search(_search_module(additional_case_types=["household", "visit"])),
                "schema:CaseSearch.additional_case_types",
                f"{config}/additional_case_types",
            ),
            accepted(
                "app",
                search(_search_module(additional_case_types=["patient"])),
                "schema:CaseSearch.additional_case_types",
                f"{config}/additional_case_types",
            ),
        ),
        "case-search/search-group-layout-unreadable": (
            refused(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="malformed\u0000heading"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{config}/properties/1/group_key",
            ),
            refused(
                "app",
                search(_search_module(properties=[
                    _prompt("ward#older", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{prompts}/group_key",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("ward=older#", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{prompts}/group_key",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="ward\nolder"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{config}/properties/1/group_key",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="legacy=ward"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{config}/properties/1/group_key",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{config}/properties/1/group_key",
            ),
        ),
        "case-search/search-heading-name-or-key-outside-nova-s-grammar": (
            refused(
                "app",
                search(_search_module(properties=[
                    _prompt("ward=older", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.name",
                f"{prompts}/name",
            ),
            refused(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="ward\nolder"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{config}/properties/1/group_key",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("ward#older", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.name",
                f"{prompts}/name",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": "Group"}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.group_key",
                f"{config}/properties/1/group_key",
            ),
        ),
        "case-search/search-group-heading-unreadable": (
            refused(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": {"words": "Group"}}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.label",
                f"{prompts}/label",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"en": ""}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.label",
                f"{prompts}/label",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("g", is_group=True, group_key="g", label={"fr": "Groupe"}),
                    _prompt("region", group_key="g"),
                ])),
                "schema:CaseSearchProperty.label",
                f"{prompts}/label",
            ),
        ),
        "case-search/allow-blank-value-on-a-hidden-prompt": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("dob", hidden=True, allow_blank_value=True)])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob", allow_blank_value=True)])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
                standing=manifest_usage.HELD,
            ),
        ),
        "case-search/allow-blank-value-on-a-prompt-named-owner-id": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("owner_id", allow_blank_value=True)])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("owner_id", exclude=True, allow_blank_value=True)])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob", allow_blank_value=True)])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
            ),
            # A hidden owner an address picker's box ticks sends the blank once it draws again, which a prompt
            # with choices does after each answer (``query.js::notifyFieldChange``), and a text prompt never does.
            refused(
                "app",
                search(_search_module(properties=[
                    _prompt("owner_id", hidden=True, allow_blank_value=True, receiver_expression="home-region",
                            input_="select1", itemset=OWNER_CHOICES),
                    _prompt("home", appearance="address", exclude=True, allow_blank_value=True),
                ])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("owner_id", hidden=True, allow_blank_value=True, receiver_expression="home-region"),
                    _prompt("home", appearance="address", exclude=True, allow_blank_value=True),
                ])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
            ),
            accepted(
                "app",
                search(_search_module(properties=[
                    _prompt("owner_id", hidden=True, allow_blank_value=True, receiver_expression="home-region",
                            input_="select1", itemset=OWNER_CHOICES),
                    _prompt("home", appearance="address", exclude=True),
                ])),
                "schema:CaseSearchProperty.allow_blank_value",
                f"{prompts}/allow_blank_value",
            ),
        ),
        "case-search/name-check-allows-both-quote-delimiters": tuple(
            Shape(
                "app", guarded_name_check(checked, pattern, **options),
                "schema:Assertion.test", f"{prompts}/validations/0/test", matches, standing=manifest_usage.HELD,
            )
            for matches, checked, pattern, options in [
                (True, "village", "^[a-z]+$", {}),
                (True, "client_name", "^.+$", {}),
                (True, "client_name", "^[a-z].*$", {}),
                (False, "client_name", "^[a-z]+$", {}),
                (False, "client_name", "^[a-z].*$", {"property_name": "village"}),
                (True, "client_name", "^.+$", {"text": {"en": "Check the name"}}),
                (True, "client_name", "^[A-Z].*$", {}),
                (True, "client_name", "^[A-Z].*$", {"text": {"en": "Check the name"}}),
                (False, "client_name", "^.+$", {"property_name": "village"}),
            ]
        ),
        "case-search/validations-1": (
            refused(
                "app",
                search(
                    _search_module(
                        properties=[
                            _prompt(
                                "dob",
                                validations=[
                                    {"doc_type": "Assertion", "test": "true()"},
                                    {"doc_type": "Assertion", "test": "false()"},
                                ],
                            )
                        ]
                    )
                ),
                "schema:CaseSearchProperty.validations",
                f"{prompts}/validations",
            ),
            accepted(
                "app",
                search(
                    _search_module(
                        properties=[_prompt("dob", validations=[{"doc_type": "Assertion", "test": "true()"}])]
                    )
                ),
                "schema:CaseSearchProperty.validations",
                f"{prompts}/validations",
            ),
        ),
        "case-search/input-select1-select-commcare-reports-itemset-mobile-ucr": (
            refused(
                "app",
                search(
                    _search_module(
                        properties=[
                            _prompt(
                                "dob",
                                input_="select1",
                                itemset={"doc_type": "Itemset", "instance_id": "commcare-reports:r1"},
                            )
                        ]
                    )
                ),
                "schema:CaseSearchProperty.input_",
                f"{prompts}/input_",
            ),
            accepted(
                "app",
                search(
                    _search_module(
                        properties=[
                            _prompt(
                                "dob",
                                input_="select1",
                                itemset={"doc_type": "Itemset", "instance_id": "item-list:regions"},
                            )
                        ]
                    )
                ),
                "schema:CaseSearchProperty.input_",
                f"{prompts}/input_",
            ),
        ),
        "case-search/input-no-runtime-names": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("dob", input_="slider")])),
                "schema:CaseSearchProperty.input_",
                f"{prompts}/input_",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob", input_="daterange")])),
                "schema:CaseSearchProperty.input_",
                f"{prompts}/input_",
            ),
            refused("suite", INPUT_SUITE, "parser:QueryPromptParser/prompt@input", "prompt[1]/@input"),
            accepted("suite", INPUT_SUITE, "parser:QueryPromptParser/prompt@input", "prompt[2]/@input"),
        ),
        "case-search/receiver-expression": tuple(
            make(
                "app",
                search(_search_module(properties=[
                    _prompt("village", receiver_expression=receiver),
                    _prompt("home", appearance=appearance, exclude=True),
                ])),
                "schema:CaseSearchProperty.receiver_expression",
                f"{prompts}/receiver_expression",
            )
            for make, receiver, appearance in (
                (accepted, "home-constructor-extra", "address"),
                (accepted, "home-city-extra", None),
                (accepted, "home-wide-extra", "address"),
                (accepted, "home-region", "address"),
                (accepted, "home||city", "address"),
                (accepted, "home-city name", "address"),
                (accepted, "space topic-region", "address"),
                (refused, "home.bad[pattern]-region", "address"),
            )
        ) + (
            accepted("app", search(_search_module(properties=[
                _prompt("village", receiver_expression="home-city-extra"),
                _prompt("district", receiver_expression="home-city"),
                _prompt("home", appearance="address", exclude=True),
            ])), "schema:CaseSearchProperty.receiver_expression", f"{prompts}/receiver_expression"),
        ),
        "case-search/address-picker-receiver-on-a-search-screen": tuple(
            make("app", search(_search_module(properties=[
                _prompt("village", receiver_expression="home-city-extra"),
                _prompt("district", receiver_expression=other),
                _prompt("home", appearance="address", exclude=True),
            ])), "schema:CaseSearchProperty.receiver_expression", f"{prompts}/receiver_expression", standing=manifest_usage.HELD)
            for make, other in ((refused, "home-city"), (accepted, "home-region"))
        ),
        "case-search/address-receiver-uses-a-reserved-component-name": tuple(
            make(
                "app",
                search(_search_module(properties=[
                    _prompt("village", receiver_expression=receiver),
                    _prompt("home", appearance=appearance, exclude=True),
                ])),
                "schema:CaseSearchProperty.receiver_expression",
                f"{prompts}/receiver_expression",
            )
            for make, receiver, appearance in (
                (refused, "home-constructor-extra", "address"),
                (accepted, "home-city", "address"),
                (accepted, "home-wide-extra", "address"),
                (accepted, "home-constructor-extra", None),
            )
        ),
        "case-search/address-receiver-matching-a-picker-without-a-component": tuple(
            make(
                "app",
                search(_search_module(properties=[
                    _prompt("village", receiver_expression=receiver),
                    _prompt("home", appearance=appearance, exclude=True),
                ])),
                "schema:CaseSearchProperty.receiver_expression",
                f"{prompts}/receiver_expression",
            )
            for make, receiver, appearance in (
                (refused, "home", "address"),
                (accepted, "home||city", "address"),
                (accepted, "home-region", "address"),
                (accepted, "home", None),
            )
        ),
        "case-search/address-subscription-prevents-web-search-from-opening": tuple(
            make("app", search(_search_module(properties=[
                _prompt("village", receiver_expression=receiver),
                _prompt("home", appearance="address", exclude=True),
            ])), "schema:CaseSearchProperty.receiver_expression", f"{prompts}/receiver_expression")
            for make, receiver in (
                (refused, "textchange-region"),
                (refused, "home mousewheel-region"),
                (accepted, "home-region"),
            )
        ),
        "case-search/address-receiver-combined-event-subscriptions": tuple(
            make("app", search(_search_module(properties=[
                _prompt("village", receiver_expression=receiver),
                _prompt("home", appearance="address", exclude=True),
                _prompt("office", appearance="address", exclude=True),
            ])), "schema:CaseSearchProperty.receiver_expression", f"{prompts}/receiver_expression",
                standing=manifest_usage.HELD)
            for make, receiver in ((refused, "home office-region"), (accepted, "home-region"))
        ),
        "case-search/address-receiver-dormant-subscription": tuple(
            make("app", search(_search_module(properties=[
                _prompt("village", receiver_expression=receiver),
                _prompt("home", appearance="address", exclude=True),
            ])), "schema:CaseSearchProperty.receiver_expression", f"{prompts}/receiver_expression",
                standing=manifest_usage.HELD)
            for make, receiver in (
                (refused, "office clinic-region"),
                (refused, "space topic-region"),
                (accepted, "home clinic-region"),
            )
        ),
        "case-search/address-receiver-single-choice-lookup-position": tuple(
            make(
                "app",
                search(_search_module(properties=[
                    _prompt("district", input_=input_, receiver_expression=receiver),
                    _prompt("home", appearance="address", exclude=True),
                ])),
                "schema:CaseSearchProperty.receiver_expression",
                f"{prompts}/receiver_expression",
                standing=manifest_usage.HELD,
                address_options={f"{prompts}/receiver_expression": choices} if choices is not None else None,
            )
            for make, input_, receiver, choices in (
                (refused, "select1", "home-region", [("d1", "Upper"), ("d2", "Lower")]),
                (refused, "select1", "home-region", [("1", "Upper"), ("0", "Lower")]),
                (refused, "select1", "home-region", [("4", "Same"), ("7", "Same")]),
                (refused, "select1", "home-region", [("0", "Same"), ("-1", "Same")]),
                (refused, "select1", "home-region", None),
                (accepted, "select", "home-region", None),
                (accepted, "select1", "away-region", None),
            )
        ),
        "case-search/receiver-expression-on-a-prompt-whose-editor-appearance-is": tuple(
            make(
                "app",
                search(_search_module(properties=[_prompt("dob", receiver_expression="'x'", **fields)])),
                "schema:CaseSearchProperty.receiver_expression",
                f"{prompts}/receiver_expression",
            )
            for make, fields in (
                (refused, {"input_": "daterange"}),
                (refused, {"input_": "date"}),
                # a barcode field with a choice list, whose receiver HQ's build writes
                (refused, {"appearance": "barcode_scan", "itemset": {"doc_type": "Itemset", "nodeset": "x"}}),
                # HQ's build writes no receiver beside a stored appearance and no choice list: INERT
                (accepted, {"appearance": "barcode_scan"}),
                (accepted, {"appearance": "address", "input_": "date"}),
                (accepted, {"appearance": "barcode_scan", "input_": "date"}),
                (accepted, {"appearance": "barcode_scan", "input_": "daterange"}),
                (accepted, {"appearance": "address"}),
                (accepted, {}),  # a plain text field
                # a selection's lookup choice shows over a stored barcode appearance
                (
                    accepted,
                    {
                        "appearance": "barcode_scan",
                        "input_": "select1",
                        "itemset": {"doc_type": "Itemset", "instance_id": "item-list:regions"},
                    },
                ),
            )
        ),
        "case-search/address-receiver-shared-with-a-choice-field": tuple(
            make(
                "app",
                search(_search_module(properties=fields)),
                "schema:CaseSearchProperty.receiver_expression",
                f"{config}/properties/1/receiver_expression",
                standing=manifest_usage.HELD,
            )
            for make, fields in (
                (refused, [
                    _prompt("home", appearance="address"),
                    _prompt("town", receiver_expression="home-city"),
                    _prompt("district", receiver_expression="home-city", input_="select",
                            itemset={"doc_type": "Itemset", "nodeset": "instance('places')/rows/place"}),
                ]),
                (accepted, [
                    _prompt("home", appearance="address"),
                    _prompt("town", receiver_expression="home-city"),
                    _prompt("other_town", receiver_expression="home-city"),
                ]),
                (accepted, [
                    _prompt("home", appearance="address"),
                    _prompt("town", receiver_expression="home-city"),
                    _prompt("district", receiver_expression="home-region", input_="select",
                            itemset={"doc_type": "Itemset", "nodeset": "instance('places')/rows/place"}),
                ]),
            )
        ),
        # HQ's build reads these three only on a search the menu offers; on one it does not, each is part of the
        # search configuration HQ stores and builds nothing of.
        "case-search/search-button-label-any-other-value": (
            refused(
                "app",
                search(_search_module(search_button_label={"en": "Search"})),
                "schema:CaseSearch.search_button_label",
                f"{config}/search_button_label",
            ),
        ),
        "case-search/workflow-legacy-classic-auto-launch-false-in-an-app-with": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("dob")], default_search=True), cloudcare_enabled=True),
                "schema:CaseSearch.default_search",
                f"{config}/default_search",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob")], auto_launch=True), cloudcare_enabled=True),
                "schema:CaseSearch.auto_launch",
                f"{config}/auto_launch",
            ),
            unsettled("suite", SEARCH_SUITE, "parser:SessionDatumParser/query@default_search", "/@default_search"),
        ),
        "case-search/a-prompt-that-reaches-hq-as-its-own-key-named-as-a-config-keys": (
            refused(
                "app",
                search(_search_module(properties=[_prompt("indices.parent")])),
                "schema:CaseSearchProperty.name",
                f"{prompts}/name",
            ),
            accepted(
                "app",
                search(_search_module(properties=[_prompt("dob")])),
                "schema:CaseSearchProperty.name",
                f"{prompts}/name",
            ),
            refused("suite", SEARCH_SUITE, "parser:QueryPromptParser/prompt@key", "prompt[1]/@key"),
        ),
        "case-search/default-order-with-an-unmapped-comparison": (
            refused(
                "app", search(_search_module(default_properties=[_default("commcare_sort", "'++priority:unknown'")])),
                "schema:DefaultCaseSearchProperty.property", f"{config}/default_properties/0/property",
            ),
            refused(
                "app", search(_search_module(default_properties=[_default("commcare_sort", "'++priority:unknown'")],
                                             properties=[_prompt("priority")])),
                "schema:DefaultCaseSearchProperty.property", f"{config}/default_properties/0/property",
            ),
            refused(
                "app", search(_search_module(default_properties=[_default("commcare_sort", "'++priority:unknown'")],
                                             properties=[_prompt("commcare_sort", is_group=True, group_key="order")])),
                "schema:DefaultCaseSearchProperty.property", f"{config}/default_properties/0/property",
            ),
            *(
                refused(
                    "app", search(_search_module(default_properties=[_default("commcare_sort", "'++priority:unknown'")],
                                                 properties=[_prompt(name)])),
                    "schema:DefaultCaseSearchProperty.property", f"{config}/default_properties/0/property",
                )
                for name in ("endpoint_id", "data_registry", "x_commcare_endpoint_id_extra", '"x_commcare_data_registry"')
            ),
            *(
                refused("app", search(_search_module(**setting)),
                        "schema:DefaultCaseSearchProperty.property", f"{config}/default_properties/0/property")
                for setting in (
                    {"default_properties": [_default("commcare_sort", "'++priority:phonetic'")]},
                    {"default_properties": [_default("commcare_sort", "'++priority:unknown'")],
                     "custom_sort_properties": [{"doc_type": "CaseSearchCustomSortProperty",
                                                  "property_name": "priority", "sort_type": "exact"}]},
                )
            ),
            *(
                accepted(
                    "app", search(_search_module(**setting)),
                    "schema:DefaultCaseSearchProperty.property", f"{config}/default_properties/0/property",
                )
                for setting in (
                    {"default_properties": [_default("commcare_sort", "'++priority:exact'")]},
                    *(
                        {"default_properties": [_default("commcare_sort", "'++priority:unknown'")],
                         "properties": [_prompt(name)]}
                        for name in ("commcare_sort", "x_commcare_endpoint_id", "x_commcare_data_registry")
                    ),
                    {"default_properties": [_default("commcare_sort", "'++priority:unknown'"),
                                            _default("commcare_sort", "'+priority::ignored'")]},
                    {"default_properties": [_default("commcare_sort", "'++priority:unknown'")],
                     "case_search_endpoint_id": 7},
                )
            ),
        ),
        "case-search/property-names-operators-or-function-names-computed-at-runtime": (
            refused(
                "app",
                search(_search_module(default_properties=[_default("_xpath_query", "concat(/data/p, ' = 1')")])),
                "schema:DefaultCaseSearchProperty.defaultValue",
                f"{config}/default_properties/0/defaultValue",
                readings=True,
            ),
            accepted(
                "app",
                search(_search_module(default_properties=[_default("_xpath_query", "'dob = \"2020-01-01\"'")])),
                "schema:DefaultCaseSearchProperty.defaultValue",
                f"{config}/default_properties/0/defaultValue",
                readings=True,
            ),
        ),
        "case-search/p-whose-right-side-is-not-a-number-date-or-datetime-a-time-of": (
            refused("suite", CSQL_SUITE, "csql-op:>", "/data[1]/@ref", readings=True),
            accepted("suite", CSQL_SUITE, "csql-op:>", "/data[2]/@ref", readings=True),
            unsettled("suite", CSQL_SUITE, "csql-op:>", "/data[6]/@ref", readings=True),
            # a system date compared with text is the date-time metadata class, never a property's range
            accepted("suite", CSQL_SUITE, "csql-op:>", "/data[4]/@ref", readings=True),
        ),
        "case-search/date-opened-closed-on-or-last-modified-compared-with-any": (
            refused("suite", CSQL_SUITE, "csql-metadata:date_opened", "/data[4]/@ref", readings=True),
            accepted("suite", CSQL_SUITE, "csql-metadata:date_opened", "/data[5]/@ref", readings=True),
        ),
        # Menus and case lists
        "menus-and-case-lists/menu-order-that-separates-a-child-from-its-parent": (
            refused(
                "app",
                _app([plain(), plain(unique_id="s"), plain(unique_id="c", root_module_id="p")]),
                "schema:Application.modules",
                "/modules",
                standing=manifest_usage.HELD,
            ),
            # A child in the run after its parent is the ordinary order ``application-and-settings/modules`` holds.
            accepted(
                "app",
                _app([plain(), plain(unique_id="c", root_module_id="p"), plain(unique_id="s")]),
                "schema:Application.modules",
                "/modules",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/module-unique-id-missing": (
            refused("app", _app([plain(unique_id="")]), "schema:Module.unique_id", "/modules/0/unique_id"),
            accepted("app", _app([plain(unique_id="m1")]), "schema:Module.unique_id", "/modules/0/unique_id"),
        ),
        "menus-and-case-lists/case-type-commcare-user-or-user-owner-mapping-case-on-a-basic": (
            refused("app", _app([plain(case_type="commcare-user")]), "schema:Module.case_type", "/modules/0/case_type"),
            accepted("app", _app([plain(case_type="patient")]), "schema:Module.case_type", "/modules/0/case_type"),
        ),
        "menus-and-case-lists/case-type-outside-the-menu-page-s-grammar": (
            refused("app", _app([plain(case_type="visit.note")]), "schema:Module.case_type", "/modules/0/case_type"),
            refused("app", _app([plain(case_type="visité")]), "schema:Module.case_type", "/modules/0/case_type"),
            accepted("app", _app([plain(case_type="1st-visit")]), "schema:Module.case_type", "/modules/0/case_type"),
            accepted("app", _app([plain(case_type="case")]), "schema:Module.case_type", "/modules/0/case_type"),
        ),
        "menus-and-case-lists/module-or-mirror-form-endpoint-id-that-is-not-a-slugify-fixed": (
            refused(
                "app",
                _app([plain(session_endpoint_id="My Menu")]),
                "schema:Module.session_endpoint_id",
                "/modules/0/session_endpoint_id",
            ),
            accepted(
                "app",
                _app([plain(session_endpoint_id="my-menu")]),
                "schema:Module.session_endpoint_id",
                "/modules/0/session_endpoint_id",
            ),
        ),
        "menus-and-case-lists/two-endpoints-sharing-an-id-module-case-list-form-or-mirror-form": (
            refused(
                "app",
                _app([plain(session_endpoint_id="visit"), plain(unique_id="q", session_endpoint_id="visit")]),
                "schema:Module.session_endpoint_id",
                "/modules/0/session_endpoint_id",
            ),
            accepted(
                "app",
                _app([plain(session_endpoint_id="visit"), plain(unique_id="q", session_endpoint_id="b")]),
                "schema:Module.session_endpoint_id",
                "/modules/0/session_endpoint_id",
            ),
            refused("suite", ENDPOINTS, "parser:EndpointParser/endpoint@id", "endpoint[1]/@id"),
            accepted("suite", ENDPOINTS, "parser:EndpointParser/endpoint@id", "endpoint[3]/@id"),
        ),
        "menus-and-case-lists/auto-select-case-true-on-a-basic-module-an-advanced-form-s-load": (
            # A household menu's chosen load of a patient lists from the first patient menu, the basic menu before
            # it; a load that selects its case itself, or one of the advanced menu's own case type, lists from none
            # of it.
            refused(
                "app",
                _advanced_app(
                    [_load("load_patient_0")],
                    modules_before=[_module(auto_select_case=True, unique_id="b")],
                    case_type="household",
                ),
                "schema:Module.auto_select_case",
                "/modules/0/auto_select_case",
            ),
            accepted(
                "app",
                _advanced_app(
                    [_load("usercase", auto_select={"doc_type": "AutoSelectCase", "mode": "usercase"})],
                    modules_before=[_module(auto_select_case=True, unique_id="b", case_type="visit")],
                ),
                "schema:Module.auto_select_case",
                "/modules/0/auto_select_case",
            ),
            accepted(
                "app",
                _advanced_app(
                    [_load("load_patient_0")],
                    modules_before=[_module(auto_select_case=True, unique_id="b")],
                    case_type="patient",
                ),
                "schema:Module.auto_select_case",
                "/modules/0/auto_select_case",
            ),
        ),
        "menus-and-case-lists/module-task-list-show-true": (
            refused(
                "app",
                _app([plain(task_list={"doc_type": "CaseList", "show": True})]),
                "schema:CaseList.show",
                "/modules/0/task_list/show",
            ),
            accepted(
                "app",
                _app([plain(case_list={"doc_type": "CaseList", "show": True})]),
                "schema:CaseList.show",
                "/modules/0/case_list/show",
            ),
        ),
        "menus-and-case-lists/module-filter-false-on-a-menu-something-opens": (
            # Its own entry point opens a menu off the menu.
            refused(
                "app",
                _app([plain(module_filter="false()", session_endpoint_id="hidden")]),
                "schema:Module.module_filter",
                "/modules/0/module_filter",
            ),
            # A form of it returns to it.
            refused(
                "app",
                _app([plain(module_filter="false() and true()", forms=[returns_to_its_menu])]),
                "schema:Module.module_filter",
                "/modules/0/module_filter",
            ),
            # Another menu's form links to it.
            refused(
                "app",
                _app([plain(module_filter="false()"), plain(unique_id="o", forms=[linked_to_p])]),
                "schema:Module.module_filter",
                "/modules/0/module_filter",
            ),
            # Nothing opens it: its forms open from links and entry points of their own.
            accepted(
                "app",
                _app([plain(module_filter="false()", forms=[_form_json()])]),
                "schema:Module.module_filter",
                "/modules/0/module_filter",
            ),
            # An or outside every bracket makes the condition one that can show the menu.
            accepted(
                "app",
                _app([plain(module_filter="false() and true() or true()", session_endpoint_id="shown")]),
                "schema:Module.module_filter",
                "/modules/0/module_filter",
            ),
            refused("suite", HIDDEN_MENUS, "parser:MenuParser/menu@relevant", "menu[1]/@relevant"),
            accepted("suite", HIDDEN_MENUS, "parser:MenuParser/menu@relevant", "menu[2]/@relevant"),
        ),
        "menus-and-case-lists/shadowmodule-case-list-show-true": (
            refused(
                "app",
                _app([plain(doc_type="ShadowModule", case_list={"doc_type": "CaseList", "show": True})]),
                "schema:CaseList.show",
                "/modules/0/case_list/show",
            ),
            accepted(
                "app",
                _app([plain(case_list={"doc_type": "CaseList", "show": True})]),
                "schema:CaseList.show",
                "/modules/0/case_list/show",
            ),
        ),
        **{
            entry: (
                refused(
                    "app",
                    columns_app(_column(fmt=slug), _column()),
                    "schema:DetailColumn.format",
                    f"{short}/columns/0/format",
                ),
                accepted(
                    "app",
                    columns_app(_column(fmt=slug), _column()),
                    "schema:DetailColumn.format",
                    f"{short}/columns/1/format",
                ),
            )
            for entry, slug in (
                ("menus-and-case-lists/15-address-popup", "address-popup"),
                ("menus-and-case-lists/17-picture", "picture"),
                ("menus-and-case-lists/18-audio", "audio"),
                ("menus-and-case-lists/22-graph", "graph"),
                ("menus-and-case-lists/23-image-cc-case-image", "image"),
            )
        },
        "menus-and-case-lists/model-product": (
            refused(
                "app", columns_app(_column(model="product")), "schema:DetailColumn.model", f"{short}/columns/0/model"
            ),
            accepted(
                "app", columns_app(_column(model="case")), "schema:DetailColumn.model", f"{short}/columns/0/model"
            ),
            # The product column HQ's new advanced menu writes is its product details', judged whole there.
            accepted(
                "app",
                product_app(),
                "schema:DetailColumn.model",
                "/modules/0/product_details/short/columns/0/model",
            ),
        ),
        "menus-and-case-lists/advancedmodule-product-details-differing-from-the-default": (
            refused(
                "app", product_app(field="code"), "schema:AdvancedModule.product_details", "/modules/0/product_details"
            ),
            refused(
                "app",
                product_app(header={"en": "Item"}),
                "schema:AdvancedModule.product_details",
                "/modules/0/product_details",
            ),
            refused(
                "app",
                product_app(short={"sort_elements": [{"doc_type": "SortElement", "field": "name"}]}),
                "schema:AdvancedModule.product_details",
                "/modules/0/product_details",
            ),
            refused(
                "app",
                product_app(long_columns=[_column(model="product")]),
                "schema:AdvancedModule.product_details",
                "/modules/0/product_details",
            ),
            # ``AdvancedModule.new_module``'s, as Nova writes it: a column graph HQ reads only of a graph column.
            accepted(
                "app",
                product_app(graph_configuration=None),
                "schema:AdvancedModule.product_details",
                "/modules/0/product_details",
            ),
        ),
        "menus-and-case-lists/16p-clickable-icon-with-an-empty-endpoint-action-id-on-the-case": (
            refused(
                "app",
                columns_app(_column(fmt="clickable-icon"), doc_type="AdvancedModule"),
                "format:clickable-icon",
                f"{short}/columns/0/format",
            ),
            refused(
                "app",
                columns_app(_column(fmt="clickable-icon", enum=icons)),
                "schema:DetailColumn.enum",
                f"{short}/columns/0/enum",
            ),
            accepted("app", icon_action(), "format:clickable-icon", f"{short}/columns/0/format"),
            # its icon mapping is the column's, never the column editor's extras on another format
            refused(
                "app",
                columns_app(_column(fmt="clickable-icon", enum=icons), doc_type="AdvancedModule"),
                "schema:DetailColumn.enum",
                f"{short}/columns/0/enum",
            ),
            accepted(
                "app",
                columns_app(
                    _column(fmt="clickable-icon", enum=icons, endpoint_action_id="visit"), doc_type="AdvancedModule"
                ),
                "schema:DetailColumn.enum",
                f"{short}/columns/0/enum",
            ),
        ),
        "menus-and-case-lists/16pp-clickable-icon-on-the-case-detail-whatever-its-endpoint": (
            refused(
                "app",
                columns_app(_column(fmt="clickable-icon"), where="long"),
                "format:clickable-icon",
                f"{long_}/columns/0/format",
            ),
            accepted(
                "app", columns_app(_column(fmt="clickable-icon")), "format:clickable-icon", f"{short}/columns/0/format"
            ),
            refused(
                "app",
                columns_app(_column(fmt="clickable-icon", enum=icons), where="long"),
                "schema:DetailColumn.enum",
                f"{long_}/columns/0/enum",
            ),
            accepted(
                "app",
                columns_app(_column(fmt="clickable-icon", enum=icons, endpoint_action_id="visit")),
                "schema:DetailColumn.enum",
                f"{short}/columns/0/enum",
            ),
        ),
        "menus-and-case-lists/clickable-icon-with-an-unusable-form-endpoint": (
            refused(
                "app", icon_action(grouping="parent", body_action="no-heading-action"),
                "format:clickable-icon", f"{short}/columns/1/format",
            ),
            unsettled(
                "app", icon_action(grouping="parent", body_action="paired"),
                "format:clickable-icon", f"{short}/columns/1/format",
            ),
            refused(
                "app", icon_action(grouping="parent/@case_type"), "format:clickable-icon", f"{short}/columns/0/format",
            ),
            refused(
                "app", icon_action(grouping="parent/@case_type", template="icon_text_grid"),
                "format:clickable-icon", f"{short}/columns/0/format",
            ),
            unsettled(
                "app", icon_action(grouping="parent/@case_type", template="icon_text_grid", complete=False),
                "format:clickable-icon", f"{short}/columns/0/format",
            ),
            refused("app", icon_action("missing"), "format:clickable-icon", f"{short}/columns/0/format"),
            refused(
                "app", icon_action(automatic=False), "format:clickable-icon", f"{short}/columns/0/format"
            ),
            refused(
                "app", icon_action(requires="none"), "format:clickable-icon", f"{short}/columns/0/format"
            ),
            accepted("app", icon_action(), "format:clickable-icon", f"{short}/columns/0/format"),
        ),
        "menus-and-case-lists/21p-translatable-enum-key-outside-a-za-z0-9": (
            refused(
                "app",
                columns_app(_column(fmt="translatable-enum", enum=[{"key": "a b", "value": {}}])),
                "format:translatable-enum",
                f"{short}/columns/0/format",
            ),
            accepted(
                "app",
                columns_app(_column(fmt="translatable-enum", enum=[{"key": "a_b", "value": {}}])),
                "format:translatable-enum",
                f"{short}/columns/0/format",
            ),
        ),
        "menus-and-case-lists/translatable-text-on-owner-name": (
            refused("app", columns_app(_column("parent/#owner_name", "translatable-enum")),
                    "format:translatable-enum", f"{short}/columns/0/format"),
            accepted("app", columns_app(_column("parent/owner_id", "translatable-enum")),
                     "format:translatable-enum", f"{short}/columns/0/format"),
        ),
        "menus-and-case-lists/translatable-enum-on-a-column-that-is-not-a-calculated-property-relation-offers": (
            refused(
                "app",
                columns_app(
                    _column("parent/kind", "translatable-enum"),
                    search_config={"doc_type": "CaseSearch", "properties": [_prompt("dob")]},
                ),
                "format:translatable-enum",
                f"{short}/columns/0/format",
            ),
            accepted(
                "app",
                columns_app(
                    _column("kind", "translatable-enum"),
                    search_config={"doc_type": "CaseSearch", "properties": [_prompt("dob")]},
                ),
                "format:translatable-enum",
                f"{short}/columns/0/format",
            ),
        ),
        "menus-and-case-lists/5p-enum-key-containing": (
            refused(
                "app",
                columns_app(_column(fmt="enum", enum=[{"key": "a&b", "value": {}}])),
                "format:enum",
                f"{short}/columns/0/format",
            ),
            accepted(
                "app",
                columns_app(_column(fmt="enum", enum=[{"key": "ab", "value": {}}])),
                "format:enum",
                f"{short}/columns/0/format",
            ),
        ),
        "menus-and-case-lists/an-enum-enum-image-conditional-enum-or-translatable-enum-column": (
            refused(
                "app",
                columns_app(_column(fmt="enum", enum=[{"key": "a", "value": {}}, {"key": "a", "value": {}}])),
                "format:enum",
                f"{short}/columns/0/format",
            ),
            accepted(
                "app",
                columns_app(_column(fmt="enum", enum=[{"key": "a", "value": {}}, {"key": "b", "value": {}}])),
                "format:enum",
                f"{short}/columns/0/format",
            ),
        ),
        "menus-and-case-lists/2p-date-any-other-date-format": (
            refused(
                "app",
                columns_app(_column("dob", "date", date_format="%Y-%m-%d %I:%M")),
                "schema:DetailColumn.date_format",
                f"{short}/columns/0/date_format",
            ),
            accepted(
                "app",
                columns_app(_column("dob", "date", date_format="%d/%m/%Y")),
                "schema:DetailColumn.date_format",
                f"{short}/columns/0/date_format",
            ),
            # A pattern HQ's menu does not offer that Core formats, which HQ's Case List page keeps.
            accepted(
                "app",
                columns_app(_column("dob", "date", date_format="%Y-%m-%d")),
                "schema:DetailColumn.date_format",
                f"{short}/columns/0/date_format",
            ),
        ),
        "menus-and-case-lists/3p-time-ago-other-interval": (
            refused(
                "app",
                columns_app(_column("seen", "time-ago", time_ago_interval=3.0)),
                "schema:DetailColumn.time_ago_interval",
                f"{short}/columns/0/time_ago_interval",
            ),
            accepted(
                "app",
                columns_app(_column("seen", "time-ago", time_ago_interval=7.0)),
                "schema:DetailColumn.time_ago_interval",
                f"{short}/columns/0/time_ago_interval",
            ),
        ),
        "menus-and-case-lists/a-geo-column-without-the-column-it-depends-on": (
            refused("app", columns_app(_column("loc", "geo-points")), "format:geo-points", f"{short}/columns/0/format"),
            accepted(
                "app",
                columns_app(_column("loc", "geo-points"), _column("home", "address")),
                "format:geo-points",
                f"{short}/columns/0/format",
            ),
        ),
        "menus-and-case-lists/24p-filter-otherwise": (
            refused(
                "app", columns_app(_column("x", "filter"), _column()), "format:filter", f"{short}/columns/0/format"
            ),
            accepted(
                "app", columns_app(_column(), _column("x", "filter")), "format:filter", f"{short}/columns/1/format"
            ),
        ),
        "menus-and-case-lists/more-than-one-address-column-or-more-than-one-image-or-geo": (
            refused(
                "app",
                columns_app(_column("a", "address"), _column("b", "address")),
                "schema:DetailColumn.format",
                f"{short}/columns/0/format",
            ),
            refused(
                "app",
                columns_app(_column("a", "address"), _column("b", "address")),
                "format:address",
                f"{short}/columns/1/format",
            ),
            accepted(
                "app",
                columns_app(_column("a", "address"), _column("b", "address"), doc_type="AdvancedModule"),
                "format:address",
                f"{short}/columns/1/format",
            ),
            accepted(
                "app",
                columns_app(_column("a", "address"), _column("b", "plain")),
                "format:address",
                f"{short}/columns/0/format",
            ),
            refused(
                "app",
                columns_app(_column("a", "image"), _column("b", "image")),
                "format:image",
                f"{short}/columns/0/format",
            ),
            accepted(
                "app",
                columns_app(_column("a", "image"), _column("b", "plain")),
                "format:image",
                f"{short}/columns/0/format",
            ),
            # The class is a fact about the repeated columns, never a neighbour of another format.
            accepted(
                "app",
                columns_app(_column("n", "plain"), _column("a", "image"), _column("b", "image")),
                "schema:DetailColumn.format",
                f"{short}/columns/0/format",
            ),
        ),
        "menus-and-case-lists/more-than-one-image-or-geo-column-of-the-same-format-in-a-detail": (
            refused(
                "app",
                columns_app(_column("a", "image"), _column("b", "image"), doc_type="AdvancedModule"),
                "format:image",
                f"{short}/columns/0/format",
            ),
            accepted(
                "app",
                columns_app(_column("a", "image"), _column("b", "image")),
                "format:image",
                f"{short}/columns/0/format",
            ),
            accepted(
                "app",
                columns_app(
                    _column("n", "plain"), _column("a", "image"), _column("b", "image"), doc_type="AdvancedModule"
                ),
                "schema:DetailColumn.format",
                f"{short}/columns/0/format",
            ),
        ),
        "menus-and-case-lists/field-failing-details-utils-js-isvalidpropertyname-non": (
            refused("app", columns_app(_column("dob\n")), "schema:DetailColumn.field", f"{short}/columns/0/field"),
            refused("app", columns_app(_column("2dob")), "schema:DetailColumn.field", f"{short}/columns/0/field"),
            accepted(
                "app", columns_app(_column("parent/dob")), "schema:DetailColumn.field", f"{short}/columns/0/field"
            ),
        ),
        "menus-and-case-lists/property-x-or-prefix-x-with-a-prefix-hq-registers-no-generator": (
            refused(
                "app", columns_app(_column("property:dob")), "detail-field-type:property", f"{short}/columns/0/field"
            ),
            accepted("app", columns_app(_column("dob")), "detail-field-type:property", f"{short}/columns/0/field"),
        ),
        "menus-and-case-lists/case-id-as-a-property-column-s-field": (
            refused("app", columns_app(_column("case_id")), "detail-field-type:property", f"{short}/columns/0/field"),
            refused("app", columns_app(_column("site-link/case_id")), "detail-field-type:property", f"{short}/columns/0/field"),
            accepted("app", columns_app(_column("site-link/status")), "detail-field-type:property", f"{short}/columns/0/field"),
            accepted("app", columns_app(_column("dob")), "detail-field-type:property", f"{short}/columns/0/field"),
        ),
        "menus-and-case-lists/custom-tile-column-with-grid-null-unplaced": (
            refused(
                "app",
                columns_app(_column(grid_x=1), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/0/grid_x",
            ),
            accepted(
                "app",
                columns_app(_column(grid_x=1, grid_y=0), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/0/grid_x",
            ),
            # Both coordinates null are HQ's defaults, no use of either: the tile's template holds the column.
            refused(
                "app",
                columns_app(_column(), short=tile),
                "schema:Detail.case_tile_template",
                f"{short}/case_tile_template",
            ),
            accepted(
                "app",
                columns_app(_column(grid_x=0, grid_y=0), short=tile),
                "schema:Detail.case_tile_template",
                f"{short}/case_tile_template",
            ),
            # A custom tile on the case detail is a class of its own, which takes its cells with it.
            accepted(
                "app",
                columns_app(_column(), where="long", long=tile),
                "schema:Detail.case_tile_template",
                f"{long_}/case_tile_template",
            ),
        ),
        # A null font_size or horizontal_align is HQ's default, no use of the key: the tile's template is the use
        # the check reads the column's class on.
        "menus-and-case-lists/custom-tile-font-size-null": (
            refused(
                "app",
                columns_app(_column(font_size=None), short=tile),
                "schema:Detail.case_tile_template",
                f"{short}/case_tile_template",
            ),
            accepted(
                "app",
                columns_app(_column(font_size="small"), short=tile),
                "schema:Detail.case_tile_template",
                f"{short}/case_tile_template",
            ),
        ),
        "menus-and-case-lists/columns-above-the-first-tab-when-tabs-exist": (
            refused("app", tabbed(tab(1)), "schema:Detail.tabs", f"{long_}/tabs"),
            # Each tab's start is a use of the detail's tabs as a whole.
            refused("app", tabbed(tab(1), tab(2)), "schema:DetailTab.starting_index", f"{long_}/tabs/1/starting_index"),
            accepted("app", tabbed(tab(0), tab(1)), "schema:Detail.tabs", f"{long_}/tabs"),
            accepted("app", tabbed(tab(0), tab(1)), "schema:DetailTab.starting_index", f"{long_}/tabs/1/starting_index"),
        ),
        "menus-and-case-lists/tab-display-condition-outside-its-case-scope": (
            refused(
                "app", tabbed(tab(0, relevant="village = (")), "schema:DetailTab.relevant", f"{long_}/tabs/0/relevant",
                readings=True, case_types=village,
            ),
            accepted(
                "app", tabbed(tab(0, relevant="village = 'West'")), "schema:DetailTab.relevant",
                f"{long_}/tabs/0/relevant", readings=True, case_types=village,
            ),
            accepted(
                "app", tabbed(tab(0, relevant="not(village = 'West') or visits > 2")), "schema:DetailTab.relevant",
                f"{long_}/tabs/0/relevant", readings=True, case_types=village,
            ),
            # A text with both quote characters is spelled as a concatenation of literals.
            accepted(
                "app", tabbed(tab(0, relevant="selected(village, concat('a', \"'\", '\"b'))")),
                "schema:DetailTab.relevant", f"{long_}/tabs/0/relevant", readings=True, case_types=village,
            ),
            # A property the case type does not declare, or a comparison of a text with a number, is no type the
            # class reads: Nova's reader decides it.
            unsettled(
                "app", tabbed(tab(0, relevant="region = 'West'")), "schema:DetailTab.relevant",
                f"{long_}/tabs/0/relevant", readings=True, case_types=village,
            ),
            unsettled(
                "app", tabbed(tab(0, relevant="village = 2")), "schema:DetailTab.relevant",
                f"{long_}/tabs/0/relevant", readings=True, case_types=village,
            ),
            # Without the observation's parse the class is not settled.
            unsettled("app", tabbed(tab(0, relevant="village = 'West'")), "schema:DetailTab.relevant", f"{long_}/tabs/0/relevant"),
        ),
        "menus-and-case-lists/detail-tab-without-a-resolvable-row-source": (
            refused("app", tabbed(tab(0), tab(1, has_nodeset=True)), "schema:DetailTab.has_nodeset", f"{long_}/tabs/1/has_nodeset"),
            accepted(
                "app", tabbed(tab(0), tab(1, has_nodeset=True, nodeset_case_type="visit")),
                "schema:DetailTab.has_nodeset", f"{long_}/tabs/1/has_nodeset",
            ),
            refused(
                "app", tabbed(tab(0), tab(1, has_nodeset=True, nodeset_case_type="a visit")),
                "schema:DetailTab.nodeset_case_type", f"{long_}/tabs/1/nodeset_case_type",
            ),
            # With its rows off a tab's settings are read by nothing.
            accepted(
                "app", tabbed(tab(0), tab(1, nodeset_case_type="a visit")),
                "schema:DetailTab.nodeset_case_type", f"{long_}/tabs/1/nodeset_case_type",
            ),
            refused(
                "app", tabbed(tab(0), tab(1, has_nodeset=True, nodeset="instance('casedb')/casedb/case[")),
                "schema:DetailTab.nodeset", f"{long_}/tabs/1/nodeset", readings=True, case_types=village,
            ),
            accepted(
                "app",
                tabbed(tab(0), tab(1, has_nodeset=True, nodeset="instance('casedb')/casedb/case[@case_type = 'visit']")),
                "schema:DetailTab.nodeset", f"{long_}/tabs/1/nodeset", readings=True, case_types=village,
            ),
            accepted(
                "app",
                tabbed(
                    tab(0),
                    tab(
                        1, has_nodeset=True,
                        nodeset="instance('casedb')/casedb/case[@case_type = 'visit'][outcome = 'seen']",
                    ),
                ),
                "schema:DetailTab.nodeset", f"{long_}/tabs/1/nodeset", readings=True, case_types=village,
            ),
            refused(
                "app", tabbed(tab(0), tab(1, has_nodeset=True, nodeset="'a scalar'")),
                "schema:DetailTab.nodeset", f"{long_}/tabs/1/nodeset", readings=True, case_types=village,
            ),
            # Rows of a type the catalog does not declare are Nova's reader's to decide.
            unsettled(
                "app",
                tabbed(tab(0), tab(1, has_nodeset=True, nodeset="instance('casedb')/casedb/case[@case_type = 'other']")),
                "schema:DetailTab.nodeset", f"{long_}/tabs/1/nodeset", readings=True, case_types=village,
            ),
            refused(
                "app",
                tabbed(tab(0), tab(1, has_nodeset=True, nodeset_case_type="visit", nodeset_filter="outcome = (")),
                "schema:DetailTab.nodeset_filter", f"{long_}/tabs/1/nodeset_filter", readings=True, case_types=village,
            ),
            accepted(
                "app",
                tabbed(tab(0), tab(1, has_nodeset=True, nodeset_case_type="visit", nodeset_filter="outcome = 'seen'")),
                "schema:DetailTab.nodeset_filter", f"{long_}/tabs/1/nodeset_filter", readings=True, case_types=village,
            ),
        ),
        "menus-and-case-lists/form-context-expression-outside-its-case-scope": (
            refused(
                "app", details(_detail_module(short=lined("concat("))), "schema:Detail.persistent_case_context_xml",
                f"{short}/persistent_case_context_xml", readings=True, case_types=village,
            ),
            accepted(
                "app", details(_detail_module(short=lined("village"))), "schema:Detail.persistent_case_context_xml",
                f"{short}/persistent_case_context_xml", readings=True, case_types=village,
            ),
            # Beside a tile that persists, the line is read by nothing.
            accepted(
                "app",
                details(_detail_module(short={**lined("concat("), **tile, "persist_tile_on_forms": True})),
                "schema:Detail.persistent_case_context_xml", f"{short}/persistent_case_context_xml",
                readings=True, case_types=village,
            ),
            unsettled(
                "app", details(_detail_module(short=lined("region"))), "schema:Detail.persistent_case_context_xml",
                f"{short}/persistent_case_context_xml", readings=True, case_types=village,
            ),
        ),
        "menus-and-case-lists/form-context-without-a-compatible-case-tile": (
            refused(
                "app", details(_detail_module(short={"persistent_case_tile_from_module": "src"})),
                "schema:Detail.persistent_case_tile_from_module", f"{short}/persistent_case_tile_from_module",
            ),
            accepted(
                "app",
                details(
                    _detail_module(short={"persistent_case_tile_from_module": "src"}),
                    _detail_module(unique_id="src", short=tile),
                ),
                "schema:Detail.persistent_case_tile_from_module", f"{short}/persistent_case_tile_from_module",
            ),
            # Another case type's tile is no context for this list's case.
            refused(
                "app",
                details(
                    _detail_module(short={"persistent_case_tile_from_module": "src"}),
                    _detail_module(unique_id="src", case_type="household", short=tile),
                ),
                "schema:Detail.persistent_case_tile_from_module", f"{short}/persistent_case_tile_from_module",
            ),
            refused("app", details(_detail_module(short={"pull_down_tile": True})), "schema:Detail.pull_down_tile", f"{short}/pull_down_tile"),
            accepted(
                "app", details(_detail_module(short={**tile, "persist_tile_on_forms": True, "pull_down_tile": True})),
                "schema:Detail.pull_down_tile", f"{short}/pull_down_tile",
            ),
        ),
        "menus-and-case-lists/two-different-values-for-the-same-form-context": (
            refused(
                "app", details(_detail_module(short=lined("village"), long=lined("visits"))),
                "schema:Detail.persistent_case_context_xml", f"{long_}/persistent_case_context_xml",
            ),
            refused(
                "app", details(_detail_module(short=lined("village"), long=lined("visits"))),
                "schema:Detail.persist_case_context", f"{long_}/persist_case_context",
            ),
            # The case list's own line is the one Nova reads.
            accepted(
                "app", details(_detail_module(short=lined("village"), long=lined("visits"))),
                "schema:Detail.persistent_case_context_xml", f"{short}/persistent_case_context_xml",
            ),
            accepted(
                "app", details(_detail_module(short=lined("village"), long=lined("village"))),
                "schema:Detail.persistent_case_context_xml", f"{long_}/persistent_case_context_xml",
            ),
        ),
        "menus-and-case-lists/custom-tile-cells-covering-the-same-square": (
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(3, 0, 6)), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
            # Each of the two cells is in the class, and so is the tile itself.
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(3, 0, 6)), short=tile),
                "schema:DetailColumn.width",
                f"{short}/columns/0/width",
            ),
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", **cell(6, 0, 6)), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
            # A third cell clear of the two is not in it.
            accepted(
                "app",
                columns_app(
                    _column(**cell(0, 0, 12)), _column("notes", **cell(3, 0, 6)), _column("dob", **cell(0, 1, 6)),
                    short=tile,
                ),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/2/grid_y",
            ),
            # A list that is no custom tile lays nothing out, and a filter column writes no field.
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(3, 0, 6))),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", "filter", **cell(3, 0, 6)), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/0/grid_x",
            ),
            # On the case detail two tabs lay their cells out apart; one tab's two cells on one square overlap.
            accepted(
                "app",
                columns_app(
                    _column(**cell(0, 0, 12)), _column("notes", **cell(0, 0, 12)),
                    where="long",
                    long={**tile, "tabs": [{"doc_type": "DetailTab", "starting_index": 0}, {"doc_type": "DetailTab", "starting_index": 1}]},
                ),
                "schema:DetailColumn.grid_x",
                f"{long_}/columns/1/grid_x",
            ),
            refused(
                "app",
                columns_app(
                    _column(**cell(0, 0, 12)), _column("notes", **cell(0, 0, 12)),
                    where="long",
                    long={**tile, "tabs": [{"doc_type": "DetailTab", "starting_index": 0}]},
                ),
                "schema:DetailColumn.grid_x",
                f"{long_}/columns/1/grid_x",
            ),
        ),
        "menus-and-case-lists/detail-tab-child-type-no-form-of-its-menu-s-case-type-adds": (
            refused(
                "app",
                tabbed(tab(0, has_nodeset=True, nodeset_case_type="visit")),
                "schema:DetailTab.nodeset_case_type",
                f"{long_}/tabs/0/nodeset_case_type",
            ),
            # A basic form of a patient menu that adds visits: HQ's page offers the type.
            accepted(
                "app",
                _app([
                    _detail_module(
                        long_columns=[_column(), _column("village"), _column("visits")],
                        long={"tabs": [tab(0, has_nodeset=True, nodeset_case_type="visit")]},
                        forms=[{
                            "doc_type": "Form",
                            "actions": {"subcases": [{"case_type": "visit", "close_condition": {"type": "never"}}]},
                        }],
                    )
                ]),
                "schema:DetailTab.nodeset_case_type",
                f"{long_}/tabs/0/nodeset_case_type",
            ),
            # A subcase the form also closes is not offered.
            refused(
                "app",
                _app([
                    _detail_module(
                        long_columns=[_column(), _column("village"), _column("visits")],
                        long={"tabs": [tab(0, has_nodeset=True, nodeset_case_type="visit")]},
                        forms=[{
                            "doc_type": "Form",
                            "actions": {"subcases": [{"case_type": "visit", "close_condition": {"type": "always"}}]},
                        }],
                    )
                ]),
                "schema:DetailTab.nodeset_case_type",
                f"{long_}/tabs/0/nodeset_case_type",
            ),
            # A tab that lists no records reads no child type.
            accepted(
                "app",
                tabbed(tab(0, has_nodeset=False, nodeset_case_type="visit")),
                "schema:DetailTab.nodeset_case_type",
                f"{long_}/tabs/0/nodeset_case_type",
            ),
        ),
        "menus-and-case-lists/case-tile-group-header-covers-all-cells": (
            refused(
                "app",
                columns_app(_column(grid_x=0, grid_y=0, width=12, height=1), short={
                    "case_tile_template": "custom",
                    "case_tile_group": {"index_identifier": "my-group", "header_rows": 2},
                }),
                "schema:Detail.case_tile_group",
                f"{short}/case_tile_group",
            ),
            accepted(
                "app",
                columns_app(
                    _column(grid_x=0, grid_y=0, width=12, height=1),
                    _column("notes", grid_x=0, grid_y=1, width=12, height=1),
                    short={
                        "case_tile_template": "custom",
                        "case_tile_group": {"index_identifier": "my-group", "header_rows": 1},
                    },
                ),
                "schema:Detail.case_tile_group",
                f"{short}/case_tile_group",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/case-tile-group-header-rows-outside-core-integer": tuple(
            make("app", columns_app(_column(grid_x=0, grid_y=0, width=12, height=1), short={
                "case_tile_template": "custom",
                "case_tile_group": {"index_identifier": "parent", "header_rows": count},
            }), "schema:CaseTileGroupConfig.header_rows", f"{short}/case_tile_group/header_rows")
            for make, count in ((refused, 2_147_483_648), (refused, -2_147_483_649),
                                (accepted, 2_147_483_647), (accepted, -2_147_483_648), (accepted, 0))
        ),
        "menus-and-case-lists/custom-tile-cell-outside-the-grid": (
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", **cell(8, 0, 6)), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", **cell(-1, 0, 6)), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", **cell(6, 0, 0)), short=tile),
                "schema:DetailColumn.width",
                f"{short}/columns/1/width",
            ),
            refused(
                "app",
                columns_app(_column(**cell(0, -1, 6)), _column("notes", **cell(6, 0, 6)), where="long", long=tile),
                "schema:DetailColumn.grid_y",
                f"{long_}/columns/0/grid_y",
            ),
            # A cell that ends on the twelfth column is inside; one past the twelfth row is the other class.
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", **cell(6, 0, 6)), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", **cell(6, 12, 6)), short=tile),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/1/grid_y",
            ),
            # A list that is no custom tile lays nothing out, and a filter column writes no field.
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", **cell(8, 0, 6))),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 6)), _column("notes", "filter", **cell(8, 0, 6)), short=tile),
                "schema:DetailColumn.grid_x",
                f"{short}/columns/1/grid_x",
            ),
        ),
        "menus-and-case-lists/custom-tile-cell-below-the-rows-hq-s-page-offers": (
            # Two columns: HQ's page offers six rows and its save moves a cell ending on the seventh.
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(0, 6, 12)), short=tile),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/1/grid_y",
            ),
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(0, 4, 12, 3)), short=tile),
                "schema:DetailColumn.height",
                f"{short}/columns/1/height",
            ),
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(0, 12, 12)), short=tile),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/1/grid_y",
            ),
            # Eight columns offer eight rows; a filter column is none of them.
            refused(
                "app",
                columns_app(
                    *stacked(7), _column("notes", **cell(0, 8, 12)), _column("rank", "filter"), short=tile,
                ),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/7/grid_y",
            ),
            accepted(
                "app",
                columns_app(*stacked(7), _column("notes", **cell(0, 7, 12)), short=tile),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/7/grid_y",
            ),
            # On the case detail, a tab is a column of the page: six fields and two tabs keep the eighth row.
            accepted(
                "app",
                columns_app(
                    *stacked(5), _column("notes", **cell(0, 7, 12)), where="long",
                    long={**tile, "tabs": [tab(0), tab(3)]},
                ),
                "schema:DetailColumn.grid_y",
                f"{long_}/columns/5/grid_y",
            ),
            refused(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(0, 6, 12)), where="long", long=tile),
                "schema:DetailColumn.grid_y",
                f"{long_}/columns/1/grid_y",
            ),
            # Thirteen columns offer thirteen rows: a cell ending on the thirteenth is the HELD class of a tile taller
            # than twelve rows, on the case list and, eleven fields and two tabs, on the case detail.
            accepted(
                "app",
                columns_app(*stacked(12), _column("notes", **cell(0, 12, 12)), short=tile),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/12/grid_y",
            ),
            accepted(
                "app",
                columns_app(
                    *stacked(10), _column("notes", **cell(0, 11, 12, 2)), where="long",
                    long={**tile, "tabs": [tab(0), tab(5)]},
                ),
                "schema:DetailColumn.height",
                f"{long_}/columns/10/height",
            ),
            # The sixth row is inside, and a list that is no custom tile lays nothing out.
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(0, 5, 12)), short=tile),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/1/grid_y",
            ),
            accepted(
                "app",
                columns_app(_column(**cell(0, 0, 12)), _column("notes", **cell(0, 6, 12))),
                "schema:DetailColumn.grid_y",
                f"{short}/columns/1/grid_y",
            ),
        ),
        "menus-and-case-lists/horizontal-align-null-on-a-placed-custom-tile-column": (
            refused(
                "app",
                columns_app(_column(grid_x=0, grid_y=0, horizontal_align=None), short=tile),
                "schema:Detail.case_tile_template",
                f"{short}/case_tile_template",
            ),
            accepted(
                "app",
                columns_app(_column(grid_x=0, grid_y=0, horizontal_align="left"), short=tile),
                "schema:Detail.case_tile_template",
                f"{short}/case_tile_template",
            ),
        ),
        "menus-and-case-lists/detail-case-tile-template-person-simple": (
            refused(
                "app",
                columns_app(short={"case_tile_template": "person_simple"}),
                "schema:Detail.case_tile_template",
                f"{short}/case_tile_template",
            ),
            accepted(
                "app",
                columns_app(long={"case_tile_template": "person_simple"}),
                "schema:Detail.case_tile_template",
                f"{long_}/case_tile_template",
            ),
        ),
        "menus-and-case-lists/long-detail-non-custom-tile": (
            refused(
                "app",
                columns_app(long={"case_tile_template": "person_simple"}),
                "schema:Detail.case_tile_template",
                f"{long_}/case_tile_template",
            ),
            accepted(
                "app",
                columns_app(long={"case_tile_template": "custom"}),
                "schema:Detail.case_tile_template",
                f"{long_}/case_tile_template",
            ),
        ),
        "menus-and-case-lists/sort-calculation-without-a-typed-value": (
            order_shape(refused, "sort_calculation", sort_calculation="*", readings=True),
            order_shape(refused, "sort_calculation", sort_calculation="sleep(0, *)"),
            order_shape(unsettled, "sort_calculation", sort_calculation="sleep(0, unknown())"),
            order_shape(accepted, "sort_calculation", sort_calculation="sleep(0, @case_id)"),
            order_shape(accepted, "sort_calculation", sort_calculation="random()"),
            order_shape(accepted, "sort_calculation", sort_calculation="uuid()"),
            order_shape(accepted, "sort_calculation", sort_calculation="uuid(12)"),
            order_shape(accepted, "sort_calculation", readings=True),
            order_shape(accepted, "sort_calculation", sort_calculation="'north'", readings=True),
            order_shape(accepted, "sort_calculation", sort_calculation="visits * 2", readings=True,
                        case_types={"patient": {"visits": "int"}}),
            # Nova's publish writes a sort element with no ``doc_type``; the observation reads its calculation all
            # the same.
            order_shape(accepted, "sort_calculation", sort_calculation="village", doc_type=None, readings=True),
        ),
        "menus-and-case-lists/distance-sort-without-a-location-field": (
            order_shape(refused, "type", type="distance"),
            order_shape(accepted, "type", field="gps", type="distance"),
            order_shape(accepted, "type", type="int"),
        ),
        "menus-and-case-lists/distance-on-a-calculation-without-coordinates": (
            distance_shape(accepted, "'pending'", later={"type": "plain"}),
            distance_shape(refused, "'pending'", sort_type="plain", later={"type": "distance"}),
            distance_shape(refused, "'pending'", later={"type": "plain", "field": "'pending'"}),
            distance_shape(accepted, "'pending'", sort_type="plain", later={"type": "distance", "field": "'pending'"}),
            distance_shape(refused, "if(case_name = 'Ada', '1 2', 'pending')"),
            distance_shape(refused, "if(case_name = 'Ada', 2, case_name = 'Bo')"),
            distance_shape(refused, "count(*)"),
            distance_shape(refused, "if(case_name = 'Ada', 2, 'pending') + 1"),
            distance_shape(refused, "concat('pending', ' 2')"),
            distance_shape(accepted, "if(case_name = 'Ada', '1 2', '')"),
            distance_shape(accepted, "'0x1p2  -9e3 0 5'"),
            distance_shape(accepted, "if(true(), '1 2', 'pending')"),
            distance_shape(accepted, "if(case_name = 'Ada', '1 2', if(case_name = 'Ada', 'pending', ''))"),
            distance_shape(accepted, "'pending'", sort_type="plain"),
            distance_shape(accepted, "'pending'", field="_cc_calculated_1"),
            distance_shape(accepted, "gps"),
            distance_shape(unsettled, "unrecognized(gps)"),
            distance_shape(unsettled, "unrecognized(gps) + 1"),
        ),
        "menus-and-case-lists/distance-on-a-translated-calculated-field": (
            order_shape(refused, "type", _column("gps", "translatable-enum", useXpathExpression=True),
                        field="_cc_calculated_0", type="distance"),
            order_shape(accepted, "type", _column("gps", "translatable-enum"),
                        field="gps", type="distance"),
            order_shape(accepted, "type", _column("gps"), _column("gps", "translatable-enum", useXpathExpression=True),
                        field="_cc_calculated_1", type="distance"),
        ),
        "menus-and-case-lists/field-and-a-differing-sort-calculation-on-any-other-column": (
            refused(
                "app",
                columns_app(
                    _column("dob"),
                    short={"sort_elements": [{"doc_type": "SortElement", "field": "dob", "sort_calculation": "x"}]},
                ),
                "schema:SortElement.sort_calculation",
                f"{short}/sort_elements/0/sort_calculation",
            ),
            accepted(
                "app",
                columns_app(
                    _column("dob", "date"),
                    short={"sort_elements": [{"doc_type": "SortElement", "field": "dob", "sort_calculation": "x"}]},
                ),
                "schema:SortElement.sort_calculation",
                f"{short}/sort_elements/0/sort_calculation",
            ),
            # A calculated column's sort field, which HQ attaches to the column at its index: its own expression
            # is the HELD class beside this one, and another expression is this one.
            accepted(
                "app",
                columns_app(
                    _column("x + 1", useXpathExpression=True),
                    short={
                        "sort_elements": [
                            {"doc_type": "SortElement", "field": "_cc_calculated_0", "sort_calculation": "x + 1"}
                        ]
                    },
                ),
                "schema:SortElement.sort_calculation",
                f"{short}/sort_elements/0/sort_calculation",
            ),
            refused(
                "app",
                columns_app(
                    _column("x + 1", useXpathExpression=True),
                    short={
                        "sort_elements": [
                            {"doc_type": "SortElement", "field": "_cc_calculated_0", "sort_calculation": "x + 2"}
                        ]
                    },
                ),
                "schema:SortElement.sort_calculation",
                f"{short}/sort_elements/0/sort_calculation",
            ),
        ),
        "menus-and-case-lists/short-columns-empty-on-a-module-another-module-s-active-parent": (
            refused(
                "app",
                details(
                    _detail_module(long_columns=[_column()], unique_id="a"),
                    _module(unique_id="b", parent_select={"active": True, "module_id": "a"}),
                ),
                "schema:Detail.columns",
                f"{long_}/columns",
            ),
            accepted(
                "app",
                details(
                    _detail_module([_column()], unique_id="a"),
                    _module(unique_id="b", parent_select={"active": True, "module_id": "a"}),
                ),
                "schema:Detail.columns",
                f"{short}/columns",
            ),
        ),
        "menus-and-case-lists/case-list-form-on-a-child-put-in-root-module-whose-parent-s-case": (
            refused(
                "app",
                _app(
                    [
                        plain(case_list_form={"form_id": "r"}),
                        plain(unique_id="c", root_module_id="p", put_in_root=True, case_list_form={"form_id": "r"}),
                    ]
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app",
                _app(
                    [
                        plain(case_list_form={"form_id": "r"}),
                        plain(unique_id="c", root_module_id="p", put_in_root=True, case_list_form={"form_id": "s"}),
                    ]
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/case-list-form-on-a-module-whose-forms-do-not-all-require-a-case": (
            refused(
                "app",
                _app([plain(forms=[_form_json("none")], case_list_form={"form_id": "r"})]),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app",
                _app([plain(forms=[_form_json("case")], case_list_form={"form_id": "r"})]),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/case-list-form-on-a-put-in-root-module-whose-case-list-is-a-tile": (
            refused(
                "app",
                columns_app(
                    put_in_root=True, case_list_form={"form_id": "r"}, short={"case_tile_template": "custom"}
                ),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app",
                columns_app(case_list_form={"form_id": "r"}, short={"case_tile_template": "person_simple"}),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app",
                columns_app(
                    put_in_root=True, case_list_form={"form_id": "r"}, short={"case_tile_template": "person_simple"}
                ),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
            refused(
                "app",
                columns_app(
                    put_in_root=True, case_list_form={"form_id": "r"}, short={"case_tile_template": "icon_text_grid"}
                ),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/case-list-form-return-search-needs-the-created-case": (
            refused(
                "app",
                _conditional_registration_app(CONDITIONAL_REGISTER),
                "schema:Module.case_list_form",
                "/modules/0/case_list_form",
            ),
            accepted(
                "app",
                _conditional_registration_app(ALWAYS),
                "schema:Module.case_list_form",
                "/modules/0/case_list_form",
            ),
        ),
        "menus-and-case-lists/case-list-form-post-form-workflow-default-on-a-multi-select-host": (
            refused(
                "app",
                columns_app(case_list_form={"form_id": "r", "post_form_workflow": "default"}, short=multi["short"]),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
            ),
            accepted(
                "app",
                columns_app(case_list_form={"form_id": "r", "post_form_workflow": "case_list"}, short=multi["short"]),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
            ),
            accepted(
                "app",
                columns_app(case_list_form={"form_id": "r", "post_form_workflow": "default"}),
                "schema:CaseListForm.form_id",
                "/modules/0/case_list_form/form_id",
            ),
        ),
        "menus-and-case-lists/put-in-root-session-endpoint-id-or-inline-search-or-an-end-of": (
            # Each of the three things HQ's build refuses beside put_in_root; then an end-of-form return to it, which
            # is the form's own class (forms-and-case-writes/post-form-workflow-hq-s-build-refuses-module-in-a-put-
            # in-root, the bar's), and the starter shape.
            refused(
                "app",
                _app([plain(put_in_root=True, session_endpoint_id="visit")]),
                "schema:Module.put_in_root",
                "/modules/0/put_in_root",
            ),
            refused(
                "app",
                _app(
                    [
                        plain(
                            put_in_root=True,
                            search_config={
                                "properties": [{"name": "name"}],
                                "inline_search": True,
                                "auto_launch": True,
                            },
                        )
                    ]
                ),
                "schema:Module.put_in_root",
                "/modules/0/put_in_root",
            ),
            refused(
                "app",
                _app(
                    [
                        plain(put_in_root=True),
                        plain(
                            unique_id="o",
                            forms=[
                                {
                                    **_form_json("case"),
                                    "post_form_workflow": "form",
                                    "form_links": [{"xpath": "", "module_unique_id": "p"}],
                                }
                            ],
                        ),
                    ]
                ),
                "schema:Module.put_in_root",
                "/modules/0/put_in_root",
            ),
            accepted(
                "app",
                _app([plain(put_in_root=True, forms=[{**_form_json("case"), "post_form_workflow": "module"}])]),
                "schema:Module.put_in_root",
                "/modules/0/put_in_root",
            ),
            accepted(
                "app",
                _app(
                    [
                        plain(put_in_root=True),
                        plain(
                            unique_id="c",
                            root_module_id="p",
                            forms=[{**_form_json("case"), "post_form_workflow": "parent_module"}],
                        ),
                    ]
                ),
                "schema:Module.put_in_root",
                "/modules/0/put_in_root",
            ),
            accepted(
                "app",
                _app(
                    [
                        plain(
                            put_in_root=True,
                            forms=[_form_json("none"), {**_form_json("case"), "post_form_workflow": "default"}],
                        ),
                        plain(
                            unique_id="o",
                            forms=[
                                {
                                    **_form_json("case"),
                                    "post_form_workflow": "form",
                                    "form_links": [
                                        {"xpath": "", "form_id": "f", "form_module_id": "p", "module_unique_id": "p"}
                                    ],
                                }
                            ],
                        ),
                    ]
                ),
                "schema:Module.put_in_root",
                "/modules/0/put_in_root",
            ),
        ),
        "menus-and-case-lists/case-list-session-endpoint-id-on-a-put-in-root-module": (
            refused(
                "app",
                _app([plain(put_in_root=True, case_list_session_endpoint_id="clients")]),
                "schema:Module.case_list_session_endpoint_id",
                "/modules/0/case_list_session_endpoint_id",
            ),
            accepted(
                "app",
                _app([plain(put_in_root=False, case_list_session_endpoint_id="clients")]),
                "schema:Module.case_list_session_endpoint_id",
                "/modules/0/case_list_session_endpoint_id",
            ),
            # The endpoint HQ builds through the first menu, one through its own menu, a form's, and one through a
            # menu id a put_in_root module shares with its parent.
            refused("suite", CASE_LIST_ENDPOINTS, "parser:EndpointParser/endpoint@id", "endpoint[1]/@id"),
            accepted("suite", CASE_LIST_ENDPOINTS, "parser:EndpointParser/endpoint@id", "endpoint[2]/@id"),
            accepted("suite", CASE_LIST_ENDPOINTS, "parser:EndpointParser/endpoint@id", "endpoint[3]/@id"),
            unsettled("suite", CASE_LIST_ENDPOINTS, "parser:EndpointParser/endpoint@id", "endpoint[4]/@id"),
            accepted("suite", CASE_LIST_ENDPOINTS, "parser:EntryParser/command@id", "entry[1]/command[1]/@id"),
        ),
        "menus-and-case-lists/form-filter-reading-the-case-on-a-screen-that-chooses-no-case-first": (
            # A put_in_root module's follow-up form lists on its parent's screen, beside a registration form there.
            refused(
                "app",
                _app(
                    [
                        plain(forms=[_form_json("none")]),
                        plain(
                            unique_id="c",
                            root_module_id="p",
                            put_in_root=True,
                            forms=[{**_form_json("case"), "form_filter": "#case/status = 'open'"}],
                        ),
                    ]
                ),
                "schema:Form.form_filter",
                "/modules/1/forms/0/form_filter",
            ),
            accepted(
                "app",
                _app(
                    [
                        plain(forms=[_form_json("case")]),
                        plain(
                            unique_id="c",
                            root_module_id="p",
                            put_in_root=True,
                            forms=[{**_form_json("case"), "form_filter": "#case/status = 'open'"}],
                        ),
                    ]
                ),
                "schema:Form.form_filter",
                "/modules/1/forms/0/form_filter",
            ),
        ),
        "menus-and-case-lists/any-module-under-a-training-menu": (
            refused(
                "app",
                _app([plain(is_training_module=True), plain(unique_id="c", root_module_id="p")]),
                "schema:Module.root_module_id",
                "/modules/1/root_module_id",
            ),
            accepted(
                "app",
                _app([plain(), plain(unique_id="c", root_module_id="p")]),
                "schema:Module.root_module_id",
                "/modules/1/root_module_id",
            ),
        ),
        "menus-and-case-lists/any-other-module-under-a-shadow-menu": (
            refused(
                "app",
                _app([plain(doc_type="ShadowModule"), plain(unique_id="c", root_module_id="p")]),
                "schema:Module.root_module_id",
                "/modules/1/root_module_id",
            ),
            accepted(
                "app",
                _app([plain(), plain(unique_id="c", root_module_id="p")]),
                "schema:Module.root_module_id",
                "/modules/1/root_module_id",
            ),
            unsettled(
                "app",
                _app(
                    [plain(doc_type="ShadowModule"), plain(doc_type="ShadowModule", unique_id="c", root_module_id="p")]
                ),
                "schema:ShadowModule.root_module_id",
                "/modules/1/root_module_id",
            ),
        ),
        "menus-and-case-lists/child-menu-deeper-than-one-tier-grandchild": (
            refused(
                "app",
                _app([plain(), plain(unique_id="c", root_module_id="p"), plain(unique_id="g", root_module_id="c")]),
                "schema:Module.root_module_id",
                "/modules/2/root_module_id",
            ),
            accepted(
                "app",
                _app([plain(), plain(unique_id="c", root_module_id="p"), plain(unique_id="g", root_module_id="c")]),
                "schema:Module.root_module_id",
                "/modules/1/root_module_id",
            ),
        ),
        "menus-and-case-lists/module-with-is-training-module-true-training-menu-root-training": (
            refused(
                "app",
                _app([plain(is_training_module=True)]),
                "schema:Module.is_training_module",
                "/modules/0/is_training_module",
            ),
            unsettled("suite", MENUS, "parser:MenuParser/menu@root", "menu[2]/@root"),
        ),
        # HQ's defaults make no use at all. The same nonempty value in the unused
        # referral pair must not be mistaken for a customization of a case screen.
        **{
            f"menus-and-case-lists/{entry}": (
                refused("app", _app([_detail_module(short={key: value})]), f"schema:Detail.{key}",
                        f"/modules/0/case_details/short/{key}"),
                accepted("app", _app([_detail_module(short={key: default})]), f"schema:Detail.{key}",
                         f"/modules/0/case_details/short/{key}", uses=0),
                unsettled("app", _app([_module(ref_details={"short": {key: value}})]), f"schema:Detail.{key}",
                          f"/modules/0/ref_details/short/{key}"),
            )
            for entry, key, value, default in (
                ("detail-custom-xml-non-empty", "custom_xml", "<grid/>", None),
                ("detail-custom-variables-dict-non-empty", "custom_variables_dict", {"today": "today()"}, {}),
            )
        },
        "menus-and-case-lists/custom-assertions-module-non-empty": (
            refused(
                "app",
                _app([plain(custom_assertions=[{"doc_type": "CustomAssertion", "test": "true()"}])]),
                "schema:Module.custom_assertions",
                "/modules/0/custom_assertions",
            ),
            accepted(
                "app",
                _app(
                    [
                        plain(
                            forms=[
                                {
                                    **_form_json(),
                                    "custom_assertions": [{"doc_type": "CustomAssertion", "test": "true()"}],
                                }
                            ]
                        )
                    ]
                ),
                "schema:CustomAssertion.test",
                "/modules/0/forms/0/custom_assertions/0/test",
            ),
        ),
        "menus-and-case-lists/parent-select-module-id-naming-a-multi-select-module-or-an": (
            refused(
                "app",
                details(
                    _detail_module(unique_id="a", **multi),
                    _module(unique_id="b", parent_select={"active": True, "module_id": "a"}),
                ),
                "schema:ParentSelect.module_id",
                "/modules/1/parent_select/module_id",
            ),
            accepted(
                "app",
                details(
                    _detail_module(unique_id="a"),
                    _module(unique_id="b", parent_select={"active": True, "module_id": "a"}),
                ),
                "schema:ParentSelect.module_id",
                "/modules/1/parent_select/module_id",
            ),
        ),
        "menus-and-case-lists/parent-select-naming-a-survey-module-on-a-child-that-shows-its": (
            refused(
                "app",
                _app(
                    [
                        plain(unique_id="a", case_type=""),
                        plain(
                            unique_id="b",
                            case_list={"doc_type": "CaseList", "show": True},
                            parent_select={"active": True, "module_id": "a"},
                        ),
                    ]
                ),
                "schema:ParentSelect.module_id",
                "/modules/1/parent_select/module_id",
            ),
            accepted(
                "app",
                _app(
                    [
                        plain(unique_id="a"),
                        plain(
                            unique_id="b",
                            case_list={"doc_type": "CaseList", "show": True},
                            parent_select={"active": True, "module_id": "a"},
                        ),
                    ]
                ),
                "schema:ParentSelect.module_id",
                "/modules/1/parent_select/module_id",
            ),
        ),
        "menus-and-case-lists/detail-max-select-value-of-0-or-below-1-on-a-multi-select-basic": (
            refused(
                "app",
                columns_app(short={"multi_select": True, "max_select_value": 0}),
                "schema:Detail.max_select_value",
                f"{short}/max_select_value",
            ),
            accepted(
                "app",
                columns_app(short={"multi_select": True, "max_select_value": 5}),
                "schema:Detail.max_select_value",
                f"{short}/max_select_value",
            ),
            # Null is HQ's model's None, which Core reads as 100; no number is a value HQ's model refuses as it wraps
            # the app, which Nova's reader leaves unclaimed.
            accepted(
                "app",
                columns_app(short={"multi_select": True, "max_select_value": None}),
                "schema:Detail.max_select_value",
                f"{short}/max_select_value",
            ),
            unsettled(
                "app",
                columns_app(short={"multi_select": True, "max_select_value": True}),
                "schema:Detail.max_select_value",
                f"{short}/max_select_value",
            ),
            refused("suite", MENUS, "parser:SessionDatumParser/instance-datum@max-select-value", "/@max-select-value"),
        ),
        "menus-and-case-lists/detail-filter-failing-etree-xpath-dummy-filter": (
            refused(
                "app",
                columns_app(short={"filter": "1 +"}, doc_type="AdvancedModule"),
                "schema:Detail.filter",
                f"{short}/filter",
                readings=True,
            ),
            accepted(
                "app",
                columns_app(short={"filter": "dob > 1"}, doc_type="AdvancedModule"),
                "schema:Detail.filter",
                f"{short}/filter",
                readings=True,
            ),
        ),
        "menus-and-case-lists/type-index-cache-and-index-order-2": (
            refused(
                "app",
                columns_app(
                    _column("dob"),
                    short={"sort_elements": [{"doc_type": "SortElement", "field": "dob", "type": "index"}]},
                ),
                "schema:SortElement.type",
                f"{short}/sort_elements/0/type",
            ),
            accepted(
                "app",
                columns_app(
                    _column("dob"),
                    short={"sort_elements": [{"doc_type": "SortElement", "field": "dob", "type": "string"}]},
                ),
                "schema:SortElement.type",
                f"{short}/sort_elements/0/type",
            ),
        ),
        # Expressions and data
        "expressions-and-data/results-read-in-form-expressions-reached-through-a-search-that": (
            refused("suite", SEARCH_SUITE, "instance-scheme:results", "entry[1]/instance[1]/@id"),
            accepted("suite", SEARCH_SUITE, "instance-scheme:results", "entry[2]/instance[1]/@id"),
            # A form's read, with no suite beside it that says how an entry opens the form; a menu's display
            # condition is evaluated outside a form.
            unsettled("form", read_in_form("results", "jr://instance/remote/results"), *read_at, readings=True),
            accepted("app", read_in_slot("count(instance('results')/results/case) > 0"), *module_read, readings=True),
        ),
        "expressions-and-data/search-input-read-in-form-expressions-reached-through-a-search": (
            refused("suite", INPUTS_SUITE, "instance-scheme:search-input", "entry[1]/instance[1]/@id"),
            accepted("suite", INPUTS_SUITE, "instance-scheme:search-input", "entry[2]/instance[1]/@id"),
            unsettled(
                "form",
                read_in_form("search-input:results", "jr://instance/search-input/results"),
                *input_at,
                readings=True,
            ),
            accepted("app", read_in_slot(f"count({search_input}) > 0"), *module_input, readings=True),
        ),
        "expressions-and-data/commtrack-locations-hierarchical": (
            refused("suite", LOCATIONS_SUITE, "instance-scheme:commtrack", "entry[1]/instance[1]/@id"),
            accepted("suite", LOCATIONS_SUITE, "instance-scheme:locations", "entry[2]/instance[1]/@id"),
            unsettled("suite", LOCATIONS_SUITE, "instance-scheme:locations", "entry[3]/instance[1]/@id"),
            # A form's read of the instance it declares, by the declaration's source.
            refused("form", read_in_form("locations", "jr://fixture/commtrack:locations"), *places_at, readings=True),
            accepted("form", read_in_form("locations", "jr://fixture/locations"), *places_at, readings=True),
            # A slot's read, whose source HQ's build chooses by the project space's flag.
            accepted(
                "app",
                read_in_slot("count(instance('locations')/locations/location) > 0"),
                "instance-scheme:locations",
                "/modules/0/module_filter",
                readings=True,
                configurations=(PLAIN,),
            ),
        ),
        "expressions-and-data/legacy-search-input-read-after-the-query-in-the-results-detail": (
            refused("suite", INPUTS_SUITE, "instance-scheme:search-input", "entry[3]/instance[1]/@id"),
            accepted("suite", INPUTS_SUITE, "instance-scheme:search-input", "remote-request[1]/instance[1]/@id"),
            # A case list column's read of the legacy instance, after the query; a display condition's is a menu's.
            refused(
                "app",
                _app([_detail_module(columns=[_column(f"count({legacy_input})", useXpathExpression=True)])]),
                "instance-scheme:search-input",
                "/modules/0/case_details/short/columns/0/field",
                readings=True,
            ),
            accepted("app", read_in_slot(f"count({legacy_input}) > 0"), *module_input, readings=True),
        ),
        # On a menu whose own search runs on its own screen, the case list's filter, the search button's condition
        # and the form context line read the answers before a search loads them; a column and a detail tab's
        # nodeset filter are in the search results detail, and a menu that offers no search or an inline one is
        # not the walked circumstance.
        "expressions-and-data/search-input-results-read-before-a-search-loads-it": (
            refused(
                "app", _app([_detail_module(short={"filter": f"village = {search_input}[@name = 'village']"},
                                            search_config=searched)]),
                "instance-scheme:search-input", f"{short}/filter", readings=True,
            ),
            refused(
                "app", _app([_detail_module(search_config={
                    **searched, "search_button_display_condition": f"count({search_input}) = 0",
                })]),
                "instance-scheme:search-input", f"{config}/search_button_display_condition", readings=True,
            ),
            refused(
                "app", _app([_detail_module(short=lined(f"concat(name, count({search_input}))"),
                                            search_config=searched)]),
                "instance-scheme:search-input", f"{short}/persistent_case_context_xml", readings=True,
            ),
            accepted(
                "app", _app([_detail_module(short={"filter": f"village = {search_input}[@name = 'village']"},
                                            search_config={**searched, "inline_search": True})]),
                "instance-scheme:search-input", f"{short}/filter", readings=True,
            ),
            accepted(
                "app", _app([_detail_module(short={"filter": f"village = {search_input}[@name = 'village']"})]),
                "instance-scheme:search-input", f"{short}/filter", readings=True,
            ),
            accepted(
                "app", _app([_detail_module(columns=[_column(f"count({search_input})", useXpathExpression=True)],
                                            search_config=searched)]),
                "instance-scheme:search-input", f"{short}/columns/0/field", readings=True,
            ),
            accepted(
                "app", _app([_detail_module(
                    long_columns=[_column(), _column("village")], search_config=searched,
                    long={"tabs": [tab(0), tab(1, has_nodeset=True, nodeset_case_type="patient",
                                                nodeset_filter=f"village = {search_input}[@name = 'village']")]},
                )]),
                "instance-scheme:search-input", f"{long_}/tabs/1/nodeset_filter", readings=True,
            ),
            accepted("app", _app([_module(module_filter=f"count({search_input}) = 0", search_config=searched)]),
                     *module_input, readings=True),
            accepted(
                "app", _app([_detail_module(short={"filter": f"count({legacy_input}) = 0"}, search_config=searched)]),
                "instance-scheme:search-input", f"{short}/filter", readings=True,
            ),
            # A suite's declaration of the instance is no read in these slots.
            accepted("suite", INPUTS_SUITE, "instance-scheme:search-input", "entry[1]/instance[1]/@id"),
        ),
        # A menu's display condition and badge are read as the app's menus are listed, before any search.
        "expressions-and-data/search-input-results-read-in-a-menu-s-display-condition-or-badge": (
            refused("app", _app([_module(module_filter=f"count({search_input}) = 0", search_config=searched)]),
                    *module_input, readings=True),
            refused(
                "app", _app([_module(search_config=searched, custom_icons=[
                    {"doc_type": "CustomIcon", "form": "badge", "text": {}, "xpath": f"count({search_input})"},
                ])]),
                "instance-scheme:search-input", "/modules/0/custom_icons/0/xpath", readings=True,
            ),
            accepted("app", read_in_slot(f"count({search_input}) = 0"), *module_input, readings=True),
            accepted(
                "app", _app([_module(module_filter=f"count({search_input}) = 0",
                                     search_config={**searched, "inline_search": True})]),
                *module_input, readings=True,
            ),
            accepted(
                "app", _app([_detail_module(short={"filter": f"village = {search_input}[@name = 'village']"},
                                            search_config=searched)]),
                "instance-scheme:search-input", f"{short}/filter", readings=True,
            ),
            accepted("suite", INPUTS_SUITE, "instance-scheme:search-input", "entry[1]/instance[1]/@id"),
        ),
        "expressions-and-data/a-media-reference-with-no-file-on-a-slot-android-s-install": (
            # With the verification on: a reference whose file the local archive lacks, and one it holds.
            refused(
                "app",
                _media_app(
                    "commcare/not-in-the-archive.png",
                    "CommCareImage",
                    profile={"properties": {"cc-content-valid": "no"}},
                ),
                "schema:Application.multimedia_map",
                "/multimedia_map",
                readings=True,
            ),
            accepted(
                "app",
                _media_app("commcare/held.png", "CommCareImage", profile={"properties": {"cc-content-valid": "no"}}),
                "schema:Application.multimedia_map",
                "/multimedia_map",
                readings=True,
                media=(("commcare/held.png", _png()),),
            ),
            # Without the observation's readings the export does not say; with the verification off nothing is.
            unsettled(
                "app",
                _media_app("commcare/a.png", "CommCareImage", profile={"properties": {"cc-content-valid": "no"}}),
                "schema:Application.multimedia_map",
                "/multimedia_map",
            ),
            accepted(
                "app",
                _media_app("commcare/a.png", "CommCareImage"),
                "schema:Application.multimedia_map",
                "/multimedia_map",
            ),
        ),
        "expressions-and-data/a-media-reference-with-no-file-on-a-slot-a-runtime-draws": (
            # In an app with Web Apps: a label's audio with no entry, and the same audio with its entry.
            refused(
                "app",
                _labelled_media_app("audio", "commcare/q.mp3", mapped=False, cloudcare_enabled=True),
                "schema:Application.multimedia_map",
                "/multimedia_map",
                readings=True,
            ),
            accepted(
                "app",
                _labelled_media_app("audio", "commcare/q.mp3", mapped=True, cloudcare_enabled=True),
                "schema:Application.multimedia_map",
                "/multimedia_map",
                readings=True,
            ),
            # A label's picture with no entry is drawn on Android alone, which no export declares.
            unsettled(
                "app",
                _labelled_media_app("image", "commcare/q.png", mapped=False, cloudcare_enabled=True),
                "schema:Application.multimedia_map",
                "/multimedia_map",
                readings=True,
            ),
            # In an app with Web Apps at a version whose build writes an image column's alternative text: the
            # column's picture with no entry, a broken picture in each cell, and the same picture with its entry.
            refused(
                "app",
                _image_column_app(False, cloudcare_enabled=True, build_spec={"version": "2.57.0"}),
                "schema:Application.multimedia_map",
                "/multimedia_map",
            ),
            accepted(
                "app",
                _image_column_app(True, cloudcare_enabled=True, build_spec={"version": "2.57.0"}),
                "schema:Application.multimedia_map",
                "/multimedia_map",
            ),
            # Below 2.54 the build writes no alternative text, and the cell draws nothing in Web Apps; Android
            # still draws its archive icon, which no export declares.
            unsettled(
                "app",
                _image_column_app(False, cloudcare_enabled=True, build_spec={"version": "2.53.0"}),
                "schema:Application.multimedia_map",
                "/multimedia_map",
            ),
        ),
        "expressions-and-data/image-tiff-heif": _media_shapes(
            "CommCareImage", "media-class:CommCareImage", ("a.tif", TIFF), ("b.png", _png())
        ),
        "expressions-and-data/image-svg": _media_shapes(
            "CommCareImage", "media-class:CommCareImage", ("m.svg", SVG), ("n.png", _png())
        ),
        "expressions-and-data/audio-wav-that-is-not-8-or-16-bit-pcm": _media_shapes(
            "CommCareAudio", "media-class:CommCareAudio", ("c.wav", _wav(3, 32)), ("d.wav", _wav(1, 16))
        ),
        "expressions-and-data/audio-3gp": _media_shapes(
            "CommCareVideo",
            "media-class:CommCareVideo",
            ("e.3gp", _iso(b"3gp4", (b"soun", b"samr"))),
            ("f.3gp", _iso(b"3gp4", (b"vide", b"s263"), (b"soun", b"samr"))),
        ),
        "expressions-and-data/audio-m4a-with-another-brand-isom-mp41-mp42-dash": _media_shapes(
            "CommCareVideo",
            "media-class:CommCareVideo",
            ("g.m4a", _iso(b"isom", (b"soun", b"mp4a"))),
            ("h.m4a", _iso(b"M4A ", (b"soun", b"mp4a"))),
        ),
        "expressions-and-data/video-av1-mov-avi-ogg-theora-h-263-3gp": (
            *_media_shapes(
                "CommCareVideo",
                "media-class:CommCareVideo",
                ("i.mp4", _iso(b"isom", (b"vide", b"av01"))),
                ("j.mp4", _iso(b"isom", (b"vide", b"avc1"))),
            ),
            *_media_shapes("CommCareVideo", "media-class:CommCareVideo", ("k.ogv", OGG_THEORA), ("l.ogg", OGG_VORBIS)),
        ),
    }


# A suite's searches: comparisons whose value sides HQ's comparison reads (proof.observe.manifest.comparison_side).
CSQL_QUERIES = (
    "'dob > \"10:30\"'",  # a time of day is no date
    "'dob > \"2024-01-01\"'",
    "'visits >= 3'",
    "'date_opened > \"\"'",  # '' is no date
    "'date_opened >= today()'",
    "concat('visits > ', /data/n)",  # a value only the run time knows, spliced in unquoted
)
CSQL_SUITE = (
    b'<suite version="1"><remote-request><session><query url="u" storage-instance="results">'
    + b"".join(f'<data key="_xpath_query" ref="{text.replace(chr(34), "&quot;")}"/>'.encode() for text in CSQL_QUERIES)
    + b"</query></session></remote-request></suite>"
)
# Endpoints by id: two share one, the third has its own.
ENDPOINTS = b"""<suite version="1"><endpoint id="visit"><command value="'m0'"/></endpoint>
 <endpoint id="visit"><command value="'m1'"/></endpoint>
 <endpoint id="close"><command value="'m2'"/></endpoint></suite>"""
# Case list endpoints as HQ builds them (``EndpointsHelper._make_session_endpoint``): one through the first menu, the
# frame of a put_in_root module's case list; one through its own menu; a form's; and one through a menu id a
# put_in_root module shares with its parent, which the suite alone does not tell from the parent's own.
CASE_LIST_ENDPOINTS = b"""<suite version="1">
 <menu id="m0"><text><locale id="m0"/></text></menu>
 <menu id="m1"><text><locale id="m1"/></text></menu>
 <menu id="m1"><text><locale id="m2"/></text></menu>
 <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="f"/></text></command></entry>
 <endpoint id="first"><argument id="case_id"/>
  <stack><push><datum id="case_id" value="$case_id"/></push></stack></endpoint>
 <endpoint id="own"><stack><push><command value="'m0'"/></push></stack></endpoint>
 <endpoint id="form"><stack><push><command value="'m0'"/><command value="'m0-f0'"/></push></stack></endpoint>
 <endpoint id="shared"><stack><push><command value="'m1'"/></push></stack></endpoint>
</suite>"""
# Two menus off the menu: an endpoint opens the first, and the second is passed through to its form.
HIDDEN_MENUS = b"""<suite version="1"><menu id="m0" relevant="false()"><text><locale id="m0"/></text></menu>
 <menu id="m1" relevant="false() and true()"><text><locale id="m1"/></text><command id="m1-f0"/></menu>
 <entry><form>http://example.org/f</form><command id="m1-f0"><text><locale id="f"/></text></command></entry>
 <endpoint id="own"><stack><push><command value="'m0'"/></push></stack></endpoint>
 <endpoint id="form"><stack><push><command value="'m1'"/><command value="'m1-f0'"/></push></stack></endpoint>
</suite>"""
# Menus, one under another, and a multi-select datum whose limit is 0.
MENUS = b"""<suite version="1"><menu id="m0"><text><locale id="m0"/></text></menu>
 <menu id="m1" root="m0"><text><locale id="m1"/></text></menu>
 <entry><form>http://example.org/f</form><command id="m1-f0"><text><locale id="f"/></text></command>
  <instance id="casedb" src="jr://instance/casedb"/>
  <session><instance-datum id="selected_cases" nodeset="instance('casedb')/casedb/case" value="./@case_id"
   detail-select="m1_case_short" max-select-value="0"/></session></entry></suite>"""
# The search input instance an entry reads with no search in its session, one whose session searches, the legacy
# bare id in an entry, and the legacy bare id in a search's own request.
# A form link reading places puts the instance on the form's entry, where HQ chooses its source: the
# hierarchical fixture, the flat one, and a source neither names.
LOCATIONS_SUITE = b"""<suite version="1">
 <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="f"/></text></command>
  <instance id="commtrack:locations" src="jr://fixture/commtrack:locations"/></entry>
 <entry><form>http://example.org/g</form><command id="m0-f1"><text><locale id="g"/></text></command>
  <instance id="locations" src="jr://fixture/locations"/></entry>
 <entry><form>http://example.org/h</form><command id="m0-f2"><text><locale id="h"/></text></command>
  <instance id="locations" src="jr://fixture/other:locations"/></entry>
</suite>"""


INPUTS_SUITE = b"""<suite version="1">
 <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="f"/></text></command>
  <instance id="search-input:results" src="jr://instance/search-input/results"/>
  <session><datum id="case_id" nodeset="x" value="y"/></session></entry>
 <entry><form>http://example.org/g</form><command id="m0-f1"><text><locale id="g"/></text></command>
  <instance id="search-input:results" src="jr://instance/search-input/results"/>
  <session><query url="https://example.org/s" storage-instance="results" template="case" default_search="false">
   <prompt key="dob"><display><text><locale id="p"/></text></display></prompt></query></session></entry>
 <entry><form>http://example.org/h</form><command id="m0-f2"><text><locale id="h"/></text></command>
  <instance id="search-input" src="jr://instance/search-input"/>
  <session><datum id="case_id" nodeset="x" value="y"/></session></entry>
 <remote-request><post url="https://example.org/claim"/><command id="search_command.m0"><display><text>
  <locale id="s"/></text></display></command><instance id="search-input" src="jr://instance/search-input"/>
  <session><query url="https://example.org/s" storage-instance="results" template="case"/></session><stack/>
 </remote-request></suite>"""


# The attribute every model iteration's container and SaveToCase node carries (``modeliteration.js``,
# ``saveToCase.js``).
ROLE = "vellum-markup:model/instance//*@vellum:role"
# An entry whose first datum's filter reads the session's case_id, which only the datum after it writes, and whose
# second datum's filter reads parent_id, which the first wrote; the detail the second datum shows its list with reads
# parent_id, written before the list shows, and case_id, which the choice made on that list writes.
SESSION_DATUMS_SUITE = b"""<suite version="1">
  <detail id="d"><title><text><locale id="t"/></text></title>
    <field><header><text><locale id="h"/></text></header><template><text>
      <xpath function="instance('commcaresession')/session/data/parent_id"/></text></template></field>
    <field><header><text><locale id="h"/></text></header><template><text>
      <xpath function="instance('commcaresession')/session/data/case_id"/></text></template></field></detail>
  <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="c"/></text></command>
    <instance id="casedb" src="jr://instance/casedb"/>
    <instance id="commcaresession" src="jr://instance/session"/>
    <session>
      <datum id="parent_id" value="./@case_id"
        nodeset="instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]"/>
      <datum id="case_id" value="./@case_id" detail-select="d"
        nodeset="instance('casedb')/casedb/case[index/parent = instance('commcaresession')/session/data/parent_id]"/>
    </session></entry></suite>"""
# Session data a suite reads where its frame holds it: a search launched from a case list's action reads the
# case the menu chose before the list (its query's ``data[2]``) and one nothing writes (``data[3]``); a claim an
# endpoint launches reads the case the endpoint's push writes; a registration form the list's Register action opens
# with ``return_to = 'm1'`` reads ``return_to`` under HQ's count guard (``create[1]``) and without one
# (``create[2]``), and the chosen case where its operation's condition names the action's frame (``create[1]``'s
# datum) and where no launch sets the value its condition names (``create[3]``'s).
SESSION_LAUNCH_SUITE = b"""<suite version="1">
  <detail id="d"><title><text><locale id="t"/></text></title>
    <field><header><text><locale id="h"/></text></header><template><text>
      <xpath function="./@case_id"/></text></template></field>
    <action><display><text><locale id="a"/></text></display>
      <stack><push><mark/><command value="'search_command.m0'"/></push></stack></action>
    <action><display><text><locale id="r"/></text></display>
      <stack><push><command value="'m1-f0'"/><datum id="case_id_new_visit_0" value="uuid()"/>
        <datum id="return_to" value="'m1'"/></push></stack></action></detail>
  <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="c"/></text></command>
    <instance id="casedb" src="jr://instance/casedb"/>
    <instance id="commcaresession" src="jr://instance/session"/>
    <session>
      <datum id="parent_id" value="./@case_id" nodeset="instance('casedb')/casedb/case[@case_type = 'household']"/>
      <datum id="case_id" value="./@case_id" detail-select="d"
        nodeset="instance('casedb')/casedb/case[index/parent = instance('commcaresession')/session/data/parent_id]"/>
    </session></entry>
  <entry><form>http://example.org/r</form><command id="m1-f0"><text><locale id="c"/></text></command>
    <instance id="commcaresession" src="jr://instance/session"/>
    <session><datum id="case_id_new_visit_0" function="uuid()"/></session>
    <stack>
      <create if="count(instance('commcaresession')/session/data/return_to) = 1 and instance('commcaresession')/session/data/return_to = 'm1'"><command value="'m1'"/>
        <datum id="parent_id" value="instance('commcaresession')/session/data/parent_id"/></create>
      <create if="instance('commcaresession')/session/data/return_to = 'm2'"><command value="'m2'"/></create>
      <create if="count(instance('commcaresession')/session/data/return_to) = 1 and instance('commcaresession')/session/data/return_to = 'm9'"><command value="'m9'"/>
        <datum id="parent_id" value="instance('commcaresession')/session/data/parent_id"/></create>
    </stack></entry>
  <remote-request>
    <post url="https://example.org/claim/" relevant="true()">
      <data key="case_id" ref="instance('commcaresession')/session/data/search_case_id"/></post>
    <command id="search_command.m0"><display><text><locale id="s"/></text></display></command>
    <instance id="commcaresession" src="jr://instance/session"/>
    <instance id="results" src="jr://instance/remote/results"/>
    <session>
      <query url="https://example.org/search/" storage-instance="results" template="case" default_search="false">
        <data key="case_type" ref="'visit'"/>
        <data key="parent" ref="instance('commcaresession')/session/data/parent_id"/>
        <data key="other" ref="instance('commcaresession')/session/data/other_id"/></query>
      <datum id="search_case_id" nodeset="instance('results')/results/case" value="./@case_id"/>
    </session><stack/></remote-request>
  <remote-request>
    <post url="https://example.org/claim/" relevant="true()">
      <data key="case_id" ref="instance('commcaresession')/session/data/case_id"/></post>
    <command id="claim_command.visit.case_id"><display><text/></display></command>
    <instance id="commcaresession" src="jr://instance/session"/>
    <session><datum id="case_id" function="instance('commcaresession')/session/data/case_id"/></session>
    <stack/></remote-request>
  <endpoint id="visit"><argument id="case_id"/>
    <stack><push><datum id="case_id" value="$case_id"/><command value="'claim_command.visit.case_id'"/></push></stack>
  </endpoint></suite>"""
# A menu of another case type placed under a root menu whose tiles are grouped by parent: the child's entry carries
# the root's computed ``case_id_parent_ids``, which reads the root's chosen ``case_id``, an id the entry never asks
# for (HQ's ``EntriesHelper.add_parent_datums``). Where every entry of the root asks for that case first, Core
# collects it before the root lists the child menu (``CommCareSession.getDataNeededByAllEntries``), so the read is
# supplied (``TileGroupingRuntimeTest.aChildMenuOfAnotherTypeOpensWhereEveryRootFormAsksForTheRootCaseFirst``);
# where the root also holds a registration it asks for nothing, and the read stops the form
# (``aChildMenuOfAnotherTypeCannotOpenWhereTheRootMenuAsksForNoCase``).
def _grouped_root_child_suite(registration):
    parent_ids = (
        "join(' ', distinct-values(instance('casedb')/casedb/case[@case_id = "
        "instance('commcaresession')/session/data/case_id]/index/parent))"
    )
    instances = '<instance id="casedb" src="jr://instance/casedb"/><instance id="commcaresession" src="jr://instance/session"/>'
    register = (
        '<entry><form>http://example.org/r</form><command id="m0-f1"><text><locale id="r"/></text></command>'
        '<session><datum id="case_id_new_visit_0" function="uuid()"/></session></entry>'
        if registration
        else ""
    )
    return f"""<suite version="1">
  <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="f"/></text></command>{instances}
    <session><datum id="case_id" value="./@case_id" nodeset="instance('casedb')/casedb/case[@case_type = 'visit']"/>
      <datum id="case_id_parent_ids" function={quoteattr(parent_ids)}/></session></entry>
  {register}
  <entry><form>http://example.org/h</form><command id="m1-f0"><text><locale id="h"/></text></command>{instances}
    <session><datum id="case_id_parent_ids" function={quoteattr(parent_ids)}/>
      <datum id="case_id_household" value="./@case_id"
        nodeset="instance('casedb')/casedb/case[@case_type = 'household']"/></session>
    <stack><create><command value="'m0'"/>
      <datum id="case_id" value="instance('commcaresession')/session/data/case_id"/>
      <command value="'m1'"/></create></stack></entry>
  <menu id="m0"><text><locale id="m0"/></text><command id="m0-f0"/>{'<command id="m0-f1"/>' if registration else ''}</menu>
  <menu id="m1" root="m0"><text><locale id="m1"/></text><command id="m1-f0"/></menu>
</suite>""".encode()


GROUPED_ROOT_CHILD_SUITE = _grouped_root_child_suite(registration=False)
GROUPED_ROOT_CHILD_BESIDE_REGISTRATION_SUITE = _grouped_root_child_suite(registration=True)
# A suite expression reading a variable (a menu's display condition).
VARIABLES_SUITE = b"""<suite version="1"><menu id="m0" relevant="$v = 1"><text><locale id="m"/></text></menu></suite>"""
# A case's system date read by name, ordered against a date, which is never a time of day; and another property
# read by name, whose value the suite does not say.
SYSTEM_DATES_SUITE = b"""<suite version="1">
  <menu id="m0" relevant="date_opened &gt;= date('2026-01-01')"><text><locale id="m"/></text></menu>
  <menu id="m1" relevant="visit_time &gt;= date('2026-01-01')"><text><locale id="m"/></text></menu>
</suite>"""
# A runtime case property's type is known only inside the case step whose sibling predicate names that type.
# The observation's tree keeps instance()'s argument and every step's predicates in one list; the steps' counts
# distinguish a comparison on the case from one on a child, and a nested path starts a fresh context.
CASE_PROPERTY_TYPES = {
    "visit": {
        "seen": "datetime",
        "due": "datetime",
        "clock": "time",
        "day": "date",
        "count": "int",
        "price": "decimal",
        "untyped": None,
    },
    "other": {"seen": "date", "due": "date"},
}
CASE_PROPERTY_PATHS = (
    "instance('casedb')/casedb/case[@case_type = 'visit'][seen < due]",
    "instance('casedb')/casedb/case[@case_type = 'visit'][clock < 12]",
    "instance('casedb')/casedb/case[@case_type = 'visit'][day < date('2026-01-01')]",
    "instance('casedb')/casedb/case[@case_type = 'visit'][count < 2 and price < 1.5]",
    "instance('casedb')/casedb/case[@case_type = 'visit'][untyped < 1]",
    "instance('casedb')/casedb/case[seen < due]",
    "instance('casedb')/casedb/case[@case_type = 'unknown'][seen < due]",
    "instance('casedb')/casedb/case[@case_type = 'other'][seen < due]",
    "instance('casedb')/casedb/case[@case_type = 'visit'][count(child[seen < due]) > 0]",
    "instance('casedb')/casedb/case[@case_type = 'visit']/child[seen < due]",
    "instance('casedb')/casedb[@case_type = 'visit']/case[seen < due]",
    "instance('elsewhere')/casedb/case[@case_type = 'visit'][seen < due]",
    "instance('casedb')/casedb/case[@case_type = 'visit'][coalesce(seen, due) < now()]",
)
CASE_PROPERTY_SUITE = (
    '<suite version="1"><entry><instance id="casedb" src="jr://instance/casedb"/><session>'
    + "".join(
        f'<datum id="case_{index}" nodeset={quoteattr(path)} value="@case_id"/>'
        for index, path in enumerate(CASE_PROPERTY_PATHS)
    )
    + "</session></entry></suite>"
).encode()
# The same queries inside form logic must use their case row's declared types, rather than treating every
# external read as unknown. Keep the case-property matrix identical across form and suite expressions.
CASE_PROPERTY_FORM = _form(
    data="".join(f"<query_{index}/>" for index in range(1, len(CASE_PROPERTY_PATHS) + 1)),
    model="".join(
        f'<bind nodeset="/data/query_{index}" calculate={quoteattr(f"count({path}) > 0")}/>'
        for index, path in enumerate(CASE_PROPERTY_PATHS, start=1)
    ),
)
CASE_QUERY_COUNT_FORM = _form(
    data="<query/>",
    model="""<bind nodeset="/data/query"
      relevant="count(instance('casedb')/casedb/case[@case_type = 'visit'][count &lt; 2]) &gt; 0"/>""",
)
# A predicate's relative children belong to its own row, even when the outer bind's group contains children
# with identical names and known numeric types. Unknown, nested and foreign rows must not borrow those types.
CASE_PROPERTY_COLLISION_PATHS = (
    "instance('casedb')/casedb/case[seen < due]",
    "instance('casedb')/casedb/case[@case_type = 'unknown'][seen < due]",
    "instance('casedb')/casedb/case[@case_type = 'visit'][count(child[seen < due]) > 0]",
    "instance('casedb')/casedb/case[@case_type = 'visit']/child[seen < due]",
    "instance('elsewhere')/casedb/case[@case_type = 'visit'][seen < due]",
)
CASE_PROPERTY_COLLISION_FORM = _form(
    data="".join(
        f"<query_{index}><seen/><due/></query_{index}>" for index in range(1, len(CASE_PROPERTY_COLLISION_PATHS) + 1)
    ),
    model="".join(
        f'<bind nodeset="/data/query_{index}" relevant={quoteattr(f"count({path}) > 0")}/>'
        for index, path in enumerate(CASE_PROPERTY_COLLISION_PATHS, start=1)
    )
    + "".join(
        f'<bind nodeset="/data/query_{index}/{name}" type="xsd:int"/>'
        for index in range(1, len(CASE_PROPERTY_COLLISION_PATHS) + 1)
        for name in ("seen", "due")
    ),
    body="".join(
        f'<group ref="/data/query_{index}"><input ref="/data/query_{index}/seen"/>'
        f'<input ref="/data/query_{index}/due"/></group>'
        for index in range(1, len(CASE_PROPERTY_COLLISION_PATHS) + 1)
    ),
)


def _save_to_case_effects():
    role = "{http://example.org/t}op[1]/@vellum:role"
    create = "<create><owner_id/></create>"
    case_type = "vellum-markup:model/instance//*@vellum:case_type"
    owner_type_path = "{http://example.org/t}op[1]/@vellum:case_type"
    extra = _form(
        data=(f'<op vellum:role="SaveToCase" vellum:case_type="patient"><case xmlns="{CASE_NS}">'
              '<create><case_name/></create><update><note/></update><note/></case></op><name/>'),
        model=('<bind nodeset="/data/op/case/create/case_name" calculate="/data/name" required="true()"/>'
               '<bind nodeset="/data/name" type="xsd:string" required="true()"/>'),
        body='<input ref="/data/name"/>',
    )

    def with_link(name, actions):
        return _form(
            data=(
                f'<op vellum:role="SaveToCase" vellum:case_type="patient">'
                f'<case xmlns="{CASE_NS}" case_id="" date_modified="" user_id="">{actions}'
                f'<index><{name} case_type="household" relationship="child"/></index></case></op>'
            ),
            model=f'<bind nodeset="/data/op/case/index/{name}" calculate="\'household-01\'"/>',
        )

    def name_from_repeat(*, count="/data/size", same_row=False):
        op = (f'<op vellum:role="SaveToCase" vellum:case_type="patient"><case xmlns="{CASE_NS}">'
              '<create><case_name/></create></case></op>')
        at = "/data/rows" if same_row else "/data"
        return _form(
            data=(f'<size/><rows jr:template=""><name/>{op if same_row else ""}</rows>'
                  f'{"" if same_row else op}'),
            model=(f'<bind nodeset="{at}/op/case/create/case_name" calculate="/data/rows/name"/>'
                   '<bind nodeset="/data/size" type="xsd:int"/><bind nodeset="/data/rows/name" type="xsd:string"/>'),
            body=(f'<input ref="/data/size"/><group><repeat nodeset="/data/rows" jr:count="{count}">'
                  '<input ref="/data/rows/name"/></repeat></group>'),
        )

    def close_case(target, case_type):
        return _form(
            data=(f'<op vellum:role="SaveToCase" vellum:case_type="{case_type}">'
                  f'<case xmlns="{CASE_NS}" case_id="" date_modified="" user_id=""><close/></case></op>'),
            model=f'<bind nodeset="/data/op/case/@case_id" calculate={quoteattr(target)}/>',
        )

    registration_target = "instance('commcaresession')/session/data/case_id_new_patient_0"

    def registration(target, *, condition=ALWAYS, insert=""):
        xml = close_case(target, "patient").decode()
        if insert:
            xml = xml.replace("</model>", insert + "</model>")
        return _app(
            [_module([_form_json("none", open_case={"condition": condition})], case_type="patient")],
            _attachments={"f.xml": xml},
        )

    return {
        "questions/savetocase-child-lost-on-editor-save": (
            refused("form", extra, "xform:model/instance//*", f"{{{CASE_NS}}}case[1]/{{{CASE_NS}}}note[1]"),
            accepted("form", extra, "xform:model/instance//*", f"{{{CASE_NS}}}update[1]/{{{CASE_NS}}}note[1]"),
        ),
        "questions/savetocase-block-outside-nova-s-own-block-shape": (
            refused("form", extra, "xform:model/bind@required", "bind[1]/@required"),
            accepted("form", extra, "xform:model/bind@required", "bind[2]/@required"),
        ),
        "questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id": (
            refused("form", name_from_repeat(), "xform:model/bind@calculate", "bind[1]/@calculate"),
            accepted("form", name_from_repeat(count="1"), "xform:model/bind@calculate", "bind[1]/@calculate"),
            accepted("form", name_from_repeat(same_row=True), "xform:model/bind@calculate", "bind[1]/@calculate"),
            accepted("form", extra, "xform:model/bind@calculate", "bind[1]/@calculate"),
        ),
        "questions/savetocase-reaches-registration-case-before-managed-create": (
            refused("app", registration(registration_target), ROLE, role),
            accepted("app", registration("'previously-created'"), ROLE, role),
            accepted("app", registration(registration_target, condition=NEVER), ROLE, role),
            accepted("app", registration(registration_target,
                         insert='<bind nodeset="/data/op/case" relevant="false()"/>'), ROLE, role),
        ),
        "questions/close-the-worker-record-in-save-to-case": [
            refused("form", close_case(
                "instance('casedb')/casedb/case[@case_type = 'commcare-user']"
                "[hq_user_id = instance('commcaresession')/session/context/userid]/@case_id",
                "commcare-user",
            ), case_type, owner_type_path),
            accepted("form", close_case("'selected-patient'", "patient"), case_type, owner_type_path),
        ],
        "questions/savetocase-link-name-changes-actions-on-save": [
            refused("form", with_link("close", create), ROLE, role),
            refused("form", with_link("create", "<update/>"), ROLE, role),
            accepted("form", with_link("close", create + "<close/>"), ROLE, role),
            accepted("form", with_link("create", create), ROLE, role),
        ],
        "questions/savetocase-link-name-outside-nova-s-identifier-grammar": [
            refused("form", with_link("parént", create), ROLE, role),
            refused("form", with_link("亲属", create), ROLE, role),
            accepted("form", with_link("par.ent", create), ROLE, role),
            accepted("form", with_link("par-ent", create), ROLE, role),
        ],
        "questions/savetocase-link-bind-lost-on-save": [
            refused("form", with_link("par.ent", create), ROLE, role),
            accepted("form", with_link("par-ent", create), ROLE, role),
        ],
    }


def _data_binds_and_itext():
    """The shapes of the classes read on a form's data nodes, binds, model iterations, itext and appearances, and of
    the keys a class does not declare."""
    form = _form
    data = "{http://example.org/t}"
    case = f'<case xmlns="{CASE_NS}" case_id="" date_modified="" user_id="">'
    node, root_child, role = "xform:model/instance//*", "xform:model/instance/*/*", ROLE
    nodes = form(
        data=f"""<_bad/><good/><twin/><twin/><rows jr:template=""/><rows/><holder><inner/></holder>
          <grp><inner2/></grp><filled>x</filled><empty/><meta/><metadata/>
          <hand>{case}<update/></case></hand><op vellum:role="SaveToCase">{case}<update/>
          <attachment><photo/></attachment></case></op><other><attachment/></other>""",
        body="""<group><repeat nodeset="/data/rows"/></group>
          <group ref="/data/grp"><input ref="/data/grp/inner2"/></group>""",
    )
    usercase = form(data="<commcare_usercase/><q/>", body='<input ref="/data/q"/>')
    # Names HQ's form builder cannot open a form holding, names it only warns about, and a plain one.
    ids = form(data="<bind/><parsererror/><Registration/><SCRIPT/><plain/><g><script/></g>")
    usercase_update = {"condition": ALWAYS, "update": {"name": _update("/data/q")}}
    # A SaveToCase block's own update rows (`status`, `size`), a hand-written case block's and a question's.
    reserved = form(
        data=f"""<op vellum:role="SaveToCase">{case}<update><status/><size/></update></case></op>
          <hand>{case}<update><status/></update></case></hand><plain><status/></plain>"""
    )
    update_row = f"{data}op[1]/{{{CASE_NS}}}case[1]/{{{CASE_NS}}}update[1]/{{{CASE_NS}}}"
    hand_row = f"{data}hand[1]/{{{CASE_NS}}}case[1]/{{{CASE_NS}}}update[1]/{{{CASE_NS}}}status[1]"

    def usercase_app(**actions):
        return _with_forms(_app([_module([_form_json("none", **actions)])]), f=usercase)

    # A SaveToCase block of the worker's record, with the case's own rows (`case_name`, `owner_id`), values it keeps
    # under reserved words (`status`, `date_opened`), custom properties (`external_id`, `team`, a 256-character
    # name), and rows Nova holds no write of (`case_type`, `name`, `date-opened`), and another case's block writing
    # `external_id`.
    worker_block = form(
        data=f"""<w vellum:role="SaveToCase" vellum:case_type="commcare-user">{case}<update><external_id/>
          <case_type/><status/><team/><case_name/><owner_id/><name/><date_opened/><date-opened/><{LONG_KEY}/>
          </update></case></w>
          <p vellum:role="SaveToCase" vellum:case_type="patient">{case}<update><external_id/></update></case></p>"""
    )
    worker_row = f"{data}w[1]/{{{CASE_NS}}}case[1]/{{{CASE_NS}}}update[1]/{{{CASE_NS}}}"
    patient_row = f"{data}p[1]/{{{CASE_NS}}}case[1]/{{{CASE_NS}}}update[1]/{{{CASE_NS}}}external_id[1]"

    def worker_update(key):
        return usercase_app(usercase_update={"condition": ALWAYS, "update": {key: _update("/data/q")}})

    def worker_load(key):
        auto = {"doc_type": "AutoSelectCase", "mode": "usercase", "value_key": ""}
        return _advanced_app([_load("usercase", auto_select=auto, case_properties={key: _update("/data/q")})])

    usercase_map = "/modules/0/forms/0/actions/usercase_update/update"
    load_map = "/modules/0/forms/0/actions/load_update_cases/0/case_properties"

    choices = form(
        data="<s/><m/>",
        body="""<select1 ref="/data/s"><item><value>a b</value></item><item><value>ok</value></item></select1>
          <select ref="/data/m"><item><value>x</value></item><item><value>x</value></item></select>""",
    )
    instance_choices = form(
        data="<s/><m/>",
        body="""<select1 ref="/data/s"><item><value>instance('abc')</value></item>
          <item><value>instance_abc</value></item></select1>
          <select ref="/data/m"><item><value>instance( "item-list:v")</value></item>
          <item><value>instance</value></item></select>""",
    )
    repeats = form(
        data='<r jr:template=""/><c jr:template=""/><fl><r2 jr:template=""/></fl><u jr:template=""/><n/>',
        model='<bind nodeset="/data/n" type="xsd:int"/>',
        body="""<group><repeat nodeset="/data/r" jr:noAddRemove="true()"/></group>
          <group><repeat nodeset="/data/c" jr:count="/data/n" jr:noAddRemove="true()"/></group>
          <group ref="/data/fl" appearance="Field-List"><group><repeat nodeset="/data/fl/r2"/></group></group>
          <group><repeat nodeset="/data/u"/></group>""",
    )
    counted = form(
        data='<rows jr:template=""><x/></rows><n/><other jr:template=""/><m/>',
        model="""<bind nodeset="/data/n" type="xsd:int" calculate="count(/data/rows) + 1"/>
          <bind nodeset="/data/m" type="xsd:int" calculate="2"/>""",
        body="""<group><repeat nodeset="/data/rows" jr:count="/data/n"/></group>
          <group><repeat nodeset="/data/other" jr:count="/data/m"/></group>""",
    )
    iteration = '{name} vellum:role="Repeat" ids="" count="" current_index=""><item id="" index="" jr:template=""/>'
    iterations = form(
        data=f"""<outer jr:template=""><{iteration.format(name="iter")}</iter></outer>
          <page><{iteration.format(name="late")}</late></page><{iteration.format(name="top")}</top><q/><show/>
          <shown><{iteration.format(name="early")}</early></shown><open/>
          <worked><{iteration.format(name="computed")}</computed></worked><sum/>""",
        model="""<bind nodeset="/data/page" relevant="/data/show = 'yes'"/>
          <bind nodeset="/data/shown" relevant="/data/open = 'yes'"/>
          <bind nodeset="/data/worked" relevant="/data/sum &gt; 1"/><bind nodeset="/data/sum" calculate="/data/q + 1"/>
          <setvalue event="xforms-ready" ref="/data/show" value="'no'"/>
          <setvalue event="xforms-ready" ref="/data/open" value="'yes'"/>
          <setvalue event="xforms-ready" ref="/data/page/late/@ids" value="join(' ', 'a b')"/>
          <setvalue event="xforms-ready" ref="/data/shown/early/@ids" value="join(' ', 'a b')"/>
          <setvalue event="xforms-ready" ref="/data/worked/computed/@ids" value="join(' ', 'a b')"/>
          <setvalue event="xforms-ready" ref="/data/top/@ids" value="join(' ', /data/q)"/>""",
        body="""<group><repeat nodeset="/data/outer"/></group><input ref="/data/q"/><input ref="/data/show"/>
          <input ref="/data/open"/>""",
    )
    binds = form(
        data=f"""<q/><shown/><hidden/><node attr=""/>
          <op vellum:role="SaveToCase">{case}<create><case_name/></create><update><v/></update></case></op>
          <upd vellum:role="SaveToCase">{case}<update><w/></update></case></upd>""",
        model="""<bind nodeset="/data/op" relevant="true()"/><bind nodeset="/data/q" relevant="true()"/>
          <bind nodeset="/data/op/case/update/v" constraint=". &gt; 0"/><bind nodeset="/data/q" constraint=". &gt; 0"/>
          <bind nodeset="/data/op/case/@case_id" calculate="uuid()"/>
          <bind nodeset="/data/upd/case/@case_id" calculate="/data/q"/>
          <bind nodeset="/data/shown" calculate="1"/><bind nodeset="/data/hidden" calculate="1"/>
          <bind nodeset="/data/node/@attr" calculate="1"/>""",
        body='<input ref="/data/q"/><input ref="/data/shown"/>',
    )
    users = form(
        data=f"""<u1 vellum:role="SaveToCase"
          vellum:case_type="commcare-user">{case}<create><case_name/></create></case>
          </u1><u2 vellum:role="SaveToCase" vellum:case_type="commcare-user">{case}<update><v/></update></case></u2>""",
    )
    defaults = form(
        data="<q/>",
        model="""<setvalue event="xforms-ready" ref="/data/q" value="1"/>
          <setvalue event="xforms-ready" ref="/data/q" value="2"/>""",
        body='<input ref="/data/q"/>',
    )
    versioned = form(data="<q/>").replace(b'name="T"', b'name="T" uiVersion="1"')
    itext = """<itext><translation lang="en" default="">
          <text id="a-msg"><value>Too small</value></text><text id="b-msg"><value>Too big</value></text>
          <text id="q-label"><value>Q</value></text><text id="extra"><value>E</value></text>
          <text id="Pragma-Form-Descriptor"><value>D</value></text></translation></itext>"""
    messages = form(
        data="<a/><b/><c/><q/><d/>",
        model=f"""<bind nodeset="/data/a" jr:constraintMsg="jr:itext('a-msg')"/>
          <bind nodeset="/data/b" constraint=". &gt; 1" jr:constraintMsg="jr:itext('b-msg')"/>
          <bind nodeset="/data/c" constraint=". &gt; 1" jr:constraintMsg="Too small"/>
          <bind nodeset="/data/q" calculate="concat(&quot;jr:itext('lit')&quot;, jr:itext('extra'))"/>
          <bind nodeset="/data/d" jr:constraintMsg="jr:itext('blank-msg')"/>{itext}""",
        body="""<input ref="/data/q"><label ref="jr:itext('q-label')"/></input>""",
    ).replace(
        b'<text id="extra">',
        b'<text id="lit"><value>L</value></text><text id="blank-msg"><value/></text><text id="extra">',
    )
    case_path = "instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]/"
    required = form(
        data="<a/><b/><c/><d/><e/><f/>",
        model=f"""<bind nodeset="/data/a" required="/data/b = 'x'" vellum:requiredCondition="/data/c = 'y'"/>
          <bind nodeset="/data/b" required="/data/c = 'y'" vellum:requiredCondition="#form/c = 'y'"/>
          <bind nodeset="/data/c" required="/data/b='x'" vellum:requiredCondition="/data/b = 'x'"/>
          <bind nodeset="/data/d" required="{case_path}risk = 'high'" vellum:requiredCondition="#case/risk = 'high'"/>
          <bind nodeset="/data/e" required="/data/c = '/data/a'" vellum:requiredCondition="/data/c = '#form/a'"/>
          <bind nodeset="/data/f" required="/data/c = 'y'" vellum:requiredCondition="#form/nowhere = 'y'"/>""",
        head=f'<vellum:hashtagTransforms>{{"prefixes": {{"#case/": "{case_path}"}}}}</vellum:hashtagTransforms>',
    )
    itemsets = form(
        data="<s/><t/><u/>",
        model='<instance id="items" src="jr://fixture/item-list:items"/>',
        body="""<select1 ref="/data/s"><itemset nodeset="instance('items')/items_list/items">
            <label ref="jr:itext(name)"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/t"><itemset nodeset="instance('items')/items_list/items">
            <label ref="name"/><value ref="id"/></itemset></select1>""",
    )
    main_itemsets = form(
        data="<s/><hidden/><roster><member/></roster><t/>",
        body='<input ref="/data/s"/><group><repeat nodeset="/data/roster"><input ref="/data/roster/member"/></repeat></group>'
             + "".join(f'<{tag} ref="/data/t"><itemset nodeset="{source}"><label ref="."/><value ref="."/></itemset></{tag}>'
                       for tag, source in [("select1", "/data/s[true()]"), ("select", "/data/roster/member"), ("select1", "/data/hidden"),
                                           ("select1", "/data/*[1]"), ("select1", "/data/roster")]),
    )
    unscanned_itemsets = form(
        data="<q/>",
        model='<instance id="declared.one" src="jr://fixture/item-list:items"/>',
        body="".join(f'<{tag} ref="/data/q"><itemset nodeset="instance(&apos;{name}&apos;)/zones/zone">'
                     f'<label ref="name"/><value ref="id"/></itemset></{tag}>'
                     for tag, name in (("select1", "item-list:meeting.1"), ("select", "meeting 1"),
                                       ("select1", "declared.one"), ("select1", "missing_name"))),
    )
    positioned_itemsets = form(
        data="<s/><t/>",
        model='<instance id="items" src="jr://fixture/item-list:items"/>',
        body="".join(
            f'<{select} ref="/data/t"><itemset nodeset="instance(&apos;items&apos;)/items_list/items[{condition}]">'
            f'<label ref="name"/><value ref="id"/></itemset></{select}>'
            for select, condition in (
                ("select1", "position(3) &lt; 3"),
                ("select1", "position() &lt; 3"),
                ("select1", "position(/data/s) &lt; 3"),
                ("select1", "2"),
                ("select1", "false() and position(3) &lt; 3"),
                ("select", "position((-3))"),
            )
        ),
    )
    # A lookup choice whose label or value reads two steps down the row (the first select), which the form editor's
    # lookup widget cannot keep, beside one that reads a field and an attribute of the row (the second).
    lookup_refs = form(
        data="<s/><t/><u/>",
        model='<instance id="items" src="jr://fixture/item-list:items"/>',
        body="""<select1 ref="/data/s"><itemset nodeset="instance('items')/items_list/items">
            <label ref="details/name"/><value ref="codes/id"/></itemset></select1>
          <select1 ref="/data/t"><itemset nodeset="instance('items')/items_list/items">
            <label ref="name"/><value ref="@code"/></itemset></select1>
          <select1 ref="/data/u"><itemset nodeset="instance('items')/items_list/items">
            <label ref="région"/><value ref="@clé"/></itemset></select1>""",
    )
    translations = form(
        data="<q/>",
        model="""<itext><translation lang="en" default="">
            <text id="t1"><value>A</value><value form="markdown">B</value></text>
            <text id="t2"><value>A</value><value form="markdown">A</value></text>
            <text id="t3"><value>Hello</value></text><text id="t4"><value/></text></translation>
          <translation lang="fr"><text id="t1"><value>A</value></text>
            <text id="t2"><value>A</value><value form="markdown">A</value></text>
            <text id="t3"><value/></text><text id="t4"><value/></text></translation>
          <translation lang="es"><text id="t4"><value>Hola</value></text></translation></itext>""",
    )
    # A copy en (the default) holds and fr lacks: t1's fr text is en's copy, so fr shows one text; t2's copy is fr's
    # alone, which the default lacks; t3's fr text is a blank the form builder fills from en's. A copy fr holds beside
    # no text of its own, where fr shows en's text: t4's is en's text, one text; t5's is another, two.
    copied = form(
        data="<q/>",
        model="""<itext><translation lang="en" default="">
            <text id="t1"><value>A</value><value form="markdown">A</value></text>
            <text id="t2"><value>A</value></text>
            <text id="t3"><value>A</value><value form="markdown">A</value></text>
            <text id="t4"><value>A</value><value form="markdown">A</value></text>
            <text id="t5"><value>A</value><value form="markdown">A</value></text></translation>
          <translation lang="fr"><text id="t1"><value>A</value></text>
            <text id="t2"><value>A</value><value form="markdown">A</value></text>
            <text id="t3"><value/></text>
            <text id="t4"><value form="markdown">A</value></text>
            <text id="t5"><value form="markdown">B</value></text></translation></itext>""",
    )
    # The translations the reader reads: es is no app language (HQ removed it, and its build drops the translation),
    # so its stale t1 lacking the copy is not read; the app's first language, fr, is the default though the source
    # marks en, so t2's copy only fr holds, beside en's text equal to it, shows one text, and t3's copy, which en holds
    # and the default fr lacks, breaks en.
    relanguaged = _with_forms(
        _app([_module([_form_json("none")])], langs=["fr", "en"]),
        f=form(
            data="<q/>",
            model="""<itext><translation lang="en" default="">
                <text id="t1"><value>A</value><value form="markdown">A</value></text>
                <text id="t2"><value>A</value></text>
                <text id="t3"><value>A</value><value form="markdown">A</value></text></translation>
              <translation lang="fr"><text id="t1"><value>A</value><value form="markdown">A</value></text>
                <text id="t2"><value>A</value><value form="markdown">A</value></text>
                <text id="t3"><value>B</value></text></translation>
              <translation lang="es"><text id="t1"><value>Hola</value></text></translation></itext>""",
        ),
    )
    # A hint's and a label's copy that differs from its text: the hint's is no runtime's to read.
    hinted = form(
        data="<q/>",
        model="""<itext><translation lang="en" default="">
            <text id="q-hint"><value>A</value><value form="markdown">B</value></text>
            <text id="q-label"><value>A</value><value form="markdown">B</value></text></translation></itext>""",
        body="""<input ref="/data/q"><label ref="jr:itext('q-label')"/><hint ref="jr:itext('q-hint')"/></input>""",
    )
    # A form whose text formatting is off: the label's copy is dropped by the next save, the hint's is no runtime's.
    formatting_off = form(
        data="<q/>",
        model="""<itext><translation lang="en" default="">
            <text id="q-label"><value>A</value><value form="markdown">A</value></text>
            <text id="q-hint"><value>A</value><value form="markdown">A</value></text></translation></itext>""",
        body="""<input ref="/data/q"><label ref="jr:itext('q-label')"/><hint ref="jr:itext('q-hint')"/></input>""",
    ).replace(b"<h:html ", b'<h:html vellum:ignore="markdown" ', 1)
    # b's default reads a, whose default stands after it, though a stands before b in the data tree; c's reads nothing.
    reordered = form(
        data="<a/><b/><c/>",
        model="""<setvalue event="xforms-ready" ref="/data/b" value="/data/a"/>
          <setvalue event="xforms-ready" ref="/data/a" value="'x'"/>
          <setvalue event="xforms-ready" ref="/data/c" value="'y'"/>""",
    )
    # Vellum's default language is the app's first (fr here, though the form marks en), and it fills a blank value
    # from the default, else from any app language with content (t4: es).
    translated = _with_forms(_app([_module([_form_json("none")])], langs=["fr", "en", "es"]), f=translations)
    in_two_languages = _with_forms(_app([_module([_form_json("none")])], langs=["en", "fr"]), f=translations)
    # d's unread word may be dropped with every runtime's reading kept, the HELD-NEW class beside the refused one.
    appearances = form(
        data="<a/><b/><c/><d/>",
        body="""<select1 ref="/data/a" appearance="minimal "><item><value>x</value></item></select1>
          <select1 ref="/data/b" appearance="minimal"><item><value>x</value></item></select1>
          <select1 ref="/data/c" appearance="minimal foo"><item><value>x</value></item></select1>
          <select1 ref="/data/d" appearance="minimal hint-as-placeholder foo">
            <item><value>x</value></item>
          </select1>""",
    )
    # Each whole appearance Android reads ignoring case, as Nova writes it (a, c, e) and as a case variant (b, d, f).
    keypads = form(
        data="<a/><b/><c/><d/><e/><f/>",
        model="""<bind nodeset="/data/a" type="xsd:string"/><bind nodeset="/data/b" type="xsd:string"/>
          <bind nodeset="/data/c" type="xsd:string"/><bind nodeset="/data/d" type="xsd:string"/>
          <bind nodeset="/data/e" type="xsd:date"/><bind nodeset="/data/f" type="xsd:date"/>""",
        body="""<input ref="/data/a" appearance="numeric"/><input ref="/data/b" appearance="Numeric"/>
          <input ref="/data/c" appearance="short"/><input ref="/data/d" appearance="SHORT"/>
          <input ref="/data/e" appearance="ethiopian"/><input ref="/data/f" appearance="Ethiopian"/>""",
    )
    parents = form(
        data='<r jr:template=""/><other><q/></other><top/>',
        body="""<group><repeat nodeset="/data/r"><input ref="/data/other/q"/></repeat></group>
          <input ref="/data/top"/>""",
    )
    # A question in group g kept at the root, one in group h kept under g, and a group kept under another.
    held_parents = form(
        data="<top/><g><inner/><moved/></g><h/><c/>",
        body="""<group ref="/data/g"><input ref="/data/top"/></group>
          <group ref="/data/h"><input ref="/data/g/inner"/></group>
          <group ref="/data/c"><group ref="/data/g/moved"/></group>""",
    )
    iteration_parent = form(
        data='<iterations vellum:role="Repeat"><item jr:template=""/></iterations>',
        body='<group ref="/data/iterations"><repeat nodeset="/data/iterations/item"/></group>',
    )
    inline = form(data="<q/>", model='<instance id="inline"><root><row/></root></instance>')
    unnamed = form(data="<q/>", model="<instance><extra/></instance>")
    # A data node named instance: Vellum's second unnamed instance, an element of the main instance's content.
    instance_question = form(data="<q/><instance/>")
    session = "instance('commcaresession')/session/data/supply_point_id"
    supply = form(data="<p/>", model=f'<bind nodeset="/data/p" calculate="{session}"/>')
    supply_second = form(
        data="<o/><p/>", model=f'<bind nodeset="/data/o" calculate="1"/><bind nodeset="/data/p" calculate="{session}"/>'
    )
    advanced = {
        **_form_json("none"),
        "doc_type": "AdvancedForm",
        "arbitrary_datums": [{"doc_type": "ArbitraryDatum", "datum_id": "supply_point_id", "datum_function": "x"}],
    }
    supplied = _with_forms(
        _app([_module([{**_form_json("none"), "unique_id": "basic"}, {**advanced, "unique_id": "advanced"}])]),
        basic=supply,
        advanced=supply_second,
    )
    # A menu's display condition is no form's, so it reads the supply point outside an advanced form's datum; a form
    # link is its form's, the advanced one holding the datum.
    supplied_slots = _app(
        [
            _module(
                [
                    {
                        **advanced,
                        "unique_id": "linking",
                        "form_links": [{"doc_type": "FormLink", "xpath": f"{session} = ''", "form_id": "linking"}],
                    }
                ],
                module_filter=f"{session} = ''",
            ),
            _module(module_filter="instance('commcaresession')/session/data/case_id = ''", unique_id="other"),
        ]
    )
    variables = form(data="<v/>", model='<bind nodeset="/data/v" calculate="$x + 1"/>')
    # HQ's build writes a menu's display condition into the suite, outside every form.
    slot_variables = _app([_module(module_filter="$x = 1")])
    functions = form(
        data="<h/><s/><t/><n/><m/>",
        model="""<instance id="items" src="jr://fixture/item-list:items"/>
          <bind nodeset="/data/h" calculate="here()"/>
          <bind nodeset="/data/n" calculate="jr:choice-name(/data/s, '/data/s')"/>
          <bind nodeset="/data/m" calculate="jr:choice-name(/data/t, '/data/t')"/>""",
        body="""<select1 ref="/data/s"><itemset nodeset="instance('items')/items_list/items">
            <label ref="name"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/t"><item><value>a</value></item></select1>""",
    )
    # A form's display condition reading the case of another menu by its slug, and the shorthand for its own case.
    slug_cases = _app(
        [
            _module(
                [
                    {**_form_json(), "unique_id": "a", "form_filter": "#case:clinic/name = 'x'"},
                    {**_form_json(), "unique_id": "b", "form_filter": "#case/name = 'x'"},
                ]
            )
        ]
    )
    here_suite = b"""<suite version="1"><detail id="d"><title><text><locale id="t"/></text></title><field><header><text>
      <locale id="h"/></text></header><template><text><xpath function="here()"/></text></template></field></detail>
      </suite>"""
    window_width = form(
        data="<w/>",
        model="""<bind nodeset="/data/w" calculate="instance('commcaresession')/session/context/window_width"/>""",
    )
    window_width_suite = b"""<suite version="1"><detail id="d"><title><text><locale id="t"/></text></title><field>
      <header><text><locale id="h"/></text></header><template><text>
      <xpath function="instance('commcaresession')/session/context/window_width"/></text></template></field></detail>
      <entry><form>http://example.org/f</form><command id="m0-f0"><text><locale id="c"/></text></command>
      <instance id="commcaresession" src="jr://instance/session"/></entry></suite>"""
    bound = form(
        data="<q/><g><r/></g><s/>",
        model="""<bind id="q" nodeset="/data/q"/><bind id="r" nodeset="/data/g/r"/>
          <bind id="other" nodeset="/data/s"/>""",
        body="""<input bind="q"/><group ref="/data/g"><input bind="r"/></group><input bind="other"/>""",
    )
    sources = form(
        data="<a/><b/>",
        model="""<instance id="odd" src="jr://elsewhere/odd"/><instance id="idle" src="jr://elsewhere/idle"/>
          <bind nodeset="/data/a" calculate="count(instance('odd')/root/row)"/>""",
    )
    ledger_sources = form(
        data="<v/>",
        model="""<instance id="stock" src="jr://fixture/item-list:stock_ledgerdb_codes"/>
          <instance id="unused" src="jr://instance/ledgerdb"/>
          <bind nodeset="/data/v" calculate="count(instance('stock')/rows/row)"/>""",
    )
    images = form(
        data="<q/><s/>",
        model="""<itext><translation lang="en" default="">
            <text id="q-label"><value>Q</value><value form="big-image">jr://file/q.png</value></text>
            <text id="c-label"><value>C</value><value form="big-image">jr://file/c.png</value></text>
          </translation></itext>""",
        body="""<input ref="/data/q"><label ref="jr:itext('q-label')"/></input>
          <select1 ref="/data/s"><item><label ref="jr:itext('c-label')"/><value>c</value></item></select1>""",
    )
    steps = form(
        data="<a/><b/><c/>",
        model="""<bind nodeset="/data/a" calculate="/data/a/../b"/><bind nodeset="/data/c" calculate="../b"/>""",
    )
    # A case list's calculated column reads each row, a case of the menu's type; a menu's display condition reads
    # no case, so its bare name is not placed.
    time_columns = _app(
        [
            _detail_module(
                [
                    _column("if(seen < now(), 'past', 'due')", useXpathExpression=True),
                    _column("if(count < 3, 'few', 'many')", useXpathExpression=True),
                    _column("if(clock < 12, 'morning', 'later')", useXpathExpression=True),
                    # A literal spelled as a date and time is a moment, as Nova's reader types it; one spelled as a
                    # time of day is a time.
                    _column("if(seen < '2026-01-01T10:00:00Z', 'past', 'due')", useXpathExpression=True),
                    _column("if(count < '10:30', 'early', 'late')", useXpathExpression=True),
                ],
                case_type="visit",
                module_filter="count < 3",
            )
        ]
    )
    times = form(
        data="<t/><n/><p/>",
        model=f"""<bind nodeset="/data/t" type="xsd:time" constraint=". &gt; '08:00'"/>
          <bind nodeset="/data/n" type="xsd:int" constraint=". &gt; 0 and count(/data/t) &lt;= 1"/>
          <bind nodeset="/data/p" calculate="if({case_path}age &gt; 1, 1, 0)"/>""",
        body='<input ref="/data/t"/><input ref="/data/n"/>',
    )
    detail_keys = _app(
        [
            _detail_module(
                [_column(foo=1, calc_xpath=".")],
                short={"foo": 1, "custom_variables": None},
                long={"tabs": [{"doc_type": "DetailTab", "starting_index": 0, "isTab": True, "foo": 1}]},
            )
        ]
    )
    # HQ's build never writes a menu's ref_details, whose row holds the whole value.
    reference_keys = _app([_module(ref_details={"doc_type": "DetailPair", "short": {"foo": 1}, "long": {}})])
    form_keys = _app([_module([{**_form_json("none"), "bar": 1, "no_vellum": False}])])
    short = "/modules/0/case_details/short"
    nested = form(
        data="<asked><part/></asked><grp><inner/></grp><plain/>",
        body="""<input ref="/data/asked"/><group ref="/data/grp"><input ref="/data/grp/inner"/></group>
          <input ref="/data/plain"/>""",
    )
    rooted = form(
        data="<q/>",
        model="""<bind nodeset="/data" relevant="/data/q = 'yes'"/><bind nodeset="/data/q" relevant="true()"/>
          <bind nodeset="/data/." relevant="true()"/>""",
        body='<input ref="/data/q"/>',
    )

    def inserted_model_rows(ids, later):
        return form(
            data='<first/><rounds ids="" vellum:role="Repeat"><item jr:template=""/></rounds>',
            model=(
                '<bind nodeset="/data/first" type="xsd:string"/>'
                f"""<bind nodeset="/data/rounds/item" relevant="if(position() = 0, /data/first = 'yes', /data/first = '{later}')"/>"""
                f"""<setvalue event="xforms-ready" ref="/data/rounds/@ids" value="join(' ', '{ids}')"/>"""
            ),
            body='<input ref="/data/first"/><group><repeat nodeset="/data/rounds/item"/></group>',
        )

    inserted_role = f"{data}rounds[1]/@vellum:role"
    return {
        "questions/question-id-failing-the-grammar-or-meta-in-any-case": (
            refused("form", nodes, root_child, f"{data}_bad[1]"),
            refused("form", nodes, root_child, f"{data}meta[1]"),
            refused("form", ids, root_child, f"{data}bind[1]"),
            refused("form", ids, root_child, f"{data}parsererror[1]"),
            accepted("form", nodes, root_child, f"{data}good[1]"),
            accepted("form", ids, root_child, f"{data}Registration[1]"),
        ),
        "questions/two-sibling-data-nodes-with-one-name": (
            refused("form", nodes, root_child, f"{data}twin[2]"),
            accepted("form", nodes, root_child, f"{data}rows[2]"),  # a repeat's rows share their path
        ),
        "questions/hidden-value-with-children": (
            refused("form", nodes, root_child, f"{data}holder[1]"),
            accepted("form", nodes, root_child, f"{data}grp[1]"),  # a group's node
        ),
        "questions/a-question-other-than-a-group-or-repeat-whose-data-node-has": (
            refused("form", nested, root_child, f"{data}asked[1]"),
            accepted("form", nested, root_child, f"{data}grp[1]"),  # a group's node
            accepted("form", nested, root_child, f"{data}plain[1]"),  # a question with no child
            accepted("form", nodes, root_child, f"{data}holder[1]"),  # no control: the Hidden Value's class
        ),
        "questions/default-data-value-datavalue-instance-text": (
            refused("form", nodes, root_child, f"{data}filled[1]"),
            accepted("form", nodes, root_child, f"{data}empty[1]"),
        ),
        "questions/hand-written-case-block-without-vellum-role-incl-a-root-data": (
            refused("form", nodes, node, f"{data}hand[1]/{{{CASE_NS}}}case[1]"),
            accepted("form", nodes, node, f"{data}op[1]/{{{CASE_NS}}}case[1]"),
        ),
        "questions/attachment-inside-a-savetocase-block": (
            refused("form", nodes, node, f"{{{CASE_NS}}}case[1]/{{{CASE_NS}}}attachment[1]"),
            accepted("form", nodes, node, f"{data}other[1]/{data}attachment[1]"),
        ),
        "forms-and-case-writes/a-write-of-the-worker-s-record-to-a-key-no-worker-property-takes": (
            accepted("form", worker_block, node, f"{worker_row}external_id[1]"),
            accepted("form", worker_block, node, f"{worker_row}case_type[1]"),  # the retype's own class
            # HQ's server and Core keep the status leaf as a value of the case (eab3f92a).
            accepted("form", worker_block, node, f"{worker_row}status[1]"),
            accepted("form", worker_block, node, f"{worker_row}date_opened[1]"),  # Core's opening day (03a16f7e)
            accepted("form", worker_block, node, f"{worker_row}case_name[1]"),  # the case's own name
            accepted("form", worker_block, node, f"{worker_row}owner_id[1]"),  # and owner
            refused("form", worker_block, node, f"{worker_row}name[1]"),
            refused("form", worker_block, node, f"{worker_row}date-opened[1]"),
            accepted("form", worker_block, node, f"{worker_row}{LONG_KEY}[1]"),  # past the Data Dictionary's 255
            accepted("form", worker_block, node, f"{worker_row}team[1]"),  # a worker property's name
            accepted("form", worker_block, node, patient_row),  # another case's block
            accepted("app", worker_update("first_name"), "schema:UpdateCaseAction.update", usercase_map),
            accepted("app", worker_update("hq_user_id"), "schema:UpdateCaseAction.update", usercase_map),
            accepted("app", worker_update("external_id"), "schema:UpdateCaseAction.update", usercase_map),
            accepted("app", worker_load("first_name"), "schema:LoadUpdateAction.case_properties", load_map),
            accepted("app", worker_update("Status"), "schema:UpdateCaseAction.update", usercase_map),
            accepted("app", worker_update("team"), "schema:UpdateCaseAction.update", usercase_map),
            # HQ's build writes `name` as the case's name and `owner_id` as its owner.
            accepted("app", worker_update("name"), "schema:UpdateCaseAction.update", usercase_map),
            accepted("app", worker_update("owner_id"), "schema:UpdateCaseAction.update", usercase_map),
            accepted("app", worker_load("name"), "schema:LoadUpdateAction.case_properties", load_map),
            accepted("app", worker_update(LONG_KEY), "schema:UpdateCaseAction.update", usercase_map),
            accepted("app", worker_update("status"), "schema:UpdateCaseAction.update", usercase_map),  # the bar's
            accepted("app", worker_load("user_type"), "schema:LoadUpdateAction.case_properties", load_map),
            accepted("app", worker_load("team"), "schema:LoadUpdateAction.case_properties", load_map),
        ),
        "questions/a-savetocase-retype-of-the-worker-s-record": (
            refused("form", worker_block, node, f"{worker_row}case_type[1]"),  # the next user sync makes a second
            accepted("form", worker_block, node, f"{worker_row}name[1]"),
            accepted("form", worker_block, node, f"{worker_row}external_id[1]"),
            accepted("form", worker_block, node, patient_row),  # another case's block
        ),
        "questions/savetocase-update-key-nova-reserves-for-a-case-s-own-facts": (
            refused("form", reserved, node, f"{update_row}status[1]"),
            accepted("form", reserved, node, f"{update_row}size[1]", standing=manifest_usage.HELD),  # another name
            accepted("form", reserved, node, hand_row, standing=manifest_usage.HELD),  # a hand-written case block's
            # the worker's record's class
            accepted("form", worker_block, node, f"{worker_row}status[1]", standing=manifest_usage.HELD),
            accepted("form", reserved, node, f"{data}plain[1]/{data}status[1]", standing=manifest_usage.HELD),
        ),
        "questions/authored-data-meta-block": (
            refused("form", nodes, root_child, f"{data}meta[1]"),
            accepted("form", nodes, root_child, f"{data}metadata[1]"),
        ),
        "questions/a-root-question-commcare-usercase-in-a-form-with-usercase": (
            refused("app", usercase_app(usercase_update=usercase_update), root_child, f"{data}commcare_usercase[1]"),
            accepted("app", usercase_app(), root_child, f"{data}commcare_usercase[1]"),
            unsettled("form", usercase, root_child, f"{data}commcare_usercase[1]"),  # no form object says it
        ),
        "questions/choice-value-with-whitespace-empty-or-duplicated": (
            refused("form", choices, "xform:select1/item/value", "select1[1]/item[1]/value[1]"),
            accepted("form", choices, "xform:select1/item/value", "select1[1]/item[2]/value[1]"),
            refused("form", choices, "xform:select/item/value", "select[1]/item[2]/value[1]"),
        ),
        "questions/choice-value-read-as-an-instance": (
            refused("form", instance_choices, "xform:select1/item/value", "select1[1]/item[1]/value[1]"),
            accepted("form", instance_choices, "xform:select1/item/value", "select1[1]/item[2]/value[1]"),
            refused("form", instance_choices, "xform:select/item/value", "select[1]/item[1]/value[1]"),
            accepted("form", instance_choices, "xform:select/item/value", "select[1]/item[2]/value[1]"),
        ),
        "questions/jr-noaddremove-without-jr-count": (
            refused("form", repeats, "xform:repeat@jr:noAddRemove", "group[1]/repeat[1]/@jr:noAddRemove"),
            accepted("form", repeats, "xform:repeat@jr:noAddRemove", "group[2]/repeat[1]/@jr:noAddRemove"),
        ),
        "questions/user-controlled-repeat-inside-a-question-list-a-group-whose": (
            refused("form", repeats, "xform:repeat", "body[1]/group[3]/group[1]/repeat[1]"),
            accepted("form", repeats, "xform:repeat", "body[1]/group[4]/repeat[1]"),
        ),
        "questions/a-count-that-depends-on-the-rows-it-creates-through-calculations": (
            refused("form", counted, "xform:repeat@jr:count", "group[1]/repeat[1]/@jr:count", readings=True),
            accepted("form", counted, "xform:repeat@jr:count", "group[2]/repeat[1]/@jr:count", readings=True),
        ),
        "questions/model-iteration-repeat-nested-in-another-repeat-of-any-kind": (
            refused("form", iterations, role, f"{data}outer[1]/{data}iter[1]/@vellum:role"),
            accepted("form", iterations, role, f"{data}top[1]/@vellum:role"),
        ),
        "questions/model-iteration-repeat-allowing-insertion-after-a-hidden-first-row": (
            refused("form", inserted_model_rows("a b c", "no"), role, inserted_role),
            accepted("form", inserted_model_rows("a b c", "yes"), role, inserted_role),
            accepted("form", inserted_model_rows("a", "no"), role, inserted_role),
        ),
        "questions/model-iteration-repeat-under-an-ancestor-that-core-s-load-can": (
            # page's condition runs when /data/show is set to 'no' before late's query, and an answer can show it
            refused("form", iterations, role, f"{data}page[1]/{data}late[1]/@vellum:role", readings=True),
            accepted("form", iterations, role, f"{data}top[1]/@vellum:role", readings=True),
            accepted("form", iterations, role, f"{data}shown[1]/{data}early[1]/@vellum:role", readings=True),
            # worked's condition reads a calculation the load cannot settle: a worker-dependent condition is an
            # ordinary input, and only a suppression the load proves belongs to the class
            accepted("form", iterations, role, f"{data}worked[1]/{data}computed[1]/@vellum:role", readings=True),
        ),
        "questions/model-iteration-repeat-whose-query-reads-a-form-answer-that-is": (
            refused("form", iterations, role, f"{data}top[1]/@vellum:role", readings=True),  # /data/q, entered later
            accepted("form", iterations, role, f"{data}page[1]/{data}late[1]/@vellum:role", readings=True),
        ),
        "questions/relevance-bound-on-the-savetocase-node-itself": (
            refused("form", binds, "xform:model/bind@relevant", "bind[1]/@relevant"),
            accepted("form", binds, "xform:model/bind@relevant", "bind[2]/@relevant"),
        ),
        "questions/constraint-on-savetocase-case-leaves": (
            refused("form", binds, "xform:model/bind@constraint", "bind[3]/@constraint"),
            accepted("form", binds, "xform:model/bind@constraint", "bind[4]/@constraint"),
        ),
        "questions/create-case-id-live-calculate-outside-a-repeat": (
            refused("form", binds, "xform:model/bind@calculate", "bind[5]/@calculate"),
            accepted("form", binds, "xform:model/bind@calculate", "bind[6]/@calculate"),  # an update's case id
        ),
        "questions/bind-calculate-on-a-visible-question": (
            refused("form", binds, "xform:model/bind@calculate", "bind[7]/@calculate"),
            accepted("form", binds, "xform:model/bind@calculate", "bind[8]/@calculate"),
        ),
        "questions/bind-whose-path-names-the-data-root-itself-data-data-or-a": (
            refused("form", rooted, "xform:model/bind@nodeset", "bind[1]/@nodeset"),
            refused("form", rooted, "xform:model/bind@nodeset", "bind[3]/@nodeset"),
            accepted("form", rooted, "xform:model/bind@nodeset", "bind[2]/@nodeset"),
        ),
        "questions/bind-on-an-attribute-path-not-owned-by-a-plugin-savetocase-model": (
            refused("form", binds, "xform:model/bind@nodeset", "bind[9]/@nodeset"),
            accepted("form", binds, "xform:model/bind@nodeset", "bind[5]/@nodeset"),  # SaveToCase's own
        ),
        "questions/savetocase-create-close-or-link-of-commcare-user-or-type-user": (
            refused(
                "form", users, "vellum-markup:model/instance//*@vellum:case_type", f"{data}u1[1]/@vellum:case_type"
            ),
            accepted(
                "form", users, "vellum-markup:model/instance//*@vellum:case_type", f"{data}u2[1]/@vellum:case_type"
            ),
        ),
        "questions/a-second-default-setvalue-on-one-question": (
            refused("form", defaults, "xform:setvalue", "model[1]/setvalue[2]"),
            accepted("form", defaults, "xform:setvalue", "model[1]/setvalue[1]"),
        ),
        "questions/default-setvalues-in-an-order-a-save-in-the-form-builder-changes": (
            refused("form", reordered, "xform:setvalue", "model[1]/setvalue[1]", readings=True),
            refused("form", reordered, "xform:setvalue", "model[1]/setvalue[2]", readings=True),
            accepted("form", reordered, "xform:setvalue", "model[1]/setvalue[3]", readings=True),
        ),
        "questions/data-root-uiversion-other-than-1-or-absent": (
            refused("form", nodes, "xform:model/instance/*", f"instance[1]/{data}data[1]"),
            accepted("form", versioned, "xform:model/instance/*", f"instance[1]/{data}data[1]"),
        ),
        "questions/requiredcondition-differing-from-a-present-non-false-required": tuple(
            make(
                "form",
                required,
                "vellum-markup:bind@vellum:requiredCondition",
                f"bind[{n}]/@vellum:requiredCondition",
                readings=True,
            )
            for make, n in (
                (refused, 1),
                (accepted, 2),  # #form/c is /data/c
                (accepted, 3),  # the same condition, spelled with other white space
                (accepted, 4),  # #case/risk through the form's hashtag transform
                (refused, 5),  # a string holding a hashtag's text is no hashtag
                (unsettled, 6),  # a hashtag Vellum places nowhere
            )
        ),
        "questions/validation-message-without-a-validation-condition": (
            refused("form", messages, "xform:model/bind@jr:constraintMsg", "bind[1]/@jr:constraintMsg", readings=True),
            accepted("form", messages, "xform:model/bind@jr:constraintMsg", "bind[2]/@jr:constraintMsg", readings=True),
            unsettled(
                "form", messages, "xform:model/bind@jr:constraintMsg", "bind[5]/@jr:constraintMsg", readings=True
            ),
        ),
        "questions/literal-jr-constraintmsg-text-no-itext": (
            refused("form", messages, "xform:model/bind@jr:constraintMsg", "bind[3]/@jr:constraintMsg", readings=True),
            accepted("form", messages, "xform:model/bind@jr:constraintMsg", "bind[2]/@jr:constraintMsg", readings=True),
            accepted(
                "form",
                _protected_form(),
                "xform:model/bind@jr:constraintMsg",
                "bind[1]/@jr:constraintMsg",
                readings=True,
            ),
        ),
        "questions/bind-readonly": (
            refused(
                "form",
                _form(data="<q/>", model='<bind nodeset="/data/q" readonly="true()"/>', body='<input ref="/data/q"/>'),
                "xform:model/bind@readonly",
                "bind[1]/@readonly",
            ),
            accepted("form", _protected_form(), "xform:model/bind@readonly", "bind[2]/@readonly", readings=True),
        ),
        "questions/undeclared-choice-instance-outside-hq-scan": (
            refused("form", unscanned_itemsets, "xform:select1/itemset@nodeset", "select1[1]/itemset[1]/@nodeset"),
            refused("form", unscanned_itemsets, "xform:select/itemset@nodeset", "select[1]/itemset[1]/@nodeset"),
            *(accepted("form", unscanned_itemsets, "xform:select1/itemset@nodeset", f"select1[{i}]/itemset[1]/@nodeset")
              for i in (2, 3)),
        ),
        "questions/itemset-introduces-an-unbound-repeat": (
            refused("form", main_itemsets, "xform:select1/itemset@nodeset", "select1[1]/itemset[1]/@nodeset"),
            refused("form", main_itemsets, "xform:select/itemset@nodeset", "select[1]/itemset[1]/@nodeset"),
            *(accepted("form", main_itemsets, "xform:select1/itemset@nodeset", f"select1[{i}]/itemset[1]/@nodeset")
              for i in (2, 3, 4)),
        ),
        "questions/itemset-position-called-on-a-number": (
            refused("form", positioned_itemsets, "xform:select1/itemset@nodeset", "select1[1]/itemset[1]/@nodeset"),
            refused("form", positioned_itemsets, "xform:select/itemset@nodeset", "select[1]/itemset[1]/@nodeset"),
            *(accepted("form", positioned_itemsets, "xform:select1/itemset@nodeset", f"select1[{i}]/itemset[1]/@nodeset")
              for i in (2, 3, 4, 5)),
        ),
        "questions/itemset-label-jr-itext-field": (
            refused(
                "form",
                itemsets,
                "xform:select1/itemset/label@ref",
                "select1[1]/itemset[1]/label[1]/@ref",
                readings=True,
            ),
            accepted(
                "form",
                itemsets,
                "xform:select1/itemset/label@ref",
                "select1[2]/itemset[1]/label[1]/@ref",
                readings=True,
            ),
        ),
        "questions/lookup-choice-reference-the-form-editor-cannot-keep": (
            refused("form", lookup_refs, "xform:select1/itemset/label@ref", "select1[1]/itemset[1]/label[1]/@ref"),
            accepted("form", lookup_refs, "xform:select1/itemset/label@ref", "select1[2]/itemset[1]/label[1]/@ref"),
            refused("form", lookup_refs, "xform:select1/itemset/value@ref", "select1[1]/itemset[1]/value[1]/@ref"),
            accepted("form", lookup_refs, "xform:select1/itemset/value@ref", "select1[2]/itemset[1]/value[1]/@ref"),
            # one non-ASCII field or attribute step, which the form builder compares with the table's names as text
            accepted("form", lookup_refs, "xform:select1/itemset/label@ref", "select1[3]/itemset[1]/label[1]/@ref"),
            accepted("form", lookup_refs, "xform:select1/itemset/value@ref", "select1[3]/itemset[1]/value[1]/@ref"),
            # a jr:itext label is questions/itemset-label-jr-itext-field's, never this class's
            accepted(
                "form",
                itemsets,
                "xform:select1/itemset/label@ref",
                "select1[1]/itemset[1]/label[1]/@ref",
                readings=True,
            ),
        ),
        "questions/markdown-form-differing-from-the-default-text": (
            refused("form", translations, "itext-form:core/markdown", "translation[1]/text[1]/value[2]/@form"),
            accepted("form", translations, "itext-form:core/markdown", "translation[1]/text[2]/value[2]/@form"),
            # the value's own form attribute takes the class of the form it names
            refused("form", translations, VALUE_FORM, "translation[1]/text[1]/value[2]/@form"),
            accepted("form", translations, VALUE_FORM, "translation[1]/text[2]/value[2]/@form"),
            # a hint's differing copy is questions/hint-markdown-form's; the label's beside it stays refused
            accepted(
                "form", hinted, "itext-form:core/markdown", "translation[1]/text[1]/value[2]/@form", readings=True
            ),
            refused("form", hinted, "itext-form:core/markdown", "translation[1]/text[2]/value[2]/@form", readings=True),
        ),
        "questions/a-label-with-a-markdown-form-in-some-languages-only-as-hq-s-bulk": (
            # fr's text beside no copy is A, en's copy B: fr's hierarchy and its question show two texts
            refused("form", translations, "itext-form:core/markdown", "translation[1]/text[1]/value[2]/@form"),
            accepted("form", translations, "itext-form:core/markdown", "translation[1]/text[2]/value[2]/@form"),
            # fr's text is en's copy, or a blank filled from en's text: one text in every language
            accepted("form", copied, "itext-form:core/markdown", "translation[1]/text[1]/value[2]/@form"),
            accepted("form", copied, "itext-form:core/markdown", "translation[1]/text[3]/value[2]/@form"),
            # a copy the default lacks
            refused("form", copied, "itext-form:core/markdown", "translation[2]/text[2]/value[2]/@form"),
            # a copy beside no text of its own: en's text, one text; another, two
            accepted("form", copied, "itext-form:core/markdown", "translation[1]/text[4]/value[2]/@form"),
            refused("form", copied, "itext-form:core/markdown", "translation[1]/text[5]/value[2]/@form"),
            # a removed language's stale text is no language's; the app's first language is the default
            accepted("app", relanguaged, "itext-form:core/markdown", "translation[1]/text[1]/value[2]/@form"),
            accepted("app", relanguaged, "itext-form:core/markdown", "translation[2]/text[2]/value[2]/@form"),
            refused("app", relanguaged, "itext-form:core/markdown", "translation[1]/text[3]/value[2]/@form"),
            refused("form", translations, VALUE_FORM, "translation[1]/text[1]/value[2]/@form"),
            accepted("form", copied, VALUE_FORM, "translation[1]/text[1]/value[2]/@form"),
        ),
        "questions/an-explicitly-blank-value-in-the-first-language-where-another-holds-text": (
            # fr is the app's first language: its blank t3 beside en's text is refused; en's blank t4 is no first's
            refused("app", translated, "xform:model/itext/translation/text/value", "translation[2]/text[3]/value[1]"),
            accepted("app", translated, "xform:model/itext/translation/text/value", "translation[1]/text[4]/value[1]"),
            # en is first: its blank t4 has no other app language's text (es is no app language here)
            accepted(
                "app", in_two_languages, "xform:model/itext/translation/text/value", "translation[1]/text[4]/value[1]"
            ),
            accepted(
                "app", in_two_languages, "xform:model/itext/translation/text/value", "translation[2]/text[3]/value[1]"
            ),
            unsettled(
                "form", translations, "xform:model/itext/translation/text/value", "translation[2]/text[3]/value[1]"
            ),
        ),
        "questions/a-markdown-form-in-a-form-whose-text-formatting-is-off": (
            refused(
                "form",
                formatting_off,
                "itext-form:core/markdown",
                "translation[1]/text[1]/value[2]/@form",
                readings=True,
            ),
            accepted(
                "form",
                formatting_off,
                "itext-form:core/markdown",
                "translation[1]/text[2]/value[2]/@form",
                readings=True,
            ),
            accepted("form", hinted, "itext-form:core/markdown", "translation[1]/text[2]/value[2]/@form"),
            refused("form", formatting_off, VALUE_FORM, "translation[1]/text[1]/value[2]/@form", readings=True),
            accepted("form", formatting_off, VALUE_FORM, "translation[1]/text[2]/value[2]/@form", readings=True),
        ),
        "questions/itext-entry-referenced-only-from-jr-itext-in-an-expression": (
            refused("form", messages, "xform:model/itext/translation/text@id", "text[6]/@id", readings=True),  # extra
            accepted("form", messages, "xform:model/itext/translation/text@id", "text[3]/@id", readings=True),
            # lit: only a string's text names it
            accepted("form", messages, "xform:model/itext/translation/text@id", "text[4]/@id", readings=True),
        ),
        "questions/itext-pragma-entries-pragma-form-descriptor-pragma-skip-full": (
            refused("form", messages, "xform:model/itext/translation/text@id", "text[7]/@id", readings=True),
            accepted("form", messages, "xform:model/itext/translation/text@id", "text[3]/@id", readings=True),
        ),
        "questions/an-appearance-holding-such-whitespace-that-some-runtime-reads": (
            refused("form", appearances, "xform:select1@appearance", "select1[1]/@appearance"),
            accepted("form", appearances, "xform:select1@appearance", "select1[2]/@appearance"),
        ),
        "questions/any-other-multi-token-string-holding-a-token-no-runtime-reads-on": (
            refused("form", appearances, "xform:select1@appearance", "select1[3]/@appearance"),
            accepted("form", appearances, "xform:select1@appearance", "select1[2]/@appearance"),
            # d: the rest, ``minimal hint-as-placeholder``, is read as written, so ``foo`` drops with no reading moved.
            accepted("form", appearances, "xform:select1@appearance", "select1[4]/@appearance"),
        ),
        "questions/a-case-variant-of-numeric-short-or-ethiopian-as-the-whole": (
            refused("form", keypads, "appearance:android/numeric", "input[2]/@appearance"),
            accepted("form", keypads, "appearance:android/numeric", "input[1]/@appearance"),  # Nova's Phone Number
            refused("form", keypads, "appearance:android/short", "input[4]/@appearance"),
            accepted("form", keypads, "appearance:android/short", "input[3]/@appearance"),
            refused("form", keypads, "appearance:android/ethiopian", "input[6]/@appearance"),
            accepted("form", keypads, "appearance:android/ethiopian", "input[5]/@appearance"),
        ),
        "questions/any-other-bind-id-named-by-a-control-s-bind": (
            refused("form", bound, "xform:input@bind", "body[1]/input[2]/@bind"),
            refused("form", bound, "xform:model/bind@id", "bind[3]/@id"),
            accepted("form", bound, "xform:input@bind", "body[1]/input[1]/@bind"),  # the path from the root
            accepted("form", bound, "xform:input@bind", "group[1]/input[1]/@bind"),  # the path from its group
        ),
        "questions/label-big-image": (
            refused("form", images, "itext-form:android/big-image", "text[1]/value[2]/@form", readings=True),
            accepted("form", images, "itext-form:android/big-image", "text[2]/value[2]/@form", readings=True),
            refused("form", images, VALUE_FORM, "text[1]/value[2]/@form", readings=True),
            accepted("form", images, VALUE_FORM, "text[2]/value[2]/@form", readings=True),
        ),
        "questions/choice-big-image": (
            refused("form", images, "itext-form:android/big-image", "text[2]/value[2]/@form", readings=True),
            accepted("form", images, "itext-form:android/big-image", "text[1]/value[2]/@form", readings=True),
            refused("form", images, VALUE_FORM, "text[2]/value[2]/@form", readings=True),
            accepted("form", images, VALUE_FORM, "text[1]/value[2]/@form", readings=True),
        ),
        "expressions-and-data/case-module-slug-unrelated-parent-select-case": (
            refused("app", slug_cases, "hashtag:#case", "/modules/0/forms/0/form_filter"),
            accepted("app", slug_cases, "hashtag:#case", "/modules/0/forms/1/form_filter"),
        ),
        "expressions-and-data/here-in-a-form": (
            refused("form", functions, "jr-handler:here", "bind[1]/@calculate", readings=True),
            accepted("suite", here_suite, "jr-handler:here", "xpath[1]/@function", readings=True),
        ),
        "expressions-and-data/session-context-window-width-in-form-logic": (
            refused(
                "form", window_width, "session-path:session/context/window_width", "bind[1]/@calculate", readings=True
            ),
            accepted(
                "suite",
                window_width_suite,
                "session-path:session/context/window_width",
                "xpath[1]/@function",
                readings=True,
            ),
        ),
        "expressions-and-data/jr-choice-name-on-a-lookup-itemset-select": (
            refused("form", functions, "jr-handler:jr:choice-name", "bind[2]/@calculate", readings=True),
            accepted("form", functions, "jr-handler:jr:choice-name", "bind[3]/@calculate", readings=True),
        ),
        "expressions-and-data/ledgerdb-vellum-id-ledger": (
            refused("form", ledger_sources, "instance-source:ledgerdb", "instance[4]/@src", readings=True),
            accepted("form", ledger_sources, "instance-source:ledgerdb", "instance[5]/@src", readings=True),
        ),
        "expressions-and-data/declared-and-referenced-instance-with-an-unrecognized-src": (
            refused("form", sources, "instance-source:(none)", "instance[4]/@src", readings=True),
            accepted("form", sources, "instance-source:(none)", "instance[5]/@src", readings=True),
        ),
        "expressions-and-data/after-a-named-step-data-a-b": (
            refused("form", steps, "xpath-token:DBL_DOT", "bind[1]/@calculate", readings=True),
            accepted("form", steps, "xpath-token:DBL_DOT", "bind[2]/@calculate", readings=True),
        ),
        "expressions-and-data/or-with-a-time-on-either-side-a-time-answer-property-or-string": (
            refused("form", times, "xpath-expr:XPathCmpExpr", "bind[1]/@constraint", readings=True),
            accepted("form", times, "xpath-expr:XPathCmpExpr", "bind[2]/@constraint", readings=True),
            unsettled("form", times, "xpath-expr:XPathCmpExpr", "bind[3]/@calculate", readings=True),  # a case's
            accepted("suite", SYSTEM_DATES_SUITE, "xpath-expr:XPathCmpExpr", "menu[1]/@relevant", readings=True),
            unsettled("suite", SYSTEM_DATES_SUITE, "xpath-expr:XPathCmpExpr", "menu[2]/@relevant", readings=True),
            *(
                Shape(
                    export,
                    source,
                    "xpath-expr:XPathCmpExpr",
                    f"{element}[{index}]/@{attribute}",
                    verdict,
                    readings=True,
                    case_types=CASE_PROPERTY_TYPES,
                )
                for export, source, element, attribute in (
                    ("suite", CASE_PROPERTY_SUITE, "datum", "nodeset"),
                    ("form", CASE_PROPERTY_FORM, "bind", "calculate"),
                )
                for index, verdict in enumerate(
                    # Only the clock belongs to this class. Dates and times keep their bare comparison.
                    (False, True, False, False, None, None, None, False, None, None, None, None, False),
                    start=1,
                )
            ),
            accepted(
                "form",
                CASE_QUERY_COUNT_FORM,
                "xpath-expr:XPathCmpExpr",
                "bind[1]/@relevant",
                readings=True,
                case_types=CASE_PROPERTY_TYPES,
            ),
            *(
                unsettled(
                    "form",
                    CASE_PROPERTY_COLLISION_FORM,
                    "xpath-expr:XPathCmpExpr",
                    f"bind[{index}]/@relevant",
                    readings=True,
                    case_types=CASE_PROPERTY_TYPES,
                )
                for index in range(1, len(CASE_PROPERTY_COLLISION_PATHS) + 1)
            ),
            # An old control has no caseTypes metadata, so even the otherwise scoped read remains undecided.
            unsettled("suite", CASE_PROPERTY_SUITE, "xpath-token:LT", "datum[1]/@nodeset", readings=True),
            unsettled("form", CASE_PROPERTY_FORM, "xpath-token:LT", "bind[1]/@calculate", readings=True),
            refused(
                "suite",
                CASE_PROPERTY_SUITE,
                "xpath-token:LT",
                "datum[2]/@nodeset",
                readings=True,
                case_types=CASE_PROPERTY_TYPES,
            ),
            *(
                Shape(
                    "app",
                    time_columns,
                    "xpath-expr:XPathCmpExpr",
                    where,
                    verdict,
                    readings=True,
                    case_types=CASE_PROPERTY_TYPES,
                )
                for where, verdict in (
                    # A date and time against now() is two moments, which Nova compares as such.
                    ("/case_details/short/columns/0/field", False),
                    ("/case_details/short/columns/1/field", False),
                    ("/case_details/short/columns/2/field", True),
                    ("/case_details/short/columns/3/field", False),
                    ("/case_details/short/columns/4/field", True),
                    ("/modules/0/module_filter", None),
                )
            ),
            unsettled(
                "app", time_columns, "xpath-expr:XPathCmpExpr", "/case_details/short/columns/0/field", readings=True
            ),
        ),
        "questions/data-parent-crossing-a-repeat": (
            refused("form", parents, "xform:input@ref", "repeat[1]/input[1]/@ref"),
            accepted("form", parents, "xform:input@ref", "body[1]/input[1]/@ref"),
        ),
        "questions/data-parent-at-the-form-root-under-a-grouped-control": (
            refused("form", held_parents, "xform:input@ref", "body[1]/group[1]/input[1]/@ref"),
            accepted("form", held_parents, "xform:input@ref", "body[1]/group[2]/input[1]/@ref"),
            accepted("form", parents, "xform:input@ref", "body[1]/input[1]/@ref"),
        ),
        "questions/data-parent-on-a-group-or-repeat": (
            refused("form", held_parents, "xform:group@ref", "body[1]/group[3]/group[1]/@ref"),
            accepted("form", iteration_parent, "xform:repeat@nodeset", "group[1]/repeat[1]/@nodeset"),
            accepted("form", held_parents, "xform:group@ref", "body[1]/group[1]/@ref"),
        ),
        "expressions-and-data/inline-instance-content-inside-instance-no-src": (
            refused("form", inline, "xform:model/instance@id", "instance[4]/@id"),
            accepted("form", inline, "xform:model/instance@id", "instance[2]/@id"),
        ),
        "expressions-and-data/more-than-one-instance-without-an-id": (
            refused("form", unnamed, "xform:model/instance", "model[1]/instance[4]"),
            accepted("form", unnamed, "xform:model/instance", "model[1]/instance[1]"),
            refused("form", instance_question, "xform:model/instance", "model[1]/instance[1]"),
            accepted("form", inline, "xform:model/instance", "model[1]/instance[1]"),
        ),
        "expressions-and-data/session-data-supply-point-id-anywhere-except-in-an-advanced-form": (
            refused("app", supplied, "session-path:session/data/*", "bind[1]/@calculate", readings=True),
            accepted("app", supplied, "session-path:session/data/*", "bind[2]/@calculate", readings=True),
            refused("app", supplied_slots, "session-path:session/data/*", "/modules/0/module_filter", readings=True),
            accepted("app", supplied_slots, "session-path:session/data/*", "/form_links/0/xpath", readings=True),
            accepted("app", supplied_slots, "session-path:session/data/*", "/modules/1/module_filter", readings=True),
        ),
        "expressions-and-data/session-data-datum-the-entry-does-not-supply": (
            refused("suite", SESSION_DATUMS_SUITE, "session-path:session/data/*", "datum[1]/@nodeset", readings=True),
            accepted("suite", SESSION_DATUMS_SUITE, "session-path:session/data/*", "datum[2]/@nodeset", readings=True),
            accepted(
                "suite",
                SESSION_DATUMS_SUITE,
                "session-path:session/data/*",
                "field[1]/template[1]/text[1]/xpath[1]/@function",
                readings=True,
            ),
            refused(
                "suite",
                SESSION_DATUMS_SUITE,
                "session-path:session/data/*",
                "field[2]/template[1]/text[1]/xpath[1]/@function",
                readings=True,
            ),
            accepted(
                "suite",
                SESSION_LAUNCH_SUITE,
                "session-path:session/data/*",
                "remote-request[1]/session[1]/query[1]/data[2]/@ref",
                readings=True,
            ),
            refused(
                "suite",
                SESSION_LAUNCH_SUITE,
                "session-path:session/data/*",
                "remote-request[1]/session[1]/query[1]/data[3]/@ref",
                readings=True,
            ),
            accepted(
                "suite",
                SESSION_LAUNCH_SUITE,
                "session-path:session/data/*",
                "remote-request[2]/session[1]/datum[1]/@function",
                readings=True,
            ),
            accepted(
                "suite",
                SESSION_LAUNCH_SUITE,
                "session-path:session/data/*",
                "entry[2]/stack[1]/create[1]/@if",
                readings=True,
                uses=2,
            ),
            refused(
                "suite",
                SESSION_LAUNCH_SUITE,
                "session-path:session/data/*",
                "entry[2]/stack[1]/create[2]/@if",
                readings=True,
            ),
            accepted(
                "suite",
                SESSION_LAUNCH_SUITE,
                "session-path:session/data/*",
                "entry[2]/stack[1]/create[1]/datum[1]/@value",
                readings=True,
            ),
            refused(
                "suite",
                SESSION_LAUNCH_SUITE,
                "session-path:session/data/*",
                "entry[2]/stack[1]/create[3]/datum[1]/@value",
                readings=True,
            ),
            accepted(
                "suite",
                GROUPED_ROOT_CHILD_SUITE,
                "session-path:session/data/*",
                "entry[2]/session[1]/datum[1]/@function",
                readings=True,
            ),
            accepted(
                "suite",
                GROUPED_ROOT_CHILD_SUITE,
                "session-path:session/data/*",
                "entry[2]/stack[1]/create[1]/datum[1]/@value",
                readings=True,
            ),
            refused(
                "suite",
                GROUPED_ROOT_CHILD_BESIDE_REGISTRATION_SUITE,
                "session-path:session/data/*",
                "entry[3]/session[1]/datum[1]/@function",
                readings=True,
            ),
            refused(
                "suite",
                GROUPED_ROOT_CHILD_BESIDE_REGISTRATION_SUITE,
                "session-path:session/data/*",
                "entry[3]/stack[1]/create[1]/datum[1]/@value",
                readings=True,
            ),
        ),
        "expressions-and-data/var-in-a-form-expression": (
            refused("form", variables, "xpath-token:VAR", "bind[1]/@calculate", readings=True),
            accepted("suite", VARIABLES_SUITE, "xpath-token:VAR", "menu[1]/@relevant", readings=True),
            accepted("app", slot_variables, "xpath-token:VAR", "/modules/0/module_filter", readings=True),
        ),
        "menus-and-case-lists/any-other-undeclared-key": (
            refused("app", detail_keys, "schema:Detail.<undeclared>", f"{short}/foo"),
            accepted("app", reference_keys, "schema:Detail.<undeclared>", "/ref_details/short/foo"),
            accepted("app", detail_keys, "schema:Detail.<undeclared>", f"{short}/custom_variables"),
            refused("app", detail_keys, "schema:DetailColumn.<undeclared>", f"{short}/columns/0/foo"),
            accepted("app", detail_keys, "schema:DetailColumn.<undeclared>", f"{short}/columns/0/calc_xpath"),
            refused("app", detail_keys, "schema:DetailTab.<undeclared>", "/modules/0/case_details/long/tabs/0/foo"),
            accepted("app", detail_keys, "schema:DetailTab.<undeclared>", "/modules/0/case_details/long/tabs/0/isTab"),
        ),
        "forms-and-case-writes/any-other-undeclared-key": (
            refused("app", form_keys, "schema:Form.<undeclared>", "/modules/0/forms/0/bar"),
            accepted("app", form_keys, "schema:Form.<undeclared>", "/modules/0/forms/0/no_vellum"),
        ),
    }


def _localized_media():
    """The two refused shapes of a question's media by language, each beside a translated file a worker can be
    shown. ``q1``'s French image the default English lacks; ``q2``'s English image beside a blank French one;
    ``q3``'s two distinct files, and ``q4``'s English file French inherits, both held."""
    media = _form(
        data="<q/>",
        model="""<itext><translation lang="en" default="">
            <text id="q1"><value>A</value></text>
            <text id="q2"><value>B</value><value form="image">jr://file/commcare/b.png</value></text>
            <text id="q3"><value>C</value><value form="image">jr://file/commcare/c.png</value></text>
            <text id="q4"><value>D</value><value form="image">jr://file/commcare/d.png</value></text></translation>
          <translation lang="fr">
            <text id="q1"><value>A</value><value form="image">jr://file/commcare/a.png</value></text>
            <text id="q2"><value>B</value><value form="image"/></text>
            <text id="q3"><value>C</value><value form="image">jr://file/commcare/e.png</value></text>
            <text id="q4"><value>D</value></text></translation></itext>""",
        body="""<input ref="/data/q"><label ref="jr:itext('q1')"/></input>""",
    )
    image = "itext-form:core/image"
    return {
        "questions/media-form-missing-in-default-language": (
            refused("form", media, image, "translation[2]/text[1]/value[2]/@form"),
            refused("form", media, VALUE_FORM, "translation[2]/text[1]/value[2]/@form"),
            accepted("form", media, image, "translation[1]/text[3]/value[2]/@form"),
            accepted("form", media, image, "translation[1]/text[4]/value[2]/@form"),
        ),
        "questions/empty-media-form-beside-a-translated-file": (
            refused("form", media, image, "translation[1]/text[2]/value[2]/@form"),
            refused("form", media, image, "translation[2]/text[2]/value[2]/@form"),
            accepted("form", media, image, "translation[2]/text[3]/value[2]/@form"),
            accepted("form", media, image, "translation[1]/text[4]/value[2]/@form"),
        ),
    }


def _per_rows():
    """Web Apps' per-row token on each control, beside the count Nova writes: ``2-per-row`` (a) and a date's
    ``ethiopian 2-per-row`` (d), held; a token whose text before its first ``-`` holds no leading digits (b, and the
    select's ``compact2-per-row``); a text input's token holding ``receive`` (c) and a select's holding a value
    Android matches inside it (``2-compact3-per-row``); a group wrapping a repeat with ``2-per-row-repeat`` (held)
    and ``x2-per-row-repeat``, whose head ends in a digit and starts with none."""
    rows = _form(
        data='<a/><b/><c/><d/><e/><f/><g/><r jr:template=""><q/></r><s jr:template=""><q/></s>',
        model="""<bind nodeset="/data/a" type="xsd:string"/><bind nodeset="/data/b" type="xsd:string"/>
          <bind nodeset="/data/c" type="xsd:string"/><bind nodeset="/data/d" type="xsd:date"/>""",
        body="""<input ref="/data/a" appearance="2-per-row"/><input ref="/data/b" appearance="x2-per-row"/>
          <input ref="/data/c" appearance="2receive3-per-row"/><input ref="/data/d" appearance="ethiopian 2-per-row"/>
          <select1 ref="/data/e" appearance="compact2-per-row"><item><value>x</value></item></select1>
          <select1 ref="/data/f" appearance="2-compact3-per-row"><item><value>x</value></item></select1>
          <select1 ref="/data/g" appearance="2-per-row"><item><value>x</value></item></select1>
          <group appearance="2-per-row-repeat"><repeat nodeset="/data/r"><input ref="/data/r/q"/></repeat></group>
          <group appearance="x2-per-row-repeat"><repeat nodeset="/data/s"><input ref="/data/s/q"/></repeat></group>""",
    )
    row = "appearance:web-apps/\\d+-per-row(\\s|$)"
    repeat = "appearance:web-apps/\\d+-per-row-repeat(\\s|$)"
    return {
        "questions/a-per-row-token-the-first-token-web-apps-per-row-pattern-matches-does": (
            refused("form", rows, row, "input[2]/@appearance"),
            refused("form", rows, row, "select1[1]/@appearance"),
            refused("form", rows, repeat, "group[2]/@appearance"),
            accepted("form", rows, row, "input[1]/@appearance"),
            accepted("form", rows, row, "input[4]/@appearance"),
            accepted("form", rows, row, "select1[2]/@appearance"),
            accepted("form", rows, repeat, "group[1]/@appearance"),
        ),
        "questions/a-per-row-token-the-first-token-web-apps-per-row-pattern-matches-starts": (
            refused("form", rows, row, "input[3]/@appearance"),
            refused("form", rows, row, "select1[2]/@appearance"),
            accepted("form", rows, row, "input[1]/@appearance"),
            accepted("form", rows, row, "input[4]/@appearance"),
            accepted("form", rows, row, "select1[3]/@appearance"),
            accepted("form", rows, repeat, "group[1]/@appearance"),
        ),
    }


def _label_texts():
    """The refused shape of a question label's other texts: ``q1``'s French ``long`` and ``tts`` forms the default
    English lacks; ``q2``'s ``qrcode`` form English holds and French inherits, held."""
    texts = _form(
        data="<q/>",
        model="""<itext><translation lang="en" default="">
            <text id="q1"><value>A</value></text>
            <text id="q2"><value>B</value><value form="qrcode">B-1</value></text></translation>
          <translation lang="fr">
            <text id="q1"><value>A</value><value form="long">Plus long</value><value form="tts">Dire A</value></text>
            <text id="q2"><value>B</value></text></translation></itext>""",
        body="""<input ref="/data/q"><label ref="jr:itext('q1')"/></input>""",
    )
    video = _form(
        data="<q/><r/><s/><t/>",
        model="""<itext><translation lang="en" default="">
          <text id="blank"><value/><value form="video-inline">jr://file/commcare/example.mp4</value></text>
          <text id="ordinary"><value>Help</value><value form="video-inline">jr://file/commcare/example.mp4</value></text>
          <text id="caption"><value/><value form="video-inline">jr://file/commcare/example.mp4</value></text>
          <text id="markdown"><value/><value form="video-inline">jr://file/commcare/example.mp4</value>
            <value form="markdown">Real help</value></text>
          <text id="ordinary-video"><value/><value form="video-inline">jr://file/commcare/example.mp4</value>
            <value form="video">jr://file/commcare/example.mp4</value></text>
          </translation></itext>""",
        body="""<input ref="/data/q"><label ref="jr:itext('caption')"/><help ref="jr:itext('blank')"/></input>
          <input ref="/data/r"><help ref="jr:itext('ordinary')"/></input>
          <input ref="/data/s"><help ref="jr:itext('markdown')"/></input>
          <input ref="/data/t"><help ref="jr:itext('ordinary-video')"/></input>""",
    )
    inline = "itext-form:android/video-inline"
    return {
        "questions/video-inline-as-the-only-content-of-a-help-text": (
            refused("form", video, inline, "translation[1]/text[1]/value[2]/@form"),
            accepted("form", video, inline, "translation[1]/text[2]/value[2]/@form"),
            accepted("form", video, inline, "translation[1]/text[3]/value[2]/@form"),
            accepted("form", video, inline, "translation[1]/text[4]/value[2]/@form"),
            accepted("form", video, inline, "translation[1]/text[5]/value[2]/@form"),
        ),
        "questions/long-qrcode-or-tts-form-missing-in-default-language": (
            refused("form", texts, "itext-form:core/long", "translation[2]/text[1]/value[2]/@form"),
            refused("form", texts, "itext-form:android/tts", "translation[2]/text[1]/value[3]/@form"),
            refused("form", texts, VALUE_FORM, "translation[2]/text[1]/value[2]/@form"),
            accepted("form", texts, "itext-form:android/qrcode", "translation[1]/text[2]/value[2]/@form"),
        ),
    }


_LONG_TEXT_KEY = "itext-form:core/long"
_LONG_TEXT_PLACE = "translation[1]/text[1]/value[2]/@form"
_LONG_LABEL = '<input ref="/data/q"><label ref="jr:itext( &quot;wording&quot; )"/></input>'
_LONG_CONTAINER = '<group ref="/data/g"><label ref="jr:itext(&apos;wording&apos;)"/></group>'
_LONG_HELP = '<input ref="/data/q"><help ref="jr:itext(&apos;wording&apos;)"/></input>'
_LONG_CHOICE = (
    '<select1 ref="/data/q"><item><label ref="jr:itext(&apos;wording&apos;)"/>'
    '<value>choice</value></item></select1>'
)
_LONG_MESSAGE = '<bind nodeset="/data/q" constraint="required(.)" jr:constraintMsg="jr:itext(&apos;wording&apos;)"/>'
_LONG_CAPTION = '<repeat nodeset="/data/g"><jr:addCaption ref="jr:itext(&apos;wording&apos;)"/></repeat>'


def _long_text_source(body, extra_model=""):
    return _form(
        data="<q/><g/>",
        model=extra_model + """<itext><translation lang="en" default="">
          <text id="wording"><value>Short</value><value form="long">Long text</value></text>
        </translation></itext>""",
        body=body,
    )


@pytest.mark.parametrize(("body", "extra_model", "entry"), [
    (_LONG_LABEL, "", "long-form"),
    (_LONG_LABEL + _LONG_LABEL.replace("/data/q", "/data/q2"), "", "long-form"),
    (_LONG_CONTAINER, "", "long-form-on-a-group-or-repeat-label"),
    (_LONG_HELP, "", "long-form-on-a-hint-help-text-validation-message-or-choice"),
    (_LONG_CHOICE, "", "long-form-on-a-hint-help-text-validation-message-or-choice"),
    ("", _LONG_MESSAGE, "long-form-on-a-hint-help-text-validation-message-or-choice"),
    (_LONG_CAPTION, "", "long-form-on-a-repeat-action-caption"),
    (_LONG_LABEL + _LONG_HELP, "", None),
    (_LONG_CONTAINER + _LONG_HELP, "", None),
    (_LONG_LABEL.replace("wording", "other"), "", None),
    (_LONG_LABEL.replace("jr:itext( &quot;wording&quot; )", "jr:itext(/data/q)"), "", None),
    (_LONG_LABEL.replace("<label ", "<x:label ").replace("</label>", "</x:label>"), "", None),
])
def test_retained_long_text_parity_requires_an_exact_unambiguous_text_role(manifest, body, extra_model, entry):
    from proof.checks import parity

    shape = accepted("form", _long_text_source(body, extra_model), _LONG_TEXT_KEY, _LONG_TEXT_PLACE)
    found = _shape_uses(shape, manifest)
    decisions, _ = parity.decided_uses(found, manifest)
    decided_entries = [
        candidate.id for decision in decisions if decision.use.key == _LONG_TEXT_KEY for candidate in decision.entries
    ]
    assert decided_entries == ([] if entry is None else [f"questions/{entry}"])


def _question_relationship(constraint, kind="string", *, identifier="parent", control="input", owner=False,
                          repeat_context="", case_sharing=False, from_fixture=False, after_open=False):
    """An advanced form whose one create links to the chosen household load under ``identifier``, taking the
    relationship from the root question ``/data/q`` (a ``control`` bound to ``kind``), optionally beside an owner
    update, a repeated create, case sharing, a lookup-table load or an earlier index naming an open action."""
    index = _index(
        "load_household_0", reference_id=identifier, relationship="question",
        relationship_question="/data/q",
    )
    chosen = _load("load_household_0", case_type="household", **(
        {"load_case_from_fixture": {"doc_type": "LoadCaseFromFixture"}} if from_fixture else {}
    ))
    create = {
        "name_update": {"question_path": "/data/q", "doc_type": "ConditionalCaseUpdate"},
        "open_condition": {"doc_type": "FormActionCondition", "type": "always"},
        "close_condition": {"doc_type": "FormActionCondition", "type": "never"},
    }
    earlier = [_open("open_batch_0", case_type="batch", **create)] if after_open else []
    if repeat_context:
        create["repeat_context"] = repeat_context
    if owner:
        create["case_properties"] = {"owner_id": _update("/data/q")}
    app = _advanced_app([chosen], [*earlier, _open(
        "open_visit_0", case_indices=[*([_index("open_batch_0")] if after_open else []), index], **create,
    )])
    if case_sharing:
        app["case_sharing"] = True
    constraint_attr = "" if constraint is None else f" constraint={quoteattr(constraint)}"
    form = _form(
        data="<q/>",
        model=f'<bind nodeset="/data/q" required="true()" type="xsd:{kind}"{constraint_attr}/>',
        body=f'<{control} ref="/data/q"/>',
    )
    return _with_forms(app, f=form)


@pytest.mark.parametrize("beside", [
    {"owner": True},
    {"repeat_context": "/data/q"},
    {"case_sharing": True},
    {"from_fixture": True},
    {"after_open": True},
], ids=["owner-update", "repeated-create", "case-sharing", "lookup-table-load", "after-an-open-index"])
def test_a_relationship_answer_that_is_not_text_is_in_the_answer_class_only_on_a_plain_create(beside, manifest):
    """Contract: ``...-advanced-open-relationship-from-text-or-choice-answer`` is the union of the two classes it
    was folded from. A Text answer is in it wherever it sits (the class it kept); a Number or Date answer only
    on a plain create (the class it absorbed, which excluded an owner update, a repeated create, case sharing, a
    lookup-table load and an index after one naming an open action). The plausible failure: the fold drops one
    boundary without the other, so a Number answer beside an owner update stands in this class while Nova's reader
    claims ``...-the-index-naming-a`` for it (``advancedActions.ts``, ``questionWithOwnerOrRepeat``) or refuses
    it."""
    entry_id = "forms-and-case-writes/advanced-open-relationship-from-text-or-choice-answer"
    def verdict(source):
        create = 1 if len(source["modules"][0]["forms"][0]["actions"]["open_cases"]) == 2 else 0
        place = f"/modules/0/forms/0/actions/open_cases/{create}/case_indices/{create}/relationship"
        found = _shape_uses(accepted("app", source, "schema:CaseIndex.relationship", place), manifest)
        uses = [use for use in found.uses if use.key == "schema:CaseIndex.relationship" and use.where.endswith(place)]
        assert len(uses) == 1, [use.where for use in found.uses]
        return manifest.readers[entry_id](uses[0], manifest)

    assert verdict(_question_relationship(None, "int", **beside)) is False
    assert verdict(_question_relationship(None, "date", **beside)) is False
    assert verdict(_question_relationship(". = 'child'", **beside)) is True
    assert verdict(_question_relationship(None, "int")) is True


def _held_new():
    """The shapes of the HELD-NEW classes beside an allowing class of their key: a use the class takes (``refused``:
    its reader says True, and the use stands held-new) and one beside it that the allowing class holds."""
    data = "{http://example.org/t}"
    case = f'<case xmlns="{CASE_NS}" case_id="" date_modified="" user_id="">'
    update_map = "schema:UpdateCaseAction.update"
    child_map = "schema:OpenSubCaseAction.case_properties"
    updates = "/modules/0/forms/0/actions/update_case/update"
    children = "/modules/0/forms/0/actions/subcases/0/case_properties"
    loads = "/modules/0/forms/0/actions/load_update_cases"
    opens = "/modules/0/forms/0/actions/open_cases"
    short = "/modules/0/case_details/short"
    prompts = "/modules/0/search_config/properties/0"

    def own_update(key, condition=ALWAYS, *, mode="always", question="/data/q", xml=QUESTIONS):
        row = _update(question)
        row["update_mode"] = mode
        update = {"doc_type": "UpdateCaseAction", "condition": condition, "update": {key: row}}
        return _with_forms(_app([_module([_form_json("case", update_case=update)])]), f=xml)

    def advanced_unicode_update(key):
        return _advanced_app([
            _load("load_patient0", case_properties={key: _update("/data/q")}),
        ])

    def registry_update(key):
        app = own_update(key, mode="edit")
        app["modules"][0]["search_config"] = {
            "doc_type": "CaseSearch", "data_registry": "sample-registry",
            "data_registry_workflow": "load_case",
            "properties": [{"doc_type": "CaseSearchProperty", "name": "name"}],
        }
        return app

    relative_cyrillic = own_update("aЖ", mode="edit", question="q")
    spaced_cyrillic = own_update("aЖ", mode="edit", question="/data/q ")
    secondary_cyrillic = own_update("aЖ", mode="edit")
    secondary_mappings = secondary_cyrillic["modules"][0]["forms"][0]["actions"]["update_case"]
    secondary_mappings["update"] = {"az": _update("/data/q"), **secondary_mappings["update"]}
    previous_open_mapping = own_update("aЖ", mode="edit")
    previous_open_mapping["modules"][0]["forms"][0]["actions"]["open_case"] = {
        "doc_type": "OpenCaseAction", "condition": {"type": "never"}, "name_update": _update("/data/q"),
    }
    phone_input = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b'<input ref="/data/q"/>', b'<input ref="/data/q" appearance="numeric"/>',
    ))
    readonly_input = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b'<input ref="/data/q"/>', b'<input ref="/data/q" readonly="true()"/>',
    ))
    competing_trigger = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b'<input ref="/data/q"/>', b'<input ref="/data/q"/><trigger ref="/data/q"/>',
    ))
    aliased_trigger = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b'<input ref="/data/q"/>', b'<input ref="/data/q"/><trigger ref="q"/>',
    ))
    shadowed_trigger = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b'<input ref="/data/q"/>',
        b'<input ref="/data/q"/><trigger ref="/data/s" vellum:ref="/data/q"/>',
    ))
    rebound_shadow_trigger = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b'<input ref="/data/q"/>',
        b'<input ref="/data/q"/><trigger xmlns:vellum="urn:other" ref="/data/s" vellum:ref="/data/q"/>',
    ))
    matching_shadow = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b'<input ref="/data/q"/>', b'<input ref="/data/q" vellum:ref="#form/q"/>',
    ))
    duplicate_bind = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b"</model>", b'<bind nodeset="/data/q" type="int"/><bind nodeset="/data/q" type="string"/></model>',
    ))
    aliased_bind = own_update("aЖ", mode="edit", xml=QUESTIONS.replace(
        b"</model>", b'<bind nodeset="./q" type="int"/></model>',
    ))
    no_case_type = own_update("aЖ", mode="edit")
    no_case_type["modules"][0]["case_type"] = ""

    def basic_worker_update(key):
        action = {"doc_type": "UpdateCaseAction", "condition": ALWAYS, "update": {key: _update("/data/q")}}
        return _with_forms(_app([_module([_form_json("case", usercase_update=action)])]), f=QUESTIONS)

    def child_update(key):
        subcase = _subcase(case_properties={key: _update("/data/q")})
        return _with_forms(_app([_module([_form_json("none", subcases=[subcase])])]), f=QUESTIONS)

    household = _load("load_household_0", case_type="household")
    worker = _load("usercase", auto_select={"doc_type": "AutoSelectCase", "mode": "usercase", "value_key": ""})

    load_tag, open_tag = "schema:LoadUpdateAction.case_tag", "schema:AdvancedOpenCaseAction.case_tag"
    reference = "schema:CaseIndex.reference_id"

    def opened(identifier, *, repeat_context="", condition="always", index_tag="load_household_0", relationship="child"):
        index = _index(index_tag, reference_id=identifier, relationship=relationship)
        return _advanced_app([household], [_open(
            "open_visit_0", case_indices=[index], repeat_context=repeat_context,
            name_update={"question_path": "/data/rep/name", "doc_type": "ConditionalCaseUpdate"},
            open_condition={"doc_type": "FormActionCondition", "type": condition},
        )])

    def connects_to_earlier_open(identifier, *, repeat_context="", earlier_context=""):
        app = opened(identifier, index_tag="open_batch_0", repeat_context=repeat_context)
        form = next(module["forms"][0] for module in app["modules"] if module.get("forms"))
        form["actions"]["open_cases"].insert(0, _open(
            "open_batch_0",
            case_type="batch",
            repeat_context=earlier_context,
            case_indices=[_index("load_household_0", reference_id="source_clinic")] if earlier_context else [],
            name_update={"question_path": "/data/rep/name", "doc_type": "ConditionalCaseUpdate"},
            open_condition={"doc_type": "FormActionCondition", "type": "always"},
        ))
        return app

    question_relationship = _question_relationship

    relationship = "schema:CaseIndex.relationship"
    relationship_place = f"{opens}/0/case_indices/0/relationship"
    finite_relationship = question_relationship(". = 'child' or . = 'extension'")
    unrestricted_relationship = question_relationship(None)
    text_relationship = question_relationship(". = 'child'")
    integer_relationship = question_relationship(None, "int")
    named_relationship = question_relationship(None, identifier="host")
    named_integer_relationship = question_relationship(None, "int", identifier="host")
    named_choice_relationship = question_relationship(None, identifier="host", control="select1")

    def load_indexed(identifier):
        index = _index("load_household_0", reference_id=identifier)
        return _advanced_app([household, _load("load_patient_1", case_index=index)])

    load_reference = f"{loads}/1/case_index/reference_id"

    def search(**prompt):
        return _app([_search_module(properties=[_prompt(**prompt)])])

    def columns(*listed, **short_fields):
        return _app([_detail_module(listed, short=short_fields)])

    def width_zero_tile(y=1, web_apps=True, grouped=True, fmt="invisible", identifier="parent"):
        short = {"case_tile_template": "custom"}
        if grouped:
            short["case_tile_group"] = {
                "doc_type": "CaseTileGroupConfig", "index_identifier": identifier, "header_rows": 1,
            }
        return _app([_detail_module(
            columns=[
                _column(grid_x=6, grid_y=0, width=6, height=1),
                _column("notes", fmt, grid_x=0, grid_y=y, width=6, height=1),
            ],
            short=short,
        )], cloudcare_enabled=web_apps)

    def tile(identifier, template="custom"):
        group = {"doc_type": "CaseTileGroupConfig", "index_identifier": identifier, "header_rows": 2}
        return columns(_column(), case_tile_template=template, case_tile_group=group)

    def keyed(fmt, key):
        item = {"doc_type": "MappingItem", "key": key, "value": {"en": "A"}}
        return columns(_column(fmt=fmt, enum=[item]))

    profiled = _app([], build_profiles={"french": {"doc_type": "BuildProfile", "name": "French", "langs": []}})
    choices = _form(
        data="<s/>",
        body="""<select1 ref="/data/s"><item><value>a'b"c</value></item><item><value>a'b</value></item></select1>""",
    )
    named = _form(data="<q/>").replace(b"<data ", b'<visit uiVersion="1" ').replace(b"</data>", b"</visit>")
    def owner_form(create, leaf, case_id, guard=None, extra="", guard_updates="<case_type/>"):
        """A Save to Case block ``change`` whose ``leaf`` owner row has a condition; with ``guard``, a Save to Case
        block ``guard`` beside it whose case ID is the change's only where ``guard``'s checks hold, as HQ's form
        builder keeps Nova's text guard, updating ``guard_updates``; ``extra`` binds after the owner's."""
        start = "<create><owner_id/></create>" if create and leaf == "create" else (
            "<create><case_type/></create>" if create else ""
        )
        update = "<update><owner_id/></update>" if leaf == "update" else ""
        guard_data = "" if guard is None else (
            f'<guard vellum:role="SaveToCase" vellum:case_type="household">{case}<update>{guard_updates}</update>'
            "</case></guard>"
        )
        guard_bind = "" if guard is None else (
            f'<bind nodeset="/data/guard/case/@case_id" calculate="if({guard},'
            ' current()/../../../change/case/@case_id, &apos;&apos;)"/>'
        )
        return _form(
            data=f'<q/><change vellum:role="SaveToCase" vellum:case_type="household">{case}{start}{update}</case></change>'
                 + guard_data,
            model=f'<bind nodeset="/data/change/case/{leaf}/owner_id" relevant="/data/q &gt; 5" calculate="/data/q"/>'
                  + (f'<setvalue event="xforms-ready" ref="/data/change/case/@case_id" value="{case_id}"/>'
                     if create else f'<bind nodeset="/data/change/case/@case_id" calculate="{case_id}"/>')
                  + guard_bind + extra,
        )

    guarded_owner = "current()/../../../change/case/create/owner_id"
    requires_owner = (
        f"string-length({guarded_owner}) &gt; 0 and string-length({guarded_owner}) &lt;= 255"
    )
    skips_owner = f"not(/data/q &gt; 5) or {requires_owner}"
    alias = owner_form(True, "create", "'household-01'")
    alias_guarded = owner_form(True, "create", "'household-01'", requires_owner)
    always_present = alias_guarded.replace(b"/data/q &gt; 5", b"( true() )")
    fresh = owner_form(True, "create", "uuid()")
    fresh_guarded = owner_form(True, "create", "uuid()", requires_owner)
    fresh_skipping = owner_form(True, "create", "uuid()", f"({skips_owner})")
    alias_skipping = owner_form(True, "create", "'household-01'", f"({skips_owner})")
    # Core refuses a blank case ID on any block (``CaseXmlParserUtil.validateMandatoryProperty``), whatever it
    # updates: the requiring block need not be Nova's guard in name or shape.
    guard_updates_more = owner_form(
        True, "create", "'household-01'", requires_owner, guard_updates="<case_type/><checked/>",
    )

    def sent_on(condition, where="/data"):
        """The requiring block's sending under ``condition`` on the node at ``where``."""
        return owner_form(
            True, "create", "'household-01'", requires_owner,
            extra=f'<bind nodeset="{where}" relevant="{condition}"/>',
        )

    # Both blocks under one condition wider than the owner's: the guard goes with a blank case ID where it
    # holds and the owner's does not.
    shared_wider = sent_on("/data/q &gt; 1")
    # Both blocks under the owner's own condition: the guard never goes without the owner.
    shared_same = sent_on("/data/q &gt; 5")
    # The guard under a condition of its own the create does not share: the form does not show it goes
    # without the owner.
    guard_own = sent_on("/data/q &gt; 5", "/data/guard/case")
    update_owner = owner_form(False, "update", "'household-01'")
    owner_key, owner_site = "xform:model/bind@relevant", "bind[1]/@relevant"
    return {
        "questions/savetocase-owner-condition-on-an-aliased-create": (
            refused("form", alias_guarded, owner_key, owner_site),
            refused("form", fresh_guarded, owner_key, owner_site),
            refused("form", guard_updates_more, owner_key, owner_site),
            refused("form", shared_wider, owner_key, owner_site),
            accepted("form", shared_same, owner_key, owner_site),
            accepted("form", guard_own, owner_key, owner_site),
            accepted("form", alias, owner_key, owner_site),
            accepted("form", fresh, owner_key, owner_site),
            accepted("form", fresh_skipping, owner_key, owner_site),
            accepted("form", alias_skipping, owner_key, owner_site),
            accepted("form", always_present, owner_key, owner_site),
            accepted("form", update_owner, owner_key, owner_site),
        ),
        "forms-and-case-writes/advanced-open-relationship-from-unrestricted-text": (
            refused("app", unrestricted_relationship, relationship, relationship_place),
            accepted("app", finite_relationship, relationship, relationship_place,
                     standing=manifest_usage.HELD),
            accepted("app", integer_relationship, relationship, relationship_place,
                     standing=manifest_usage.HELD),
        ),
        "forms-and-case-writes/advanced-open-relationship-from-constrained-text": (
            refused("app", finite_relationship, relationship, relationship_place),
            accepted("app", unrestricted_relationship, relationship, relationship_place,
                     standing=manifest_usage.HELD),
        ),
        "forms-and-case-writes/advanced-open-relationship-from-text-or-choice-answer": (
            refused("app", text_relationship, relationship, relationship_place),
            # Any bind type: HQ's build binds the relationship to the answer whatever its type
            # (``xform.py::XForm._create_casexml_advanced``).
            refused("app", integer_relationship, relationship, relationship_place),
            refused("app", named_relationship, relationship, relationship_place),
            refused("app", named_integer_relationship, relationship, relationship_place),
            refused("app", named_choice_relationship, relationship, relationship_place),
            accepted("app", finite_relationship, relationship, relationship_place, standing=manifest_usage.HELD),
            accepted("app", unrestricted_relationship, relationship, relationship_place,
                     standing=manifest_usage.HELD),
        ),
        "forms-and-case-writes/basic-update-key-with-an-unaddressable-uncased-letter": (
            refused("app", own_update("n名字"), update_map, updates),
            accepted("app", own_update("n_name"), update_map, updates),
            accepted("app", own_update("estado_é"), update_map, updates),
            accepted("app", own_update("aⅣ"), update_map, updates),
            accepted("app", own_update("note½"), update_map, updates),
            accepted("app", child_update("n名字"), "schema:Form.actions", "/modules/0/forms/0/actions"),
        ),
        "forms-and-case-writes/basic-update-key-with-an-accented-latin-name": (
            refused("app", own_update("estado_é"), update_map, updates),
            accepted("app", own_update("estado_e"), update_map, updates, standing=manifest_usage.HELD),
            refused("app", own_update("estado_é", mode="edit"), update_map, updates),
            accepted("app", own_update("estado_é", question="/data/s"), update_map, updates, standing=manifest_usage.HELD),
            accepted("app", own_update("estado_é", question="/data/rep/name"), update_map, updates,
                     standing=manifest_usage.HELD),
        ),
        "forms-and-case-writes/basic-update-key-with-a-roman-numeral": (
            refused("app", own_update("aⅣ", mode="edit"), update_map, updates),
            refused("app", own_update("aⅣ"), update_map, updates),
            accepted("app", own_update("aIV", mode="edit"), update_map, updates),
            accepted("app", own_update("aⅣ", mode="edit", question="/data/s"), update_map, updates),
        ),
        "forms-and-case-writes/basic-update-key-with-a-cyrillic-letter": (
            refused("app", own_update("aЖ", mode="edit"), update_map, updates),
            refused("app", own_update("aЖ"), update_map, updates),
            accepted("app", own_update("aZ", mode="edit"), update_map, updates, standing=manifest_usage.HELD),
            accepted("app", own_update("aЖ", mode="edit", question="/data/s"), update_map, updates, standing=manifest_usage.HELD),
            accepted("app", registry_update("aЖ"), update_map, updates, standing=manifest_usage.HELD),
            accepted("app", secondary_cyrillic, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", relative_cyrillic, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", spaced_cyrillic, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", previous_open_mapping, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", phone_input, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", readonly_input, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", competing_trigger, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", aliased_trigger, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", shadowed_trigger, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", rebound_shadow_trigger, update_map, updates, standing=manifest_usage.HELD),
            refused("app", matching_shadow, update_map, updates),
            accepted("app", duplicate_bind, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", aliased_bind, update_map, updates, standing=manifest_usage.HELD),
            accepted("app", no_case_type, update_map, updates, standing=manifest_usage.HELD),
        ),
        "forms-and-case-writes/basic-android-secondary-case-property-name": (
            refused("app", secondary_cyrillic, update_map, updates),
            accepted("app", own_update("aЖ", mode="edit"), update_map, updates,
                     standing=manifest_usage.HELD),
        ),
        "forms-and-case-writes/basic-android-case-property-name": (
            refused("app", own_update("aΩ"), update_map, updates),
            refused("app", relative_cyrillic, update_map, updates),
            refused("app", registry_update("aЖ"), update_map, updates),
            accepted("app", own_update("estado_é"), update_map, updates, standing=manifest_usage.HELD),
            accepted("app", secondary_cyrillic, update_map, updates, standing=manifest_usage.HELD),
        ),
        "forms-and-case-writes/basic-worker-android-case-property-name": (
            refused("app", basic_worker_update("notaЖ"), update_map, updates.replace("update_case", "usercase_update")),
            accepted("app", basic_worker_update("note"), update_map,
                     updates.replace("update_case", "usercase_update"), standing=manifest_usage.HELD),
            # Not Android's: the oldest supported Android reads no Roman numeral letter and Web Apps saves no
            # non-ASCII element, so the key is the refused non-ASCII row's.
            accepted("app", basic_worker_update("aⅣ"), update_map,
                     updates.replace("update_case", "usercase_update"), standing=manifest_usage.REFUSED),
        ),
        "forms-and-case-writes/basic-child-android-case-property-name": (
            refused("app", child_update("größe"), child_map, children),
            refused("app", child_update("notaЖ"), child_map, children),
            accepted("app", child_update("note"), child_map, children, standing=manifest_usage.HELD),
            # A Han letter is outside both lexer tables: the key is the refused non-ASCII row's.
            accepted("app", child_update("n名字"), child_map, children, standing=manifest_usage.REFUSED),
        ),
        "forms-and-case-writes/advanced-case-property-unicode-name": (
            refused("app", advanced_unicode_update("aЖ١"), "schema:LoadUpdateAction.case_properties",
                    f"{loads}/0/case_properties"),
            refused("app", advanced_unicode_update("aéΩ"), "schema:LoadUpdateAction.case_properties",
                    f"{loads}/0/case_properties"),
            # Android API 23's lexer reads neither a Roman numeral nor a Han letter, and Web Apps saves no
            # non-ASCII element: each key is the refused non-ASCII row's.
            accepted("app", advanced_unicode_update("aéⅣ"), "schema:LoadUpdateAction.case_properties",
                     f"{loads}/0/case_properties", standing=manifest_usage.REFUSED),
            accepted("app", advanced_unicode_update("a中"), "schema:LoadUpdateAction.case_properties",
                     f"{loads}/0/case_properties", standing=manifest_usage.REFUSED),
        ),
        "forms-and-case-writes/update-key-holding-a-non-ascii-core-name-character": (
            accepted("app", own_update("größe"), update_map, updates),
            accepted("app", child_update("größe"), child_map, children),
            refused("app", child_update("n名字"), child_map, children),
            # Formplayer's table reads a Georgian letter and Android's API 23 one does not: Web Apps saves no
            # non-ASCII element and Android cannot parse the bind, so no worker writes it.
            refused("app", own_update("aა"), update_map, updates),
            refused("app", child_update("aა"), child_map, children),
            # A preload names the property only in XPath: one neither lexer reads, and its readable neighbour.
            refused("app", _app([_module([_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/q": "n名字"}})])]),
                    "schema:Form.actions", "/modules/0/forms/0/actions"),
            accepted("app", _app([_module([_form_json(case_preload={"condition": ALWAYS, "preload": {"/data/q": "nა"}})])]),
                     "schema:Form.actions", "/modules/0/forms/0/actions"),
            accepted("app", own_update("size"), update_map, updates),
            accepted("app", own_update("estado_é"), update_map, updates),
            accepted("app", own_update("estado_é", mode="edit"), update_map, updates),
            accepted("app", own_update("aⅣ"), update_map, updates),
            accepted("app", own_update("aⅣ", mode="edit"), update_map, updates),
            accepted("app", own_update("aЖ"), update_map, updates),
            accepted("app", own_update("aΩ"), update_map, updates),
            accepted("app", secondary_cyrillic, update_map, updates),
            accepted("app", relative_cyrillic, update_map, updates),
            accepted("app", spaced_cyrillic, update_map, updates),
            accepted("app", previous_open_mapping, update_map, updates),
            accepted("app", phone_input, update_map, updates),
            accepted("app", readonly_input, update_map, updates),
            accepted("app", competing_trigger, update_map, updates),
            accepted("app", aliased_trigger, update_map, updates),
            accepted("app", shadowed_trigger, update_map, updates),
            accepted("app", rebound_shadow_trigger, update_map, updates),
            accepted("app", matching_shadow, update_map, updates),
            accepted("app", duplicate_bind, update_map, updates),
            accepted("app", aliased_bind, update_map, updates),
            accepted("app", own_update("n名字"), update_map, updates),
            # The case update's XML name is outside the held value class.
            accepted("app", own_update("aª"), update_map, updates),
        ),
        "forms-and-case-writes/root-open-index-unavailable-on-either-worker": (
            refused("app", connects_to_earlier_open("აprobe"), reference, f"{opens}/1/case_indices/0/reference_id"),
            accepted("app", connects_to_earlier_open("batch_parent"), reference, f"{opens}/1/case_indices/0/reference_id"),
            refused("app", opened("აprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("aprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("Ωprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("me\u0301trique"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("აprobe", repeat_context="/data/rep"), reference, f"{opens}/0/case_indices/0/reference_id"),
            refused("app", opened("აprobe", condition="if"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("აprobe", index_tag="open_other"), reference, f"{opens}/0/case_indices/0/reference_id"),
            refused("app", opened("აprobe", relationship="extension"), reference, f"{opens}/0/case_indices/0/reference_id"),
            refused("app", question_relationship(None, identifier="აprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", question_relationship(None, identifier="aprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", load_indexed("აprobe"), reference, f"{loads}/1/case_index/reference_id"),
        ),
        "forms-and-case-writes/repeat-open-index-unavailable-on-either-worker": (
            refused("app", connects_to_earlier_open("აprobe", repeat_context="/data/rep", earlier_context="/data/rep"),
                    reference, f"{opens}/1/case_indices/0/reference_id"),
            refused("app", connects_to_earlier_open("აprobe", repeat_context="/data/rep"),
                    reference, f"{opens}/1/case_indices/0/reference_id"),
            accepted("app", connects_to_earlier_open("aprobe", repeat_context="/data/rep", earlier_context="/data/rep"),
                     reference, f"{opens}/1/case_indices/0/reference_id"),
            refused("app", opened("აprobe", repeat_context="/data/rep", condition="if"), reference, f"{opens}/0/case_indices/0/reference_id"),
            refused("app", opened("აprobe", repeat_context="/data/rep", relationship="extension"), reference, f"{opens}/0/case_indices/0/reference_id"),
            refused("app", opened("აprobe", repeat_context="/data/rep"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("aprobe", repeat_context="/data/rep"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("აprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
        ),
        "forms-and-case-writes/index-identifier-outside-an-xml-element-name": (
            refused("app", opened("აprobe", index_tag="open_other"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", connects_to_earlier_open("აprobe"), reference, f"{opens}/1/case_indices/0/reference_id"),
            accepted("app", connects_to_earlier_open("batch_parent"), reference, f"{opens}/1/case_indices/0/reference_id"),
            accepted("app", opened("აprobe", repeat_context="/data/rep"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("აprobe", condition="if"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("აprobe", relationship="extension"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("აprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("Ωprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("Équipe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("me\u0301trique"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("métrique"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("mé-trique"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my/parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my..parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my."), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my.2parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my.parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my-parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my_parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", load_indexed("my-parent"), reference, f"{loads}/1/case_index/reference_id"),
        ),
        "forms-and-case-writes/index-identifier-unaddressable-in-worker-xpath": (
            refused("app", opened("me\u0301trique"), reference, f"{opens}/0/case_indices/0/reference_id"),
            refused("app", opened("mét·rique"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("Ωprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("probe߀"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("აprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my/parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("µprobe"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", opened("my-parent"), reference, f"{opens}/0/case_indices/0/reference_id"),
            accepted("app", load_indexed("mét·rique"), reference, f"{loads}/1/case_index/reference_id"),
        ),
        # A chosen load's name reaches only its list filter, ``[index/<name>=…]``, so what the name does is what
        # that filter does: no worker runs one that does not parse, ``index/*``, a path past an index, or an
        # attribute of the index element; every other filter lists cases.
        "forms-and-case-writes/load-index-name-no-worker-runs-in-the-list-filter": (
            refused("app", load_indexed("me\u0301trique"), reference, load_reference),
            refused("app", load_indexed("mét·rique"), reference, load_reference),
            refused("app", load_indexed("1parent"), reference, load_reference),
            refused("app", load_indexed(""), reference, load_reference),
            refused("app", load_indexed("my parent"), reference, load_reference),
            refused("app", load_indexed("*"), reference, load_reference),
            refused("app", load_indexed("my/parent"), reference, load_reference),
            refused("app", load_indexed("@relationship"), reference, load_reference),
            accepted("app", load_indexed("my-parent"), reference, load_reference),
            accepted("app", load_indexed("métrique"), reference, load_reference),
            accepted("app", load_indexed("აprobe"), reference, load_reference),
            accepted("app", load_indexed("parent "), reference, load_reference),
            accepted("app", load_indexed("parent[1]"), reference, load_reference),
            accepted("app", load_indexed("parent or true()"), reference, load_reference),
            accepted("app", opened("me\u0301trique"), reference, f"{opens}/0/case_indices/0/reference_id"),
        ),
        "forms-and-case-writes/load-index-name-a-worker-runs-that-nova-does-not-hold": (
            refused("app", load_indexed("აprobe"), reference, load_reference),
            refused("app", load_indexed("ʰparent"), reference, load_reference),
            refused("app", load_indexed("parent "), reference, load_reference),
            refused("app", load_indexed(" ʰparent"), reference, load_reference),
            refused("app", load_indexed("parent[1]"), reference, load_reference),
            refused("app", load_indexed("parent or true()"), reference, load_reference),
            accepted("app", load_indexed("my-parent"), reference, load_reference),
            accepted("app", load_indexed("Ωprobe"), reference, load_reference),
            accepted("app", load_indexed("1parent"), reference, load_reference),
            accepted("app", load_indexed("me\u0301trique"), reference, load_reference),
            accepted("app", load_indexed("*"), reference, load_reference),
            accepted("app", load_indexed("my/parent"), reference, load_reference),
            accepted("app", load_indexed("@relationship"), reference, load_reference),
            accepted("app", opened("აprobe", index_tag="open_other"), reference, f"{opens}/0/case_indices/0/reference_id"),
        ),
        "case-search/prompt-key-outside-nova-s-name-grammar": (
            # HQ's build writes the label under the name, stripped and on one line of the app strings, and
            # Core reads a key up to its first ``=`` and before an unescaped ``#``: an excluded field too.
            *(refused("app", search(name=key, exclude=exclude), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ("zone=code", "zone ", "zone\u00a0", "zone#code", "zone\ncode", "zone\rcode", "zone\x01")
              for exclude in (False, True)),
            accepted("app", search(name="zone\\#code"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name=" zone"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="zone\tcode"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            # A heading's name is the heading classes': Android shows the fields under it.
            accepted("app", _app([_search_module(properties=[
                _prompt("ward=older", is_group=True, group_key="g", label={"en": "Group"}),
                _prompt("region", group_key="g"),
            ])]), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            # A related key HQ's search cannot read is another class's.
            accepted("app", search(name="parent//dob"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="parent/dob"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="_x"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="date-opened"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="@status"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="dob"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            *(accepted("app", search(name=key, exclude=True), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ("_x", "1st_zone", "region.name", "region:name", "region name", "region/name", "région")),
            refused("app", search(name="s=1", exclude=True), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            # Nova's own archive writes the field's label under its suite key, which Core reads the same way.
            *(refused("suite", _prompt_key_suite(key), "parser:QueryPromptParser/prompt@key", "prompt[1]/@key")
              for key in ("zone=code", "zone ", "zone\u00a0", "zone#code", "zone\ncode", "zone\rcode")),
            *(accepted("suite", _prompt_key_suite(key), "parser:QueryPromptParser/prompt@key", "prompt[1]/@key")
              for key in ("dob", "zone\\#code", " zone", "_x", "@status", "parent/dob", "région")),
            # An apostrophe and a key HQ reads as request configuration are other classes'.
            accepted("suite", _prompt_key_suite("zone's"), "parser:QueryPromptParser/prompt@key", "prompt[1]/@key"),
            accepted("suite", SEARCH_SUITE, "parser:QueryPromptParser/prompt@key", "prompt[1]/@key"),
        ),
        "case-search/related-prompt-key-hq-s-search-cannot-read": (
            refused("app", search(name="parent//dob"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            refused("app", search(name="parent/siteÀ"), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            *(refused("app", search(name=key), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ("/village", "parent/village + 1", "(parent/village or x)", "parent/village < 5")),
            # A Date Range answer reaches HQ's range matcher by its literal key; a blank beside it does not.
            refused("app", search(name="parent//dob", input_="daterange", allow_blank_value=True),
                    "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="parent//dob", input_="daterange"), "schema:CaseSearchProperty.name",
                     f"{prompts}/name"),
            accepted("app", search(name="parent//dob", exclude=True), "schema:CaseSearchProperty.name",
                     f"{prompts}/name"),
            accepted("app", search(name="parent/visits > 5 or village"), "schema:CaseSearchProperty.name",
                     f"{prompts}/name"),
            # A count of related records is a query HQ compiles; another function call on the left is not.
            accepted("app", search(name='subcase-count("parent", parent/age > 1)'), "schema:CaseSearchProperty.name",
                     f"{prompts}/name"),
            refused("app", search(name='subcase-exists("parent", parent/age > 1)'), "schema:CaseSearchProperty.name",
                    f"{prompts}/name"),
            refused("app", search(name='subcase-count("parent", parent/age > 1) > 2'), "schema:CaseSearchProperty.name",
                    f"{prompts}/name"),
            *(accepted("app", search(name=key), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ("parent/dob", "parent/" * 8 + "village", "parent/ name", "(parent)/name", "parent/ns:district",
                          "parent/village[1]", "parent//host/name", "_x", "zone=code")),
            accepted("app", search(name="parent/village", label={"en": "Village"}, input_="date"),
                     "schema:CaseSearchProperty.name", f"{prompts}/name"),
        ),
        "case-search/related-prompt-key-hq-reads-as-several-conditions": (
            *(refused("app", search(name=key), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ("parent/visits > 5 or village", "parent/visits < 5 and village")),
            *(accepted("app", search(name=key), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ("parent//dob", "(parent/village or x)", "parent/dob", "village or x")),
            accepted("app", search(name="parent/visits > 5 or village", exclude=True),
                     "schema:CaseSearchProperty.name", f"{prompts}/name"),
        ),
        "case-search/related-prompt-key-hq-reads-as-a-count-of-related-records": (
            *(refused("app", search(name=key), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ('subcase-count("parent", parent/age > 1)', '(subcase-count("host", parent/age > 1))')),
            *(accepted("app", search(name=key), "schema:CaseSearchProperty.name", f"{prompts}/name")
              for key in ('subcase-exists("parent", parent/age > 1)', 'subcase-count("parent", parent/age > 1) > 2',
                          'subcase-count("parent", age > 1)', "parent/visits > 5 or village", "parent//dob",
                          "parent/dob")),
            accepted("app", search(name='subcase-count("parent", parent/age > 1)', exclude=True),
                     "schema:CaseSearchProperty.name", f"{prompts}/name"),
        ),
        "case-search/date-range-matching-a-related-case-property": (
            *(Shape("app", search(name=name, input_="daterange"),
                    "schema:CaseSearchProperty.name", f"{prompts}/name", True)
              for name in ("parent/last_visit", "host/parent/last_visit", "indices.host/name", "parent/@case_id", "parent/ name", "(parent)/name", "parent//last_visit")),
            accepted("app", search(name="last_visit", input_="daterange"),
                     "schema:CaseSearchProperty.name", f"{prompts}/name", standing=manifest_usage.HELD),
            accepted("app", search(name="parent/last_visit", input_="date"),
                     "schema:CaseSearchProperty.name", f"{prompts}/name", standing=manifest_usage.HELD),
            accepted("app", search(name="parent/last_visit", input_="daterange", exclude=True),
                     "schema:CaseSearchProperty.name", f"{prompts}/name", standing=manifest_usage.HELD),
        ),
        "case-search/prompt-key-containing-an-apostrophe": (
            refused("app", search(name="worker's zone", exclude=True), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            refused("app", search(name="worker's \"zone\"", exclude=True), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name='worker "zone"', exclude=True), "schema:CaseSearchProperty.name", f"{prompts}/name"),
            accepted("app", search(name="worker's zone", is_group=True, group_key="worker's zone"),
                     "schema:CaseSearchProperty.name", f"{prompts}/name"),
        ),
        "questions/data-root-name-that-workers-cannot-address": (
            refused("form", named.replace(b"visit", "患者".encode()), "xform:model/instance/*", f"instance[1]/{data}患者[1]"),
            accepted("form", named, "xform:model/instance/*", f"instance[1]/{data}visit[1]"),
        ),
        "questions/answer-root-that-the-form-designer-reads-as-its-own-element": (
            *(refused("form", named.replace(b"visit", name.encode()), "xform:model/instance/*", f"instance[1]/{data}{name}[1]")
              for name in ("instance", "bind", "parsererror")),
            *(accepted("form", named.replace(b"visit", name.encode()), "xform:model/instance/*", f"instance[1]/{data}{name}[1]")
              for name in ("case", "registration", "Bind")),
        ),
        "menus-and-case-lists/detail-max-select-value-above-2147483647": (
            refused("app", columns(multi_select=True, max_select_value=2_147_483_648),
                    "schema:Detail.max_select_value", f"{short}/max_select_value"),
            accepted("app", columns(multi_select=True, max_select_value=2_147_483_647),
                     "schema:Detail.max_select_value", f"{short}/max_select_value"),
            accepted("app", columns(multi_select=False, max_select_value=2_147_483_648),
                     "schema:Detail.max_select_value", f"{short}/max_select_value"),
        ),
        "menus-and-case-lists/mapping-condition-outside-predicate": (
            refused(
                "app",
                keyed("conditional-enum", ". > ("),
                "schema:MappingItem.key",
                f"{short}/columns/0/enum/0/key",
                readings=True,
            ),
            # A key Core parses may still read a value Nova has no binding for, so its class is not the key's alone.
            unsettled(
                "app",
                keyed("conditional-enum", ". > 3"),
                "schema:MappingItem.key",
                f"{short}/columns/0/enum/0/key",
                readings=True,
            ),
            # Without Core's parse of the key the class is not settled.
            unsettled("app", keyed("conditional-enum", ". > ("), "schema:MappingItem.key", f"{short}/columns/0/enum/0/key"),
            # A plain value is no condition, and an ID mapping's key is compared as a value.
            accepted("app", keyed("conditional-enum", "urgent"), "schema:MappingItem.key", f"{short}/columns/0/enum/0/key"),
            accepted("app", keyed("enum", ". > ("), "schema:MappingItem.key", f"{short}/columns/0/enum/0/key"),
        ),
        "menus-and-case-lists/invisible-text-in-a-web-apps-grouped-tile-body": (
            refused("app", width_zero_tile(), "schema:DetailColumn.format", f"{short}/columns/1/format"),
            refused("app", width_zero_tile(identifier="parent/@case_type"), "schema:DetailColumn.format", f"{short}/columns/1/format"),
            accepted("app", width_zero_tile(y=0), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
            accepted("app", width_zero_tile(web_apps=False), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
            accepted("app", width_zero_tile(grouped=False), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
            accepted("app", width_zero_tile(fmt="address"), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/address-in-a-web-apps-grouped-tile-body": (
            refused("app", width_zero_tile(fmt="address"), "schema:DetailColumn.format", f"{short}/columns/1/format"),
            refused("app", width_zero_tile(fmt="address", identifier="parent/@case_type"), "schema:DetailColumn.format", f"{short}/columns/1/format"),
            accepted("app", width_zero_tile(y=0, fmt="address"), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
            accepted("app", width_zero_tile(web_apps=False, fmt="address"), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
            accepted("app", width_zero_tile(grouped=False, fmt="address"), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
            accepted("app", width_zero_tile(), "schema:DetailColumn.format", f"{short}/columns/1/format", standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/case-tile-group-by-connected-case-type": (
            refused(
                "app", tile("parent/@case_type"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
            ),
            refused(
                "app", tile("parent/@relationship"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app", tile("parent/@unsupported"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.REFUSED,
            ),
            accepted(
                "app", tile("parent"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app", tile("parent/@case_type", template=None),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/case-tile-group-by-filtered-connection": (
            refused("app", tile("my.parent[@relationship = 'child']"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("my-parent[not(. = 'one')][@case_type = 'visit']/@relationship"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("my.parent[starts-with(concat(@relationship, '.'), 'child.')]/@relationship"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("./my.parent[boolean(@relationship) and @relationship='child']/./@relationship"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("child::my.parent[if(@relationship = concat('ch', 'ild'), true(), false())]/attribute::relationship"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            accepted("app", tile("parent/@relationship"),
                     "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                     standing=manifest_usage.HELD),
            accepted("app", tile("parent[../case_name = 'Test']"),
                     "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                     standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/case-tile-group-by-wildcard-or-position": (
            refused("app", tile("*"), "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("*[@relationship = 'child'][1.9]/@case_type"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("*[contains(string(@relationship), 'hil')][1]/@case_type"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("*[2]/@relationship[. = 'extension'][1]"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("parent[1]"), "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            accepted("app", tile("parent/*"), "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                     standing=manifest_usage.REFUSED),
            accepted("app", tile("*[@not_supported = 'child']"), "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
        ),
        "menus-and-case-lists/case-tile-group-web-apps-connection-name": (
            refused("app", tile("ʰ"), "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("ʰ[@relationship = 'child']"), "schema:CaseTileGroupConfig.index_identifier",
                    f"{short}/case_tile_group/index_identifier"),
            accepted("app", tile("café"), "schema:CaseTileGroupConfig.index_identifier",
                     f"{short}/case_tile_group/index_identifier", standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/case-tile-group-by-missing-connection-attribute": (
            refused("app", tile("parent/@unsupported"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("*[@relationship = 'child'][2]/@routeLabel"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("./parent/attribute::routeLabel[1]"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            accepted("app", tile("parent/@relationship"),
                     "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                     standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/case-tile-group-uses-last-position": (
            refused("app", tile("parent[last()]"), "schema:CaseTileGroupConfig.index_identifier",
                    f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("*[position() = last()]/@case_type"), "schema:CaseTileGroupConfig.index_identifier",
                    f"{short}/case_tile_group/index_identifier"),
            accepted("app", tile("*[position() = 1]/@case_type"), "schema:CaseTileGroupConfig.index_identifier",
                     f"{short}/case_tile_group/index_identifier", standing=manifest_usage.HELD),
            accepted("app", tile("*[true() or last()][1]/@case_type"), "schema:CaseTileGroupConfig.index_identifier",
                     f"{short}/case_tile_group/index_identifier", standing=manifest_usage.HELD),
            accepted("app", tile("*[false()][last()]/@case_type"), "schema:CaseTileGroupConfig.index_identifier",
                     f"{short}/case_tile_group/index_identifier", standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/case-tile-group-identifier-starts-with-a-hyphen": (
            refused(
                "app",
                tile("-my-group"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app",
                tile("my-group"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            # A list with no custom tile groups nothing.
            accepted(
                "app",
                tile("-my-group", template=None),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
        ),
        "menus-and-case-lists/case-tile-group-identifier-with-interior-space": (
            refused(
                "app",
                tile("my group"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app",
                tile("my.group"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            # A list with no custom tile groups nothing.
            accepted(
                "app",
                tile("my group", template=None),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
        ),
        "menus-and-case-lists/case-tile-group-parent-step-after-index": (
            refused(
                "app", tile("../case_name"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
            ),
            refused(
                "app", tile("parent/parent::node()/@case_id"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app", tile("parent[../../case_name = 'Ada']"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/case-tile-group-path-through-a-scalar-index": (
            refused(
                "app",
                tile("parent/parent"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app",
                tile("parent"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            refused(
                "app",
                tile("parent/*"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
        ),
        "menus-and-case-lists/case-tile-group-identifier-with-unbalanced-delimiters": (
            refused(
                "app", tile("parent["),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app", tile("parent[contains(@relationship, '[')]"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
        ),
        "menus-and-case-lists/case-tile-group-reads-the-current-case": (
            refused("app", tile("parent[../../case_name = 'Ada']"),
                     "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                     standing=manifest_usage.HELD),
            refused("app", tile("*[count(../../visit) > 0][1]/@relationship"),
                     "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                     standing=manifest_usage.HELD),
            refused("app", tile("parent[../case_name = 'Ada']"),
                     "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("parent[../../index/peer = 'h-1']"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("parent/@relationship[../../peer/@case_type = 'household']"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("parent[count(../*) = 1]"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("parent[../*]"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("parent/@relationship[count(../../*/@case_type) > 0]"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            refused("app", tile("parent[count(current()/index/*) = 2]"),
                    "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier"),
            accepted("app", tile("parent[@relationship = 'extension']"),
                     "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                     standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/case-tile-group-identifier-outside-an-xml-element-name": (
            refused(
                "app",
                tile("parent[current()/index/*[last()] = 'test']"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            refused(
                "app",
                tile("parent[@relationship]"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app", tile("parent[current()/index/* = 'test']"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app", tile("parent[count(current()/index/*[1]) = 1]"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app", tile("parent[../*]"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app", tile("parent[../case_name = 'Test']"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app", tile("parent/@relationship"),
                "schema:CaseTileGroupConfig.index_identifier", f"{short}/case_tile_group/index_identifier",
                standing=manifest_usage.HELD,
            ),
            accepted(
                "app",
                tile("parent/@case_type"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app",
                tile("parent/parent"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app",
                tile("my.group"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app",
                tile("my group"),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
            accepted(
                "app",
                tile("parent/*", template=None),
                "schema:CaseTileGroupConfig.index_identifier",
                f"{short}/case_tile_group/index_identifier",
            ),
        ),
        "menus-and-case-lists/column-reading-an-unknown-hash-property": (
            refused("app", columns(_column(field="#visit")), "schema:DetailColumn.field", f"{short}/columns/0/field"),
            refused("app", columns(_column(field="site-link/#visit")), "schema:DetailColumn.field", f"{short}/columns/0/field"),
            accepted("app", columns(_column(field="site-link/#owner_name")), "schema:DetailColumn.field", f"{short}/columns/0/field"),
            accepted("app", columns(_column(field="a" * 256)), "schema:DetailColumn.field", f"{short}/columns/0/field"),
            accepted("app", columns(_column(field="visit")), "schema:DetailColumn.field", f"{short}/columns/0/field"),
            accepted(
                "app", columns(_column(field="#owner_name")), "schema:DetailColumn.field", f"{short}/columns/0/field"
            ),
        ),
        "application-and-settings/build-profiles-invalid-language-subset": (
            refused("app", profiled, "schema:Application.build_profiles", "/build_profiles"),
            refused("app", profiled, "schema:BuildProfile.name", "/build_profiles/french/name"),
            accepted("app", _app([], build_profiles={"field": {"doc_type":"BuildProfile","name":"Field","langs":["en"]}}), "schema:Application.build_profiles", "/build_profiles"),
        ),
    }


def _listed_forms_and_first_menu():
    """Menus listing another menu's forms, a deep link's case-creation arguments and the first menu's shared case."""

    def shadow(**fields):
        return {
            "doc_type": "ShadowModule",
            "unique_id": fields.pop("unique_id", "sh"),
            "shadow_module_version": 2,
            "source_module_id": "src",
            "excluded_form_ids": [],
            "form_session_endpoints": [],
            **fields,
        }

    source = _module([{**_form_json(), "unique_id": "visit"}], unique_id="src")
    child = _module([{**_form_json(), "unique_id": "check"}], unique_id="kid", root_module_id="src")
    mirror_child = shadow(unique_id="shkid", root_module_id="sh", source_module_id="kid")
    opening = _form_json("none", open_case={"condition": ALWAYS})

    def first_menu(*others):
        """A top-level menu that lists its one follow-up on the first menu, then ``others``."""
        above = _module([{**_form_json(), "unique_id": "visit"}], unique_id="above", put_in_root=True)
        return _app([above, *others])

    review = _module(
        [{**_form_json(), "unique_id": "review", "session_endpoint_id": "review"}],
        unique_id="reviews",
        root_module_id="above",
    )
    household = _module([{**_form_json(), "unique_id": "home"}], unique_id="homes", case_type="household")
    register = {
        "form_id": "reg",
        "post_form_workflow": "case_list",
    }
    registration = _module([{**_form_json("none", open_case={"condition": ALWAYS}), "unique_id": "reg"}], unique_id="r")

    def household_registration(*subcases):
        """A registration opening a household, as a household host's Register asks, with ``subcases`` beside it."""
        form = _form_json("none", open_case={"condition": ALWAYS}, subcases=list(subcases))
        return _module([{**form, "unique_id": "reg"}], unique_id="r", case_type="household")

    def patient_subcase(**fields):
        return {"case_type": "patient", "repeat_context": "", "condition": ALWAYS, **fields}
    follow_up_register = _module([{**_form_json(), "unique_id": "reg"}], unique_id="r", case_type="visit")
    return {
        "menus-and-case-lists/mirror-form-deep-links-on-a-menu-listing-survey-forms": (
            refused(
                "app",
                _app(
                    [
                        {**source, "case_type": ""},
                        shadow(
                            form_session_endpoints=[
                                {"doc_type": "ShadowFormEndpoint", "form_id": "visit", "session_endpoint_id": "visit"}
                            ]
                        ),
                    ]
                ),
                "schema:ShadowModule.form_session_endpoints",
                "/modules/1/form_session_endpoints",
            ),
            # The same links on a menu listing a case menu's forms, whose Advanced panel the page shows.
            accepted(
                "app",
                _app(
                    [
                        source,
                        shadow(
                            form_session_endpoints=[
                                {"doc_type": "ShadowFormEndpoint", "form_id": "visit", "session_endpoint_id": "visit"}
                            ]
                        ),
                    ]
                ),
                "schema:ShadowModule.form_session_endpoints",
                "/modules/1/form_session_endpoints",
            ),
        ),
        # HQ's default version is no use, so the class takes none (``DEFAULT_ONLY``).
        "menus-and-case-lists/shadowmodule-version-1-or-key-absent-model-default-1": (
            accepted(
                "app",
                _app([source, shadow()]),
                "schema:ShadowModule.shadow_module_version",
                "/modules/1/shadow_module_version",
            ),
        ),
        "menus-and-case-lists/a-shadow-menu-s-own-or-mirror-form-endpoint-id-with-surrounding": (
            refused(
                "app",
                _app([source, shadow(session_endpoint_id=" visits ")]),
                "schema:ShadowModule.session_endpoint_id",
                "/modules/1/session_endpoint_id",
            ),
            accepted(
                "app",
                _app([source, shadow(session_endpoint_id="visits")]),
                "schema:ShadowModule.session_endpoint_id",
                "/modules/1/session_endpoint_id",
            ),
            refused(
                "app",
                _app(
                    [
                        source,
                        shadow(
                            form_session_endpoints=[
                                {
                                    "doc_type": "ShadowFormEndpoint",
                                    "form_id": "visit",
                                    "session_endpoint_id": "visit ",
                                }
                            ]
                        ),
                    ]
                ),
                "schema:ShadowFormEndpoint.session_endpoint_id",
                "/modules/1/form_session_endpoints/0/session_endpoint_id",
            ),
        ),
        "menus-and-case-lists/shared-form-menu-with-an-unavailable-source-form": (
            refused(
                "app",
                _app([source, shadow(source_module_id="gone")]),
                "schema:ShadowModule.source_module_id",
                "/modules/1/source_module_id",
            ),
            refused(
                "app",
                _app([source, shadow(excluded_form_ids=["gone"])]),
                "schema:ShadowModule.source_module_id",
                "/modules/1/source_module_id",
            ),
            accepted(
                "app",
                _app([source, shadow(excluded_form_ids=["visit"])]),
                "schema:ShadowModule.source_module_id",
                "/modules/1/source_module_id",
            ),
        ),
        "menus-and-case-lists/shared-form-menus-with-incomplete-submenus": (
            refused(
                "app",
                _app([source, child, shadow()]),
                "schema:ShadowModule.source_module_id",
                "/modules/2/source_module_id",
            ),
            accepted(
                "app",
                _app([source, child, shadow(), mirror_child]),
                "schema:ShadowModule.source_module_id",
                "/modules/2/source_module_id",
            ),
        ),
        "forms-and-case-writes/function-datum-endpoints-with-an-unavailable-supplier": (
            refused(
                "app",
                _app([_module([{**opening, "function_datum_endpoints": ["case_id_new_patient_1"]}])]),
                "schema:Form.function_datum_endpoints",
                "/modules/0/forms/0/function_datum_endpoints",
            ),
            accepted(
                "app",
                _app([_module([{**opening, "function_datum_endpoints": ["case_id_new_patient_0"]}])]),
                "schema:Form.function_datum_endpoints",
                "/modules/0/forms/0/function_datum_endpoints",
            ),
            # A name given twice is the one argument HQ's build adds once.
            accepted(
                "app",
                _app(
                    [
                        _module(
                            [
                                {
                                    **opening,
                                    "function_datum_endpoints": ["case_id_new_patient_0", "case_id_new_patient_0"],
                                }
                            ]
                        )
                    ]
                ),
                "schema:Form.function_datum_endpoints",
                "/modules/0/forms/0/function_datum_endpoints",
            ),
        ),
        "menus-and-case-lists/first-menu-registration-return-without-a-compatible-case": (
            refused(
                "app",
                first_menu(
                    {**review, "case_type": "household", "case_list_form": register}, household_registration(), household
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            accepted(
                "app",
                first_menu({**review, "case_list_form": register}, registration, household),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            accepted(
                "app",
                first_menu({**review, "case_list_form": register}, registration),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            refused(
                "app",
                first_menu(
                    {**review, "case_type": "household", "case_list_form": {**register, "post_form_workflow": "default"}},
                    household_registration(),
                    household,
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            accepted(
                "app",
                first_menu({**review, "case_type": "household", "case_list_form": register}, follow_up_register, household),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            # A case the registration creates of the first menu's type is the session value HQ's return matches by
            # type (`get_new_case_id_datums_meta`), whatever the subcase's condition; one in a repeat has no datum.
            accepted(
                "app",
                first_menu(
                    {**review, "case_type": "household", "case_list_form": register},
                    household_registration(patient_subcase()),
                    household,
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            accepted(
                "app",
                first_menu(
                    {**review, "case_type": "household", "case_list_form": register},
                    household_registration(patient_subcase(condition=NEVER)),
                    household,
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            refused(
                "app",
                first_menu(
                    {**review, "case_type": "household", "case_list_form": register},
                    household_registration(patient_subcase(repeat_context="/data/members")),
                    household,
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
            # A registration opening a case of the first menu's type in its own menu holds it the same way.
            accepted(
                "app",
                first_menu(
                    {**review, "case_type": "household", "case_list_form": register},
                    _module(
                        [
                            {
                                **_form_json(
                                    "none",
                                    open_case={"condition": ALWAYS},
                                    subcases=[{"case_type": "household", "repeat_context": "", "condition": ALWAYS}],
                                ),
                                "unique_id": "reg",
                            }
                        ],
                        unique_id="r",
                    ),
                    household,
                ),
                "schema:CaseListForm.form_id",
                "/modules/1/case_list_form/form_id",
            ),
        ),
    }


def _submitted_answers():
    """The shapes of the classes of a submitted answer: a name a worker's submission reads as a case change, an
    ordinary answer in the stock namespace, a namespace the form designer cannot keep, a lock it cannot represent and
    a validation on a Hidden Value."""
    form = _form
    data = "{http://example.org/t}"
    node, root_child = "xform:model/instance//*", "xform:model/instance/*/*"
    stock = "http://commcarehq.org/ledger/v1"
    named = form(
        data=f'''<case/><g><Case/></g><case_note/><entry xmlns="{stock}"/><plain/>''',
        body='<input ref="/data/case_note"/><input ref="/data/plain"/>',
    )
    spaced = form(
        data='<svc xmlns="urn:receiving:svc"/><empty xmlns=""/><asked xmlns="urn:receiving:asked"/>',
        model='<bind nodeset="/data/svc" calculate="1"/><bind nodeset="/data/asked" type="xsd:string"/>',
        body='<input ref="/data/asked"/>',
    )
    locks = form(
        data='<full vellum:lock="all"/><part vellum:lock="partial"/>',
        model='<bind nodeset="/data/full" type="xsd:string" vellum:lock="all"/><bind nodeset="/data/part" type="xsd:string"/>',
        body='<input ref="/data/full"/><input ref="/data/part"/>',
    )
    checked = form(
        data="<hv/><q/>",
        model='<bind nodeset="/data/hv" calculate="1" constraint=". &gt; 0"/><bind nodeset="/data/q" type="xsd:int" constraint=". &gt; 0"/>',
        body='<input ref="/data/q"/>',
    )
    namespace, lock = "xform:model/instance//*@xmlns", "vellum-markup:model/instance//*@vellum:lock"
    return {
        "questions/submitted-node-consumed-as-case": (
            refused("form", named, root_child, f"{data}case[1]"),
            refused("form", named, node, f"{data}g[1]/{data}Case[1]"),
            accepted("form", named, root_child, f"{data}case_note[1]"),
        ),
        "questions/ordinary-answer-in-stock-namespace": (
            refused("form", named, root_child, f"{{{stock}}}entry[1]"),
            accepted("form", named, root_child, f"{data}plain[1]"),
        ),
        "questions/submitted-namespace-the-form-designer-cannot-keep": (
            refused("form", spaced, namespace, "empty[1]/namespace()"),
            refused("form", spaced, namespace, "{urn:receiving:asked}asked[1]/namespace()"),
            accepted("form", spaced, namespace, "{urn:receiving:svc}svc[1]/namespace()"),
        ),
        "questions/question-lock-the-designer-cannot-represent": (
            refused("form", locks, lock, f"{data}part[1]/@vellum:lock"),
            accepted("form", locks, lock, f"{data}full[1]/@vellum:lock"),
        ),
        "questions/validation-on-a-hidden-value": (
            refused("form", checked, "xform:model/bind@constraint", "bind[1]/@constraint"),
            accepted("form", checked, "xform:model/bind@constraint", "bind[2]/@constraint"),
        ),
    }


def _menu_badges():
    """A menu's and a form's first badge, and the navigation conditions beside them."""

    def icon(**fields):
        return {"doc_type": "CustomIcon", "form": "badge", "text": {}, "xpath": None, **fields}

    def badged(*icons, langs=("en",)):
        module = _module([_form_json()], custom_icons=list(icons))
        return _app([module], langs=list(langs))

    def conditioned(module_filter):
        return _app([_module([_form_json()], module_filter=module_filter)])

    return {
        "menus-and-case-lists/custom-icon-form-other-than-badge": (
            refused("app", badged(icon(form="image", text={"en": "1"})), "schema:CustomIcon.form", "/custom_icons/0/form"),
            # Only the first icon is read: a later one's form is no use of the class.
            accepted(
                "app",
                badged(icon(text={"en": "1"}), icon(form="image", text={"en": "2"})),
                "schema:CustomIcon.form",
                "/custom_icons/1/form",
            ),
        ),
        "menus-and-case-lists/badge-missing-localized-text": (
            refused("app", badged(icon(text={"en": ""})), "schema:CustomIcon.text", "/custom_icons/0/text"),
            # A language with no text of its own shows the default language's.
            accepted(
                "app",
                badged(icon(text={"en": "New"}), langs=("en", "fr")),
                "schema:CustomIcon.text",
                "/custom_icons/0/text",
            ),
            # A calculation is read in place of the text.
            accepted(
                "app",
                badged(icon(text={"en": ""}, xpath="1")),
                "schema:CustomIcon.text",
                "/custom_icons/0/text",
            ),
        ),
        "menus-and-case-lists/badge-calculation-outside-typed-values": (
            unsettled(
                "app", badged(icon(xpath="count(x)")), "schema:CustomIcon.xpath", "/custom_icons/0/xpath", authored=True
            ),
            accepted("app", badged(icon(xpath="count(x)")), "schema:CustomIcon.xpath", "/custom_icons/0/xpath"),
            # The app HQ made of a corpus document, which Nova's reader read.
            accepted(
                "app",
                badged(icon(xpath="count(x)")),
                "schema:CustomIcon.xpath",
                "/custom_icons/0/xpath",
                authored=True,
                read=True,
            ),
        ),
        "menus-and-case-lists/navigation-condition-outside-typed-worker-context": (
            unsettled("app", conditioned("x = 1"), "schema:Module.module_filter", "/modules/0/module_filter", authored=True),
            accepted("app", conditioned("x = 1"), "schema:Module.module_filter", "/modules/0/module_filter"),
            accepted(
                "app",
                conditioned("x = 1"),
                "schema:Module.module_filter",
                "/modules/0/module_filter",
                authored=True,
                read=True,
            ),
        ),
    }


def _connect_activities():
    ns = "http://commcareconnect.com/data/v1/learn"
    role_key = "vellum-markup:model/instance//*@vellum:role"
    node_key = "xform:model/instance//*"

    def block(name, role, operation, content, identifier=None):
        return f'<{name} vellum:role="{role}"><{operation} xmlns="{ns}" id="{identifier or name}">{content}</{operation}></{name}>'

    def point(name, own=None, leaf=None):
        path = f"{{http://example.org/t}}{name}[1]"
        if own is None:
            return role_key, path + "/@vellum:role"
        path += f"/{{{ns}}}{own}[1]"
        return node_key, path + (f"/{{{ns}}}{leaf}[1]" if leaf else "")

    def pair(name, own, leaf, bad, good):
        key, where = point(name, own, leaf)
        return refused("form", bad, key, where), accepted("form", good, key, where)

    def lesson(estimate, identifier="lesson", description="About"):
        return _form(
            block(
                "lesson",
                "ConnectLearnModule",
                "module",
                f"<name>Visit</name><description>{description}</description><time_estimate>{estimate}</time_estimate>",
                identifier,
            )
        )

    score = block("score", "ConnectAssessment", "assessment", "<user_score/>")
    with_score = _form(score, '<bind nodeset="/data/score/assessment/user_score" calculate="0"/>')
    unit = lambda value: _form(
        block(
            "visit",
            "ConnectDeliverUnit",
            "deliver",
            f"<name>Visit</name><entity_id>{value}</entity_id><entity_name/><work_area_id/>",
        )
    )
    names = ["work_area_id", "status", "reason", "additional_details", "photo_evidence"]
    update = _form(block("area", "ConnectWorkAreaUpdate", "work_area_update", "".join(f"<{name}/>" for name in names)))
    malformed = _form(block("area", "ConnectWorkAreaUpdate", "work_area", ""))
    long = "a" * 51
    long_module = _form(
        block(long, "ConnectLearnModule", "module", "<name>M</name><description>About</description><time_estimate>0</time_estimate>")
    )
    long_delivery = _form(
        block(long, "ConnectDeliverUnit", "deliver", "<name>D</name><entity_id/><entity_name/><work_area_id/>")
    )

    def in_row(role, kind, leaves, *, count=None, recipient=False):
        field = block("activity", role, kind, leaves)
        data = f'<rows jr:template=""><person/>{field}</rows>'
        count_attribute = f' jr:count="{count}" jr:noAddRemove="true"' if count is not None else ""
        body = f'<group ref="/data/rows"><repeat nodeset="/data/rows"{count_attribute}><input ref="/data/rows/person"><label>Recipient</label></input></repeat></group>'
        binds = ""
        if recipient:
            values = "/data/rows[true()]/person"
            binds = f"""<bind nodeset="/data/rows/person" type="string" required="true()" constraint="string-length(join('|', {values})) = string-length(join('|', distinct-values({values})))"/>
                <bind nodeset="/data/rows/activity/deliver/entity_id" calculate="../../../person"/>"""
        return _form(data, binds, body)

    def iteration(delivered, expression, ids, *, outer_count=None, stored_index=None):
        base = "/data/visits" if outer_count is None else "/data/rounds/visits"
        row = base + "/item"
        delivery = block("activity", "ConnectDeliverUnit", "deliver", delivered)
        data = f'<visits vellum:role="Repeat" ids="" count="" current_index=""><item jr:template="" id="" index="">{delivery}</item></visits>'
        body = f'<repeat nodeset="{row}" jr:count="{base}/@count" jr:noAddRemove="true()"/>'
        if outer_count is not None:
            data = f'<rounds jr:template="">{data}</rounds>'
            body = f'<repeat nodeset="/data/rounds" jr:count="{outer_count}" jr:noAddRemove="true()">{body}</repeat>'
        event = "xforms-ready" if outer_count is None else "jr-insert"
        index = stored_index or f"int({base}/@current_index)"
        binds = f"""<bind nodeset="{base}/@current_index" calculate="count({row})"/>
            <setvalue event="{event}" ref="{base}/@ids" value="join(' ', '{ids}')"/>
            <setvalue event="{event}" ref="{base}/@count" value="count-selected({base}/@ids)"/>
            <setvalue event="jr-insert" ref="{row}/@index" value="{index}"/>
            <setvalue event="jr-insert" ref="{row}/@id" value="selected-at({base}/@ids, ../@index)"/>
            <bind nodeset="{row}/activity/deliver/entity_id" calculate="../../../@{expression}"/>"""
        return _form(data, binds, body)

    def count_placement(delivered, member, ids, index="position(..)", outer_count=None):
        wrapper = "/data/" + ("outer/" if outer_count else "") + "visits"
        item = wrapper + "/item"
        data = (
            f'<visits><members/><total/><item jr:template=""><person/><at/>'
            + block("activity", "ConnectDeliverUnit", "deliver", delivered)
            + "</item></visits>"
        )
        body = f'<repeat nodeset="{item}" jr:count="{wrapper}/total" jr:noAddRemove="true()"/>'
        if outer_count is not None:
            data = f'<outer jr:template="">{data}</outer>'
            body = f'<repeat nodeset="/data/outer" jr:count="{outer_count}">{body}</repeat>'
        model = f"""
            <bind nodeset="{wrapper}/members" calculate="join(' ', '{ids}')"/>
            <bind nodeset="{wrapper}/total" type="xsd:int" calculate="count-selected(../members)"/>
            <bind nodeset="{item}" relevant="position() &lt; ../total"/>
            <bind nodeset="{item}/person" calculate="if(../at &lt; ../../total, selected-at(../../members, ../at), '')"/>
            <bind nodeset="{item}/at" type="xsd:int"/>
            <setvalue event="jr-insert" ref="{item}/person" value="if(position(..) &lt; int(../../total), selected-at(../../members, position(..)), '')"/>
            <setvalue event="jr-insert" ref="{item}/at" value="{index}"/>
            <bind nodeset="{item}/activity/deliver/entity_id" calculate="../../../{member}"/>"""
        return _form(data, model, body)

    def forwarded_group(name):
        activity = block("lesson", "ConnectLearnModule", "module", "<name>Lesson</name>")
        return _form(f"<{name}>{activity}</{name}><task><note/></task>")

    group_key = "xform:model/instance/*/*"
    group_place = "{http://example.org/t}"
    forwarded_ancestors = (
        refused("form", forwarded_group("module"), group_key, group_place + "module[1]"),
        accepted("form", forwarded_group("Module"), group_key, group_place + "Module[1]"),
        accepted("form", forwarded_group("task"), group_key, group_place + "task[1]"),
        accepted("form", forwarded_group("module"), group_key, group_place + "task[1]"),
    )

    module_content = "<name>Visit</name><description>About</description><time_estimate>0</time_estimate>"
    delivered = "<name>Visit</name><entity_id/><entity_name/><work_area_id/>"
    common = block("delivery", "ConnectDeliverUnit", "deliver", delivered) + block(
        "task", "ConnectTask", "task", "<name>Call</name><description/>"
    )
    condition = """<bind nodeset="/data/delivery" relevant="/data/action = 'visit'"/>
        <bind nodeset="/data/task" relevant="/data/action = 'call'"/>"""
    prompt = '<input ref="/data/action"><label>Action</label></input>'

    def rewritten(source, old, new):
        assert old.encode() in source
        return source.replace(old.encode(), new.encode())

    custody = "/data/rows[true()]/person"
    required = in_row("ConnectDeliverUnit", "deliver", delivered, recipient=True)
    # A supporting field condition and a differently quoted separator preserve
    # the whole-set comparison. The disjunction and row-local path don't.
    xml_constraint = (
        "string-length(join('|', " + custody + ")) = string-length(join('|', distinct-values(" + custody + ")))"
    )
    conjunction = "regex(., 'x') and (" + xml_constraint.replace("'|'", "&quot;::&quot;") + ")"
    weak = rewritten(required, xml_constraint, "regex(., 'x') or (" + xml_constraint + ")")
    row_local = rewritten(required, custody, "/data/rows/person")
    counted = in_row("ConnectLearnModule", "module", module_content, count="/data/maximum")
    counted = rewritten(counted, "<rows", "<maximum/><rows")
    bounded = rewritten(counted, "<model>", '<model><bind nodeset="/data/maximum" type="xsd:int" calculate="1"/>')
    assert bounded != counted
    guarded = _form("<action/>" + common, condition, prompt)
    negate = rewritten(guarded, "/data/action = 'call'", "not((/data/action = 'visit'))")
    guarded_and = rewritten(guarded, "/data/action = 'visit'", "((/data/action = 'visit') and true())")
    guarded_or = rewritten(guarded, "/data/action = 'visit'", "(/data/action = 'visit' and true()) or true()")
    return {
        "questions/connect-deliveries-share-receiver-key": (
            *pair("activity", None, None, in_row("ConnectDeliverUnit", "deliver", delivered), required),
            *pair("activity", None, None, weak, rewritten(required, xml_constraint, conjunction)),
            *pair("activity", None, None, row_local, required),
            *pair("activity", None, None, iteration(delivered, "id", "A A"), iteration(delivered, "id", "A B")),
            *pair(
                "activity",
                None,
                None,
                iteration(delivered, "index", "A A", stored_index="0"),
                iteration(delivered, "index", "A A"),
            ),
            *pair(
                "activity",
                None,
                None,
                iteration(delivered, "id", "A B", outer_count="2"),
                iteration(delivered, "id", "A B", outer_count="1"),
            ),
            *(
                replace(shape, readings=True)
                for shape in pair(
                    "activity",
                    None,
                    None,
                    count_placement(delivered, "person", "A A"),
                    count_placement(delivered, "person", "A B"),
                )
            ),
            *pair(
                "activity",
                None,
                None,
                count_placement(delivered, "at", "A A", index="0"),
                count_placement(delivered, "at", "A A"),
            ),
            *(
                replace(shape, readings=True)
                for shape in pair(
                    "activity",
                    None,
                    None,
                    count_placement(delivered, "person", "A B", outer_count="2"),
                    count_placement(delivered, "person", "A B", outer_count="1"),
                )
            ),
        ),
        "questions/connect-repeats-module-completion-key": (
            *pair(
                "activity",
                None,
                None,
                in_row("ConnectLearnModule", "module", module_content),
                in_row("ConnectLearnModule", "module", module_content, count="1"),
            ),
            *pair("activity", None, None, counted, bounded),
        ),
        "questions/several-connect-assessment-blocks-in-one-form-or-one-inside-a": pair(
            "activity",
            None,
            None,
            in_row("ConnectAssessment", "assessment", "<user_score/>"),
            in_row("ConnectAssessment", "assessment", "<user_score/>", count="0"),
        ),
        "questions/connect-deliver-unit-and-task-in-one-form": (
            *pair("delivery", None, None, _form("<action/>" + common, body=prompt), guarded),
            *pair("delivery", None, None, guarded_or, guarded_and),
            *pair("delivery", None, None, guarded_or, negate),
        ),
        "questions/connect-forwarded-ancestor-name": forwarded_ancestors,
        "questions/connect-unit-id-changed-by-form-editor": pair(
            "lesson", "module", None, lesson("0", "earlier"), lesson("0")
        ),
        "questions/connect-assessment-without-score": pair(
            "score", "assessment", "user_score", _form(score), with_score
        ),
        "questions/connect-value-that-the-editor-clears": pair(
            "visit", "deliver", "entity_id", unit("stable"), unit("")
        ),
        "questions/connect-estimate-outside-receiver-range": (
            *pair("lesson", "module", "time_estimate", lesson("2147483648"), lesson("0000")),
            *pair("lesson", "module", "description", lesson("2", description=""), lesson("2")),
        ),
        "questions/connect-block-text-read-as-an-instance": pair(
            "lesson",
            "module",
            "description",
            lesson("7", description="instance('casedb')"),
            lesson("7", description="instance ('casedb')"),
        ),
        "questions/a-connect-learn-module-or-task-id-longer-than-50-characters-or": pair(
            long, None, None, long_module, long_delivery
        ),
        "questions/connect-work-area-update-photo-not-forwarded": pair("area", None, None, update, malformed),
        "questions/connect-work-area-update": pair("area", None, None, malformed, update),
    }


def _grouped_root_child_shapes():
    """A visit menu whose case list groups its tiles by parent, its first form a follow-up, with a household menu
    under it (``groupedRootChildFixture.ts``, built as HQ builds it). Beside a registration the root lists its forms
    with no case chosen, so the child's carried group of parents reads a case no step chose
    (``TileGroupingRuntimeTest``); alone, the root asks for the visit first; a child showing its form in the root's
    screen keeps the root forms first too."""
    group = ("join(' ', distinct-values(instance('casedb')/casedb/case[@case_id = "
             "instance('commcaresession')/session/data/case_id]/index/parent))")
    several = ("join(' ', distinct-values(instance('casedb')/casedb/case[selected(join(' ', "
               "instance('selected_cases')/results/value), @case_id)]/index/parent))")
    session = '<instance id="casedb" src="jr://instance/casedb"/><instance id="commcaresession" src="jr://instance/session"/>'
    chosen = '<instance id="casedb" src="jr://instance/casedb"/><instance id="selected_cases" src="jr://instance/selected-entities/selected_cases"/>'

    def suite(menus, *, multiple=False):
        case, function, instances = (
            ("selected_cases", several, chosen) if multiple else ("case_id", group, session)
        )
        tag = 'instance-datum max-select-value="10"' if multiple else "datum"
        visits = "instance('casedb')/casedb/case[@case_type='visit']"
        households = "instance('casedb')/casedb/case[@case_type='household']"
        return f"""<suite>
            <entry><command id="m0-f0"/>{instances}<session>
              <{tag} id="{case}" nodeset="{visits}" value="./@case_id"/>
              <datum id="{case}_parent_ids" function="{function}"/>
            </session></entry>
            <entry><command id="m0-f1"/><session><datum id="case_id_new_visit_0" function="uuid()"/></session></entry>
            <entry><command id="m1-f0"/>{instances}<session>
              <datum id="{case}_parent_ids" function="{function}"/>
              <datum id="case_id_household" nodeset="{households}" value="./@case_id"/>
            </session></entry>
            {menus}
            </suite>""".encode()

    def use(shape, menus, *, registration=True, multiple=False):
        forms = [{"doc_type": "Form", "unique_id": "visit", "requires": "case"}]
        if registration:
            forms.append({"doc_type": "Form", "unique_id": "register", "requires": "none"})
        short = {
            "case_tile_template": "custom",
            "case_tile_group": {"doc_type": "CaseTileGroupConfig", "index_identifier": "parent", "header_rows": 1},
        }
        root = _detail_module(short=short, unique_id="visits", case_type="visit", forms=forms)
        child = _module(
            [{"doc_type": "Form", "unique_id": "check", "requires": "case"}],
            unique_id="households", case_type="household", root_module_id="visits",
        )
        sources = {"visit": _form(data="<note/>"), "check": _form(data="<remark/>")}
        if registration:
            sources["register"] = _form(data="<name/>")
        app = _with_forms(_app([root, child]), **sources)
        return shape(
            "app", app, "schema:CaseTileGroupConfig.index_identifier",
            "/modules/0/case_details/short/case_tile_group/index_identifier",
            entry_suites=(suite(menus, multiple=multiple),),
        )

    beside = '<menu id="m0"><command id="m0-f0"/><command id="m0-f1"/></menu><menu id="m1" root="m0"><command id="m1-f0"/></menu>'
    alone = '<menu id="m0"><command id="m0-f0"/></menu><menu id="m1" root="m0"><command id="m1-f0"/></menu>'
    above = '<menu id="m0"><command id="m0-f0"/></menu><menu id="m0"><command id="m1-f0"/></menu>'
    return {
        "menus-and-case-lists/child-menu-reading-a-grouped-root-case-its-root-never-asks-for": (
            use(refused, beside),
            use(refused, beside, multiple=True),
            use(refused, above, registration=False),
            use(accepted, alone, registration=False),
            use(accepted, alone, registration=False, multiple=True),
        ),
    }


@pytest.mark.parametrize(("operator", "test"), [("and", "true()"), ("or", "false()")])
def test_lookup_worker_read_does_not_rescan_boolean_prefixes(operator, test):
    """Every literal lets the chain continue. Re-deciding the left side at each
    operator would revisit the first literal once per remaining test."""
    class FirstLiteral(list):
        reads = 0

        def __getitem__(self, key):
            self.reads += 1
            return super().__getitem__(key)

        def __iter__(self):
            self.reads += 1
            return super().__iter__()

    def prefix_reads(size):
        worker = "instance('commcaresession')/session/context/username"
        condition = f" {operator} ".join([test] * size + [f"{worker} != ''"])
        tree = observed_manifest.expression_tree(f"if({condition}, 'yes', 'no')")
        node = tree[2][0]
        while node[2][0] == "binary":
            node = node[2]
        first = node[2] = FirstLiteral(node[2])
        assert classes._lookup_read(tree).requires_session
        return first.reads

    assert prefix_reads(64) == prefix_reads(4) > 0


def _case_list_lookup_shapes():
    valid = {
        "lookup_enabled": True,
        "lookup_action": "org.example.SCAN",
        "lookup_name": "Scan a card",
        "lookup_extras": [{"key": "mode", "value": "concat('open', ' visits')"}],
        "lookup_responses": [{"key": "primary"}, {"key": "fallback"}],
    }

    def use(shape, key, *, detail="short", entry_suites=(), standing=None, legacy=False, **changes):
        forms = [{"doc_type": "Form", "unique_id": "visit", "requires": "case"}] if entry_suites else []
        app = _app([_detail_module(forms=forms, **{detail: {**valid, **changes}})])
        if entry_suites:
            app = _with_forms(app, visit=_form(data="<note/>"))
        return shape("app", app, f"schema:Detail.{key}", f"/case_details/{detail}/{key}",
                     entry_suites=entry_suites, standing=standing, legacy_lookup=legacy)

    def opening(session, menu=""):
        return f'''<suite><detail id="m0_case_short"/><entry><command id="m0-f0"/>{session}
            <session><datum id="case_id" detail-select="m0_case_short"/></session>
            </entry>{menu}</suite>'''.encode()

    declaration = '<instance id="commcaresession" src="jr://instance/session"/>'
    loaded = opening(declaration)
    conflict = opening('<instance id="commcaresession" src="jr://fixture/other"/>')
    duplicate = opening(declaration * 2)
    menu = '<menu id="m0"><command id="m0-f0"/>{}</menu>'
    duplicate_menu = opening(declaration, menu.format(declaration * 2))
    repeated_route = opening(declaration, menu.format(declaration))
    other_route = opening("", f'''<menu id="other"><command id="m0-f1"/>{declaration * 2}</menu>''')
    separate_choices = opening("", f'''<entry><command id="m0-f1"/><session><datum id="other"/></session></entry>
        <menu id="m0"><command id="m0-f0"/><command id="m0-f1"/>{declaration * 2}</menu>''')
    worker = [{"key": "worker", "value": "instance('commcaresession')/session/context/username"}]
    context = "instance('commcaresession')/session/context"
    nested = [{"key": "badge", "value": f"concat({context}/username, ':', substr({context}/userid, 0, 4))"}]
    identifier = [{"key": "id", "value": f"concat('id:', substr({context}/userid, 0, 4))"}]
    greeting = [{"key": "greeting", "value": "upper-case('hello')"}]
    dormant = [{"key": "fallback", "value": f"if(1 = 0, {context}/username, 'guest')"}]
    signed_dormant = [{"key": "badge", "value": f"if(-1 > 0, {context}/username, 'guest')"}]

    def normalized(value):
        return rf"replace(replace({value}, '[ \t\r\n]+', ' '), '^ | $', '')"

    calculated = [
        [*dormant, *worker],
        [*worker, *greeting],
        [*worker, {"key": "greeting", "value": normalized("' hi '")}],
        [{"key": "worker", "value": normalized(f"{context}/username")}],
        [*worker, {"key": "greeting", "value": f"concat('Hi ', {context}/username)"},
         {"key": "shout", "value": "upper-case('hello')"}],
        [{"key": "badge", "value": f"lower-case({context}/username)"}],
        [{"key": "badge", "value": f"translate({context}/username, 'aeiou', 'AEIOU')"}],
        [{"key": "length", "value": f"string-length({context}/username)"}],
        [*worker, {"key": "nearest", "value": "round(1.5)"}],
        [{"key": "badge", "value": f"if(contains({context}/username, '@'), 'email', 'name')"}],
        [{"key": "badge", "value": "concat(" + ", ".join([f"{context}/username"] + ["'x'"] * 12) + ")"}],
        [{"key": "badge", "value": f"if(1 = 1, {context}/username, 'guest')"}],
        [{"key": "badge", "value": f"if(-1 < 0, {context}/username, 'guest')"}],
        [{"key": "badge", "value": f"cond(0 < -1, 'guest', -2 <= -2, {context}/userid, 'none')"}],
        [{"key": "badge", "value": f"if({context}/userid != '', {context}/username, 'guest')"}],
        [{"key": "badge", "value": f"cond(1 = 0, 'guest', 2 >= 1, {context}/username, {context}/userid)"}],
    ]
    needs_existing_session = [
        [{"key": "more", "value": f"{context}/{field}"}]
        for field in ("deviceid", "appversion", "drift", "window_width", "applanguage")
    ] + [
        [*worker, {"key": "badge", "value": f"concat('id:', {context}/{field})"}]
        for field in ("deviceid", "appversion")
    ] + [
        [{"key": "more", "value": normalized(f"{context}/deviceid")}],
        [{"key": "language", "value": f"if(count({context}/applanguage) > 0, {context}/applanguage, '')"}],
        [*worker, {"key": "greeting", "value": f"if(false(), {context}/deviceid, 'guest')"}],
        [*worker, {"key": "greeting", "value": f"if({context}/deviceid != '', {context}/username, 'guest')"}],
    ]
    unsupported = [
        [*worker, {"key": "greeting", "value": expression}]
        for expression in (
            "upper-case('hello', 'world')",
            "translate('hello', 'h')",
            "string-length()",
            "round(1.5, 1)",
            "count('hello')",
            "missing-function('hello')",
            "substring('hello', 1, 3)",
            "normalize-space(' hi ')",
            "replace(' hi ', ' ')",
            f"{context}/unknown",
            f"{context}/deviceid/other",
            f"cond(true(), {context}/userid, false(), 'guest')",
            f"lower-case({context}/username[1])",
        )
    ]

    dynamic = [{"key": "mode", "value": "properties/mode"}]
    force = {"key": "force_xpath_parsing", "value": "yes"}
    quoted = {"key": "force_xpath_parsing", "value": "'yes'"}
    return {
        "menus-and-case-lists/null-entry-in-case-columns": (
            use(refused, "columns", columns=[_column(), None]),
            use(accepted, "columns", columns=[_column()]),
        ),
        "menus-and-case-lists/callout-with-no-extras-or-no-responses": (
            use(refused, "lookup_extras", lookup_responses=[]),
            use(accepted, "lookup_extras"),
        ),
        "menus-and-case-lists/lookup-on-the-long-detail-tabbed-or-not": (
            use(refused, "lookup_action", detail="long"),
            use(accepted, "lookup_action"),
        ),
        "menus-and-case-lists/lookup-enabled-lookup-action": (
            use(refused, "lookup_action", lookup_action=""),
            use(refused, "lookup_action", lookup_name=""),
            use(refused, "lookup_action", lookup_action=" "),
            use(refused, "lookup_action", lookup_name=" \t"),
            use(accepted, "lookup_action", lookup_name=" Scan a card"),
            use(accepted, "lookup_action", lookup_action="org.example.SCAN "),
            use(accepted, "lookup_action", lookup_extras=dynamic),
            use(accepted, "lookup_action", lookup_extras=[{"key": "mode", "value": "1+ 2"}]),
            use(accepted, "lookup_action", lookup_extras=[{"key": "mode", "value": "1+2"}]),
            use(accepted, "lookup_action", lookup_extras=[{"key": "mode", "value": "1 + 2"}]),
            use(accepted, "lookup_action", lookup_responses=[{"key": " repeat "}, {"key": " repeat "}]),
            use(accepted, "lookup_action"),
            use(accepted, "lookup_action", lookup_enabled=False, lookup_extras=dynamic),
        ),
        "menus-and-case-lists/lookup-extras-explicit-evaluation": (
            use(refused, "lookup_extras", lookup_extras=[
                {"key": "mode", "value": "1 + 2"},
                {"key": "force_xpath_parsing", "value": "yes"},
            ]),
            replace(
                use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "1 + 2"}]),
                standing=manifest_usage.HELD,
            ),
            # The flag cannot supply a case before selection. An unsupported
            # global argument, by contrast, has no such relative-path refusal.
            use(accepted, "lookup_extras", lookup_extras=[*dynamic, force],
                standing=manifest_usage.REFUSED),
            use(accepted, "lookup_extras", lookup_extras=[
                {"key": "mode", "value": "substring('hello', 1, 3)"}, force,
            ], standing=manifest_usage.HELD_NEW),
        ),
        "menus-and-case-lists/lookup-extra-with-a-fixed-integer-sum": (
            use(refused, "lookup_extras", lookup_extras=[{"key": "mode", "value": "1 + 2"}]),
            replace(use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "'3'"}]),
                    standing=manifest_usage.HELD),
            replace(use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "2147483647 + 1"}]),
                    standing=manifest_usage.HELD),
            replace(use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "1.0 + 2"}]),
                    standing=manifest_usage.HELD),
            use(refused, "lookup_extras", lookup_extras=[{"key": "mode", "value": "1+2"}]),
            replace(use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "1+ 2"}]),
                    standing=manifest_usage.HELD),
            replace(
                use(accepted, "lookup_extras", lookup_extras=[
                    {"key": "mode", "value": "1 + 2"}, {"key": "force_xpath_parsing", "value": "yes"},
                ]),
                standing=manifest_usage.HELD,
            ),
            replace(
                use(accepted, "lookup_extras", lookup_extras=[
                    {"key": "mode", "value": "1 + 2"}, {"key": "second", "value": "properties/mode"},
                ]),
                standing=manifest_usage.REFUSED,
            ),
        ),
        "menus-and-case-lists/lookup-extra-relative-without-case-context": (
            use(refused, "lookup_extras", lookup_extras=[{"key": "mode", "value": "scan"}]),
            use(refused, "lookup_extras", lookup_extras=dynamic),
            use(refused, "lookup_extras", lookup_extras=[*worker, *dynamic, force]),
            use(refused, "lookup_extras", lookup_extras=[*worker, *dynamic, force, quoted]),
            use(refused, "lookup_extras", lookup_extras=[*worker, *dynamic, quoted, force], legacy=True),
            use(accepted, "lookup_extras", lookup_extras=[*worker, *dynamic, force, quoted], legacy=True),
            use(accepted, "lookup_extras", lookup_extras=[*worker, *dynamic], legacy=True),
            use(accepted, "lookup_extras",
                lookup_extras=[*worker, *dynamic, {"key": "mode", "value": "'fixed'"}, force]),
            use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "'properties/mode'"}]),
            use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "properties/mode/name"}]),
            use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "'scan'"}]),
        ),
        "menus-and-case-lists/lookup-extras-key-value": (
            use(accepted, "lookup_extras", lookup_extras=nested),
            use(accepted, "lookup_extras", entry_suites=(loaded,), lookup_extras=dormant),
            use(accepted, "lookup_extras", lookup_extras=[*worker, *dynamic, force, quoted], legacy=True),
            *(use(accepted, "lookup_extras", entry_suites=(loaded,), lookup_extras=rows)
              for rows in needs_existing_session),
            *(use(accepted, "lookup_extras", lookup_extras=rows) for rows in calculated),
            *(use(refused, "lookup_extras", entry_suites=(opening(""),), lookup_extras=rows) for rows in unsupported),
            use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "1+ 2"}]),
            use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "1+2"}]),
            use(accepted, "lookup_extras", lookup_extras=dynamic),
            use(accepted, "lookup_extras"),
            use(accepted, "lookup_extras", lookup_extras=[
                {"key": "worker", "value": "instance('commcaresession')/session/context/username"},
            ]),
            use(refused, "lookup_extras", entry_suites=(loaded,), lookup_extras=[
                {"key": "worker", "value": "instance('commcaresession')/session/context/@username"},
            ]),
        ),
        "menus-and-case-lists/lookup-extra-reads-unloaded-session": (
            use(refused, "lookup_extras", entry_suites=(opening(""),), lookup_extras=worker),
            # A skipped reference is a global calculation. An unbound expression
            # still stops the read, but the list gets no new session column.
            *(use(accepted, "lookup_extras", entry_suites=(suite,), lookup_extras=rows,
                  standing=manifest_usage.HELD) for rows in (dormant, signed_dormant)
              for suite in (loaded, opening(""), conflict, duplicate)),
            use(accepted, "lookup_extras", entry_suites=(opening(""),),
                lookup_extras=[*worker, *dormant, {"key": "worker", "value": "'fixed'"}],
                standing=manifest_usage.HELD),
            use(refused, "lookup_extras", legacy=True, entry_suites=(opening(""),),
                lookup_extras=[*worker, quoted, force]),
            use(accepted, "lookup_extras", legacy=True, entry_suites=(opening(""),),
                lookup_extras=[*worker, force, quoted], standing=manifest_usage.HELD),
            use(accepted, "lookup_extras", legacy=True, entry_suites=(opening(""),),
                lookup_extras=[*worker, *dynamic], standing=manifest_usage.HELD),
            use(accepted, "lookup_extras", legacy=True, entry_suites=(opening(""),),
                lookup_extras=[*worker, *dynamic, force], standing=manifest_usage.REFUSED),
            use(accepted, "lookup_extras", legacy=True, entry_suites=(opening(""),),
                lookup_extras=[*worker, *dynamic, force, quoted], standing=manifest_usage.HELD),
            *(use(refused, "lookup_extras", entry_suites=(opening(""),), lookup_extras=rows)
              for rows in calculated),
            *(use(accepted, "lookup_extras", entry_suites=(loaded,), lookup_extras=rows, standing=manifest_usage.HELD)
              for rows in calculated),
            use(accepted, "lookup_extras", entry_suites=(opening(""),), lookup_extras=greeting,
                standing=manifest_usage.HELD),
            use(refused, "lookup_extras", entry_suites=(opening(""),), lookup_extras=nested),
            use(refused, "lookup_extras", entry_suites=(opening(""),), lookup_extras=[*worker, *nested]),
            use(refused, "lookup_extras", entry_suites=(other_route,), lookup_extras=identifier),
            use(refused, "lookup_extras", entry_suites=(separate_choices,), lookup_extras=worker),
            use(accepted, "lookup_extras", entry_suites=(opening("", menu.format(declaration)),),
                lookup_extras=worker, standing=manifest_usage.HELD),
            *(use(accepted, "lookup_extras", entry_suites=(opening(""),),
                  lookup_extras=rows, standing=manifest_usage.HELD_NEW) for rows in unsupported + needs_existing_session),
            *(use(accepted, "lookup_extras", entry_suites=(loaded,),
                  lookup_extras=rows, standing=manifest_usage.HELD) for rows in needs_existing_session),
            use(refused, "lookup_extras", entry_suites=(opening(""),),
                lookup_extras=[*worker, {"key": "more", "value": f"{context}/deviceid"},
                               {"key": "more", "value": "'fixed'"}]),
            *(use(accepted, "lookup_extras", entry_suites=(invalid,), lookup_extras=worker,
                  standing=manifest_usage.HELD_NEW) for invalid in (duplicate, duplicate_menu)),
            use(accepted, "lookup_extras", entry_suites=(duplicate, loaded), lookup_extras=nested,
                standing=manifest_usage.HELD_NEW),
            use(accepted, "lookup_extras", entry_suites=(repeated_route,), lookup_extras=nested,
                standing=manifest_usage.HELD),
            use(refused, "lookup_extras", entry_suites=(opening(""),),
                case_tile_template="custom", lookup_extras=worker),
            use(accepted, "lookup_extras", entry_suites=(loaded,), lookup_extras=worker, standing=manifest_usage.HELD),
            use(accepted, "lookup_extras", entry_suites=(conflict,),
                lookup_extras=worker, standing=manifest_usage.HELD_NEW),
            use(accepted, "lookup_extras", entry_suites=(opening(""), loaded),
                lookup_extras=worker, standing=manifest_usage.HELD),
            use(accepted, "lookup_extras", entry_suites=(opening(""),),
                lookup_extras=[*worker, {"key": "worker", "value": "'fixed'"}], standing=manifest_usage.HELD),
            use(accepted, "lookup_extras", entry_suites=(opening(""),),
                lookup_extras=[*worker, *dynamic], standing=manifest_usage.REFUSED),
            use(unsettled, "lookup_extras", lookup_extras=worker, standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/lookup-extras-ordered-protocol-rows": (
            use(refused, "lookup_extras", lookup_extras=[
                {"key": "force_xpath_parsing", "value": "yes"},
                {"key": "mode", "value": "properties/mode"},
                {"key": "mode", "value": "3  *  4"},
                {"key": "force_xpath_parsing", "value": "'yes'"},
                {"key": "region", "value": "North district"},
            ]),
            use(accepted, "lookup_extras", lookup_extras=[
                {"key": "mode", "value": "'first'"},
                {"key": "mode", "value": "substring('unknown', 0, 2)"},
            ]),
            use(refused, "lookup_extras", lookup_extras=[{"key": "", "value": "'unnamed'"}]),
        ),
        "menus-and-case-lists/lookup-extras-global-calculations": (
            use(refused, "lookup_extras", lookup_extras=greeting),
            use(refused, "lookup_extras", entry_suites=(loaded,), lookup_extras=dormant),
            use(refused, "lookup_extras", entry_suites=(opening(""),), lookup_extras=signed_dormant),
            *(use(refused, "lookup_extras", entry_suites=(loaded,), lookup_extras=rows)
              for rows in needs_existing_session),
            *(use(refused, "lookup_extras", entry_suites=(loaded,), lookup_extras=rows) for rows in calculated),
            use(refused, "lookup_extras", lookup_extras=[
                {"key": "mode", "value": "concat('visit-', substr('north', 0, 2))"},
                {"key": "quantity", "value": "3  *  4"},
                {"key": "force_xpath_parsing", "value": "yes"},
            ]),
            use(refused, "lookup_extras", lookup_extras=[{"key": "quantity", "value": "1+ 2"}]),
            use(accepted, "lookup_extras", lookup_extras=[{"key": "mode", "value": "substring('unknown', 0, 2)"}]),
        ),
        "menus-and-case-lists/lookup-case-row-result-expression": (
            use(refused, "lookup_field_template",
                lookup_field_template="concat('id:', substring-after(scan_id, '-'))",
                lookup_field_header={"en": "Match"}, lookup_display_results=True),
            use(refused, "lookup_field_template", case_tile_template="custom",
                lookup_field_template="concat('id:', substring-after(scan_id, '-'))",
                lookup_field_header={"en": "Match"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="substring(scan_id, 1, 2)",
                lookup_field_header={"en": "Match"}, lookup_display_results=True),
            use(refused, "lookup_field_template", lookup_field_template="''",
                lookup_field_header={"en": ""}, lookup_display_results=True),
        ),
        "menus-and-case-lists/lookup-result-mapping-without-an-expression": (
            use(refused, "lookup_field_template", lookup_field_template=" ",
                lookup_field_header={"en": "Match"}, lookup_display_results=True),
            use(refused, "lookup_field_template", lookup_field_template=" ",
                lookup_field_header={"en": ""}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="''",
                lookup_field_header={"en": "Match"}, lookup_display_results=True),
        ),
        "menus-and-case-lists/lookup-case-id-result-without-a-header-map": (
            use(refused, "lookup_display_results", lookup_field_template="@case_id",
                lookup_field_header={}, lookup_display_results=True),
            use(refused, "lookup_display_results", lookup_field_template="scan_id",
                lookup_field_header={}, lookup_display_results=True),
            use(accepted, "lookup_display_results", lookup_field_template="@case_id",
                lookup_field_header={"en": ""}, lookup_display_results=True),
            use(refused, "lookup_display_results", lookup_field_template="external_id",
                lookup_field_header={}, lookup_display_results=True),
            use(refused, "lookup_display_results", lookup_field_template="substring-after(scan_id, '-')",
                lookup_field_header={}, lookup_display_results=True),
            use(refused, "lookup_display_results", lookup_field_template="@case_id", lookup_display_results=True),
            use(accepted, "lookup_display_results", lookup_field_template="@case_id",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
        ),
        "menus-and-case-lists/lookup-display-results-lookup-field-header-lookup-field-template": (
            use(accepted, "lookup_field_template", lookup_field_template="scan_id",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="concat(scan_id, '')",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="concat(scan_id, '-suffix')",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="concat('prefix', @case_id)",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="concat('prefix', scan_id, notes)",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="external_id",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(refused, "lookup_field_template", lookup_field_template="substring(scan_id, 1, 2)",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="@case_id", lookup_display_results=True),
            use(refused, "lookup_field_template", lookup_field_template="@case_id",
                lookup_field_header={"en": ["Invalid heading"]}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="@case_id",
                lookup_field_header={"en": "Confidence"}, lookup_display_results=True),
            use(accepted, "lookup_field_template", lookup_field_template="@case_id", lookup_display_results=False),
        ),
    }


def _lookup_count_shapes():
    key = "session-path:session/data/fingerprintquery"
    path = "instance('commcaresession')/session/data/fingerprintquery"
    raw = _form(data="<count/>", model=f'<bind nodeset="/data/count" calculate="{path}"/>')
    guarded = _form(data="<count/>", model=(
        f'<bind nodeset="/data/count" calculate="if(count({path}) = 1, number({path}[1]), &apos;&apos;)"/>'
    ))
    unindexed_guard = _form(data="<count/>", model=(
        f'<bind nodeset="/data/count" calculate="if(count({path}) = 1, number({path}), &apos;&apos;)"/>'
    ))
    wrong_guard = _form(data="<count/>", model=(
        f'<bind nodeset="/data/count" calculate="if(count({path}) &gt; 0, number({path}[1]), &apos;&apos;)"/>'
    ))
    lookup = '<detail id="visits"><lookup action="org.example.LOOKUP"/></detail>'
    select = '<datum id="case_id" nodeset="case" value="./@case_id" detail-select="visits"/>'

    def suite(*selections):
        return (
            f'<suite version="1">{lookup}<entry><form>http://example.org/t</form>'
            f'<session>{"".join(selections)}</session></entry></suite>'
        ).encode()

    def survey(source, *, advanced=False):
        form = {
            **_form_json("none"),
            "form_type": "module_form",
            "post_form_workflow": "default",
            **({
                "doc_type": "AdvancedForm",
                "arbitrary_datums": [{"datum_id": "fingerprintquery", "datum_function": "'Declared result'",
                                      "doc_type": "ArbitraryDatum"}],
            } if advanced else {}),
        }
        menu = _module([form], doc_type="AdvancedModule" if advanced else "Module",
                       module_type="advanced" if advanced else "basic", case_type="")
        return _app(
            [menu], cloudcare_enabled=False, use_custom_suite=False,
            _attachments={"f.xml": source.decode()},
        )

    guarded_source = _form(data="<count/>", model=(
        f'<bind nodeset="/data/count" calculate="if(count({path}) = 0, &apos;No result&apos;, string({path}[1]))"/>'
    ))
    guarded_second_source = guarded_source.replace(
        b"fingerprintquery[1]", b"fingerprintquery[2]",
    )
    absent_in_reached_branch = guarded_second_source.replace(
        b"fingerprintquery) = 0", b"fingerprintquery) = 2",
    )
    assert absent_in_reached_branch != guarded_second_source
    ordered = _form(data="<count/>", model=(
        f'<bind nodeset="/data/count" calculate="concat(count({path}), &apos;:&apos;,'
        f' if(count({path}) &gt;= 2, string({path}[2]), &apos;-&apos;))"/>'
    ))
    early_second = ordered.replace(b'&gt;= 2', b'&gt;= 1')
    unguarded_second = ordered.replace(b'&gt;= 2', b'&gt;= 0')
    filtered = _form(data="<count/>", model=(
        f'<bind nodeset="/data/count" calculate="count({path}[number(.) &gt;= 2])"/>'
    ))
    site = "bind[1]/@calculate"
    # A link and an opening value read the counts on the entry's frame, as a form's own logic does.
    present = f"count({path}) &gt; 0"
    first = f"if(count({path}) &gt; 0, {path}[1], &apos;none&apos;)"

    def frame_suite(*selections, link=present, value=first):
        return (
            f'<suite version="1">{lookup}<entry><form>http://example.org/t</form>'
            '<command id="m0-f0"><text><locale id="c"/></text></command>'
            '<instance id="casedb" src="jr://instance/casedb"/>'
            '<instance id="commcaresession" src="jr://instance/session"/>'
            f'<session>{"".join(selections)}<datum id="seen" function="{value}"/></session>'
            f'<stack><create if="{link}"><command value="&apos;m0&apos;"/><datum id="case_id" value="{value}"/>'
            '</create></stack></entry></suite>'
        ).encode()

    def linked(*, opening=False, xpath=f"count({path}) > 0"):
        form = {
            **_form_json(),
            "post_form_workflow": "form",
            "form_links": [{
                "doc_type": "FormLink", "xpath": xpath, "form_id": "f",
                "datums": [{"doc_type": "FormDatum", "name": "case_id",
                            "xpath": f"if(count({path}) > 0, {path}[1], 'none')"}],
            }],
            **({
                "doc_type": "AdvancedForm",
                "arbitrary_datums": [{"datum_id": "fingerprintquery", "datum_function": "'Declared result'",
                                      "doc_type": "ArbitraryDatum"}],
            } if opening else {}),
        }
        return _app([_module([form], **({"doc_type": "AdvancedModule", "module_type": "advanced"}
                                        if opening else {}))])

    named_slot = '<datum id="fingerprintquery" function="&apos;Opening result&apos;"/>'
    link_site = "/modules/0/forms/0/form_links/0/xpath"
    link_datum_site = "/modules/0/forms/0/form_links/0/datums/0/xpath"
    return {
        "expressions-and-data/fingerprintquery-as-an-opening-value": (
            refused("form", raw, key, site, readings=True,
                    entry_suites=(suite('<datum id="fingerprintquery" function="&apos;Opening result&apos;"/>'),)),
            accepted("form", raw, key, site, readings=True, entry_suites=(suite(select),)),
        ),
        "expressions-and-data/companion-lookup-values": (
            refused("form", raw, key, site, readings=True, entry_suites=(suite(
                '<datum id="fingerprintquery" function="&apos;Opening result&apos;"/>', select,
            ),)),
            accepted("form", raw, key, site, readings=True, entry_suites=(suite(select),)),
            accepted("form", guarded, key, site, readings=True, uses=2, entry_suites=(suite(select),),
                     standing=manifest_usage.HELD),
        ),
        "expressions-and-data/guarded-fingerprint-query-without-a-supplier": (
            refused("app", survey(guarded_source), key, site, readings=True, uses=2, authored=True),
            refused("app", survey(guarded_second_source), key, site, readings=True, uses=2, authored=True),
            replace(
                accepted("app", survey(raw), key, site, readings=True, authored=True),
                standing=manifest_usage.REFUSED,
            ),
        ),
        "expressions-and-data/bare-fingerprint-query-without-a-supplier": (
            refused("app", survey(raw), key, site, readings=True, authored=True),
            refused("app", survey(absent_in_reached_branch), key, site, readings=True, uses=2, authored=True),
            accepted("app", survey(guarded_source), key, site, readings=True, uses=2, authored=True),
            accepted("app", survey(raw, advanced=True), key, site, readings=True, authored=True),
        ),
        "expressions-and-data/companion-lookup-counts": (
            refused("form", ordered, key, site, readings=True, uses=3),
            refused("form", early_second, key, site, readings=True, uses=3),
            refused("form", filtered, key, site, readings=True),
            accepted("form", unguarded_second, key, site, readings=True, uses=3,
                     standing=manifest_usage.UNDECIDED),
            accepted("form", raw, key, site, readings=True, standing=manifest_usage.UNDECIDED),
            refused("app", linked(), key, link_site, readings=True),
            refused("app", linked(), key, link_datum_site, readings=True, uses=2),
            refused("suite", frame_suite(select), key, "stack[1]/create[1]/@if", readings=True),
            refused("suite", frame_suite(select), key, "create[1]/datum[1]/@value", readings=True, uses=2),
            refused("suite", frame_suite(select), key, "session[1]/datum[2]/@function", readings=True, uses=2),
            # A position no guard proves present, as in a form's own logic.
            accepted("app", linked(xpath=f"{path}[1] > 0"), key, link_site, readings=True,
                     standing=manifest_usage.UNDECIDED),
            # The opening value named for the companion slot joins it only once Core computes it.
            accepted("app", linked(opening=True), key, link_site, readings=True,
                     standing=manifest_usage.UNDECIDED),
            accepted("suite", frame_suite(named_slot, select), key, "stack[1]/create[1]/@if", readings=True,
                     standing=manifest_usage.UNDECIDED),
        ),
        "expressions-and-data/companion-lookup-count": (
            accepted("form", raw, key, site, readings=True, standing=manifest_usage.UNDECIDED),
            replace(accepted("form", wrong_guard, key, site, readings=True, uses=2),
                    standing=manifest_usage.HELD),
            replace(unsettled("form", guarded, key, site, readings=True, uses=2),
                    standing=manifest_usage.HELD),
            replace(accepted("form", guarded, key, site, readings=True, uses=2,
                             entry_suites=(suite(select.replace("case_id", "parent_id"), select),)),
                    standing=manifest_usage.HELD),
            refused("form", guarded, key, site, readings=True, uses=2,
                    entry_suites=(suite(select.replace("visits", "another_detail").replace("case_id", "parent_id"), select),)),
            refused("form", guarded, key, site, readings=True, uses=2,
                    entry_suites=(suite(select),)),
            refused("form", unindexed_guard, key, site, readings=True, uses=2,
                    entry_suites=(suite(select),)),
            accepted("form", unindexed_guard, key, site, readings=True, uses=2,
                     entry_suites=(suite(select.replace("case_id", "parent_id"), select),)),
        ),
    }


def _search_wire_shapes():
    def suite(content):
        return f"<suite><remote-request><session><query>{content}</query></session></remote-request></suite>".encode()

    outside = {"standing": manifest_usage.UNHELD}
    return {
        "case-search/field-key-without-a-search-heading": (
            refused("app", _app([_search_module(properties=[
                _prompt("heading", is_group=True, group_key="first"), _prompt("place", group_key="second"),
            ])]), "schema:CaseSearchProperty.group_key", "/properties/1/group_key"),
            accepted("app", _app([_search_module(properties=[
                _prompt("heading", is_group=True, group_key="first"), _prompt("place", group_key="first"),
            ])]), "schema:CaseSearchProperty.group_key", "/properties/1/group_key", standing=manifest_usage.HELD),
            refused("suite", suite('<group key="first"/><prompt key="place" group_key="second"/>'),
                    "parser:QueryPromptParser/prompt@group_key", "prompt[1]/@group_key"),
            accepted("suite", suite('<group key="first"/><prompt key="place" group_key="first"/>'),
                     "parser:QueryPromptParser/prompt@group_key", "prompt[1]/@group_key", standing=manifest_usage.HELD),
            accepted("suite", suite('<prompt key="place" group_key="second"/>'),
                     "parser:QueryPromptParser/prompt@group_key", "prompt[1]/@group_key", standing=manifest_usage.HELD),
        ),
        "case-search/address-picker-on-a-search-screen": (
            refused("app", _app([_search_module(properties=[_prompt("place", appearance="address")])]),
                    "prompt-appearance:address", "/properties/0/appearance"),
            refused("app", _app([_search_module(properties=[_prompt("place", appearance="address", input_="address")])]),
                    "prompt-appearance:address", "/properties/0/appearance"),
            accepted("app", _app([_search_module(properties=[_prompt("place", appearance="address", input_="date")])]),
                     "prompt-appearance:address", "/properties/0/appearance", **outside),
            refused("suite", suite('<prompt key="address" input="address"/>'),
                    "prompt-input:address", "prompt[1]/@input"),
            accepted("suite", suite('<prompt key="address" input="address" receive="other"/>'),
                     "prompt-input:address", "prompt[1]/@input", **outside),
            refused("suite", suite('<prompt key="village" input="address" default="&apos;Old address&apos;"/>'),
                    "prompt-input:address", "prompt[1]/@input"),
            refused("suite", suite('<prompt key="village" input="address" default="&apos;Old address&apos;"/>'
                                    '<prompt key="where" receive="village-city"/>'),
                     "prompt-input:address", "prompt[1]/@input"),
        ),
        "case-search/case-search-endpoint-id": (
            refused("suite", suite('<data key="x_commcare_endpoint_id" ref="&apos;17&apos;"/>'),
                    "csql-key:x_commcare_endpoint_id", "data[1]/@key"),
            accepted("suite", suite('<data key="x_commcare_endpoint_id" ref="17"/>'),
                     "csql-key:x_commcare_endpoint_id", "data[1]/@key", **outside),
        ),
        "case-search/default-properties-entry-keyed-commcare-sort-x-commcare-custom": (
            refused("suite", suite('<data key="commcare_sort" ref="5"/>'),
                    "csql-key:commcare_sort", "data[1]/@key", standing=manifest_usage.HELD),
            refused("suite", suite(
                '<data key="commcare_sort" ref="&apos;+priority:unknown&apos;"/>'
                '<data key="commcare_sort" ref="concat(&apos;-&apos;, &apos;visit:&apos;)"/>'
            ), "csql-key:commcare_sort", "data[1]/@key", standing=manifest_usage.HELD),
            accepted("suite", suite('<data key="commcare_sort" ref="&apos;-visit:date&apos;"/>'),
                     "csql-key:commcare_sort", "data[1]/@key", standing=manifest_usage.HELD),
            accepted("suite", suite('<data key="commcare_sort" ref="concat(&apos;-&apos;, &apos;visit&apos;)"/>'),
                     "csql-key:commcare_sort", "data[1]/@key", standing=manifest_usage.HELD),
            accepted("suite", suite(
                '<data key="x_commcare_endpoint_id" ref="&apos;17&apos;"/>'
                '<data key="commcare_sort" ref="5"/>'
            ), "csql-key:commcare_sort", "data[2]/@key", standing=manifest_usage.HELD),
            refused("app", _app([_search_module(default_properties=[_default("commcare_sort", "5")])]),
                    "schema:CaseSearch.default_properties", "/search_config/default_properties", standing=manifest_usage.HELD),
            unsettled("app", _app([_search_module(default_properties=[
                _default("x_commcare_custom_related_case_property", "'name'"),
            ])]), "schema:CaseSearch.default_properties", "/search_config/default_properties", standing=manifest_usage.HELD),
        ),
        "case-search/default-filter-resets-order-with-index-fallback": (
            refused("suite", suite(
                '<data key="commcare_sort" ref="&apos;-visit:date&apos;"/>'
                '<data key="commcare_sort" ref="&apos;+priority::ignored&apos;"/>'
                '<data key="commcare_sort" ref="&apos;-visit:date&apos;"/>'
            ), "csql-key:commcare_sort", "data[2]/@key"),
            refused("suite", suite(
                '<data key="commcare_sort" ref="&apos;++priority:unknown&apos;"/>'
                '<data key="commcare_sort" ref="&apos;+priority::ignored&apos;"/>'
            ), "csql-key:commcare_sort", "data[1]/@key"),
            accepted("suite", suite(
                '<data key="commcare_sort" ref="&apos;+priority::ignored&apos;"/>'
                '<data key="commcare_sort" ref="&apos;++priority:unknown&apos;"/>'
            ), "csql-key:commcare_sort", "data[2]/@key", standing=manifest_usage.REFUSED),
            refused("suite", suite(
                '<data key="commcare_sort" ref="&apos;+priority::ignored&apos;"/>'
                '<data key="commcare_sort" ref="&apos;+priority::ignored&apos;"/>'
            ), "csql-key:commcare_sort", "data[1]/@key"),
            accepted("suite", suite(
                '<data key="x_commcare_endpoint_id" ref="&apos;17&apos;"/>'
                '<data key="commcare_sort" ref="&apos;+priority::ignored&apos;"/>'
            ), "csql-key:commcare_sort", "data[2]/@key", **outside),
        ),
        "case-search/default-filter-orders-the-records-the-search-sends": (
            refused("suite", suite('<data key="commcare_sort" ref="&apos;+-name:exact,-@owner_id:date&apos;"/>'),
                    "csql-key:commcare_sort", "data[1]/@key"),
            refused("suite", suite('<data key="commcare_sort" ref="&apos;+location_id:exact&apos;"/>'),
                    "csql-key:commcare_sort", "data[1]/@key"),
            accepted("suite", suite('<data key="commcare_sort" ref="&apos;+village:unknown&apos;"/>'),
                     "csql-key:commcare_sort", "data[1]/@key", standing=manifest_usage.REFUSED),
        ),
    }


@pytest.mark.parametrize(("config", "expected"), [
    ({}, True),
    ({"default_search": False}, True),
    ({"properties": [_prompt("priority")]}, True),
    ({"additional_case_types": ["other"]}, True),
    ({"custom_sort_properties": [{"property_name": "priority", "sort_type": "exact"}]}, True),
    ({"default_properties": [_default("commcare_sort", "'+priority:'")]}, True),
    ({"default_properties": [_default("commcare_sort", 8)]}, False),
    ({"default_properties": [_default("commcare_sort", "'-priority::ignored'")]}, True),
    ({"default_properties": [_default("commcare_sort", "'+name::ignored'")]}, True),
])
def test_case_search_index_fallback_has_an_exact_source_owner(manifest, config, expected):
    source = _app([_search_module(**({
        "auto_launch": True,
        "default_search": True,
        "default_properties": [_default("commcare_sort", "'+priority::ignored'")],
    } | config))])
    found = manifest_usage.Uses()
    manifest_usage.app_json_uses(source, manifest, "app.json", found)
    (use,) = [use for use in found.uses if use.key == "schema:DefaultCaseSearchProperty.property"]
    assert classes.default_filter_index_fallback(use, manifest) is expected


def _android_callout_shapes():
    owned = _android_callout_payload()
    orphan = _android_callout_payload("orphan")
    missing = _android_callout_payload("missing-destination")
    return {
        "questions/android-app-callout-input-appearance-intent-id-bind-type-intent": (
            refused("form", owned, "jr-type:intent", "bind[1]/@type"),
            accepted("form", orphan, "jr-type:intent", "bind[1]/@type", standing=manifest_usage.UNHELD),
            refused("form", owned, "xform:intent/response@ref", "response[1]/@ref"),
            accepted("form", missing, "xform:intent/response@ref", "response[1]/@ref", standing=manifest_usage.UNHELD),
        ),
    }



@pytest.mark.parametrize(("position", "inline", "own_id", "expected"), [
    ("short", True, True, True),
    ("short", False, True, False),
    ("long", True, True, False),
    ("short", True, False, False),
])
@pytest.mark.parametrize("sorted_column", [False, True])
@pytest.mark.parametrize("property_name", ["village", "dob"])
def test_inline_result_own_text_property_positive_classifier(
    manifest, position, inline, own_id, expected, sorted_column, property_name,
):
    identity = "current()/@case_id" if own_id else "@case_id"
    source = ("instance('results:inline')/results/case[not(commcare_is_related_case = true())]"
              f"[@case_id = {identity}]/{property_name}")
    menu = _search_module(auto_launch=True, inline_search=inline, properties=[_prompt("village")])
    menu["case_details"] = {
        "doc_type": "DetailPair",
        position: {"doc_type": "Detail", "columns": [_column(source, useXpathExpression=True)],
                   "sort_elements": [{"doc_type": "SortElement", "field": "_cc_calculated_0"}] if sorted_column else []},
    }
    field, = _app_uses(_app([menu]), manifest, "schema:DetailColumn.field")
    assert classes.inline_search_result_own_text_property(field, manifest) is expected
    if expected and sorted_column:
        menu["case_details"][position]["sort_elements"][0]["type"] = "distance"
        field, = _app_uses(_app([menu]), manifest, "schema:DetailColumn.field")
        assert classes.distance_without_coordinates(field, manifest) is None
        assert not classes.inline_search_result_own_text_property(field, manifest)


def _standalone_result_detail_app(prompt, guarded=True):
    path = f"instance('search-input:results')/input/field[@name = '{prompt}']"
    text = f"if(count({path}) > 0, string({path}), '')" if guarded else f"string({path})"
    expr = f"if(count(current()/../../results) > 0, concat('Entered [', {text}, ']'), 'Unsearched case')"
    module = _search_module(auto_launch=True, properties=[
        _prompt("village"), _prompt("district", input_="date"), _prompt("window", input_="daterange"),
        _prompt("checked", input_="checkbox"), _prompt("code", appearance="barcode_scan"),
        _prompt("region", input_="select1"), _prompt("places", input_="select"),
    ])
    module["case_details"] = {
        "doc_type": "DetailPair",
        "long": {"doc_type": "Detail", "columns": [_column(expr, useXpathExpression=True)]},
    }
    return {**_app([module]), "cloudcare_enabled": True}


@pytest.mark.parametrize(("expression", "expected"), [
    ("string({path})", True),
    ("concat('Answer: ', string({path}), ' END')", True),
    ('''concat('instance', "('hidden')", string({path}), ' END')''', True),
    ('''concat('instance', "('hidden') &", '', string({path}))''', True),
    ('''concat('instance', "('hidden') &", string({path}))''', False),
    ("concat('', string({path}))", False),
    ('''concat("instance('search-input:results')", string({spaced}))''', False),
    ('''concat("instance('search-input:results')", string({path}))''', False),
    ("concat('A', 'B', string({path}))", False),
])
def test_wrapped_search_result_list_has_the_actual_instance_and_canonical_affixes(manifest, expression, expected):
    path = "instance('search-input:results')/input/field[@name = 'village']"
    source = expression.format(path=path, spaced=path.replace("instance(", "instance ("))
    module = _search_module(auto_launch=True, properties=[_prompt("village")])
    module["case_details"] = {
        "doc_type": "DetailPair",
        "short": {"doc_type": "Detail", "columns": [_column(source, useXpathExpression=True)]},
    }
    field, = _app_uses(_app([module], cloudcare_enabled=True), manifest, "schema:DetailColumn.field")
    assert classes.standalone_result_list_text(field, manifest) is expected


@pytest.mark.parametrize(
    ("translation", "mapped", "form_source", "expected"),
    [
        (False, False, False, False),
        (False, True, False, False),
        (True, False, False, False),
        (True, True, False, None),
        (True, True, True, True),
    ],
)
def test_menu_audio_refusal_needs_a_mapped_override_before_inspecting_forms(
    manifest, translation, mapped, form_source, expected,
):
    path = "jr://file/commcare/audio/data/override.mp3"
    body = _app([
        _module([_form_json("none")], media_audio={"en": "jr://file/commcare/audio/data/default.mp3"}),
    ], langs=["en"], translations={"en": {"modules.m0.audio" if translation else "case_list.title": path}})
    if mapped:
        body["multimedia_map"] = {path: {"media_type": "CommCareAudio", "multimedia_id": "mapped-recording"}}
    if form_source:
        body = _with_forms(body, f=QUESTIONS)
    field, = _app_uses(body, manifest, "schema:Application.translations")
    assert classes.generated_menu_audio_only_in_media_map(field, manifest) is expected


def _standalone_detail_hiding_choice():
    app = _standalone_result_detail_app("region")
    field = next(field for field in app["modules"][0]["search_config"]["properties"] if field["name"] == "region")
    field["hidden"] = True
    return app


def _standalone_result_detail_shapes():
    key = "schema:DetailColumn.field"
    field = "/case_details/long/columns/0/field"
    short = "/case_details/short/columns/0/field"
    prompt = "instance('search-input:results')/input/field[@name = 'village']"

    def list_app(web_apps, expression):
        module = _search_module(auto_launch=True, properties=[_prompt("village")])
        module["case_details"] = {
            "doc_type": "DetailPair",
            "short": {"doc_type": "Detail", "columns": [_column(expression, useXpathExpression=True)]},
        }
        return {**_app([module]), "cloudcare_enabled": web_apps}

    def results(button):
        app = _standalone_result_detail_app("village")
        menu = app["modules"][0]
        menu["search_config"]["search_button_display_condition"] = button
        menu["case_details"]["long"]["columns"][0]["field"] = "count(instance('results')/results/case)"
        return app

    return {
        "menus-and-case-lists/search-calculation-without-query": (
            refused("app", results("1 = 0"), key, field),
            accepted("app", results("1 = 1"), key, field, standing=manifest_usage.HELD),
        ),
        "menus-and-case-lists/standalone-search-result-list-answer-without-web-apps": (
            refused("app", list_app(False, prompt), key, short),
            accepted("app", list_app(True, prompt), key, short),
            refused("app", list_app(False, f"string({prompt})"), key, short),
            accepted("app", list_app(False, "string(village)"), key, short),
        ),
        "menus-and-case-lists/standalone-search-result-detail-without-its-offered-prompt": (
            accepted("app", _standalone_result_detail_app("checked"), key, field, standing=manifest_usage.HELD),
            accepted("app", _standalone_result_detail_app("places"), key, field, standing=manifest_usage.HELD),
            accepted("app", _standalone_detail_hiding_choice(), key, field, standing=manifest_usage.HELD),
            refused("app", _standalone_result_detail_app("not_offered"), key, field),
            accepted("app", _standalone_result_detail_app("village"), key, field, standing=manifest_usage.HELD),
            accepted("app", _standalone_result_detail_app("village", guarded=False), key, field,
                     standing=manifest_usage.HELD),
        ),
    }


@pytest.mark.parametrize(("prompt", "guarded", "settings", "expected"), [
    ("village", True, {}, True),
    ("village", True, {"appearance": "address", "default_value": "'Seeded on entry'"}, True),
    ("village", True, {"hidden": True}, True),
    ("village", True, {"hidden": True, "exclude": True}, False),
    ("village", True, {"hidden": True, "input_": "text"}, True),
    ("district", True, {"hidden": True}, True),
    ("district", True, {}, True),
    ("window", True, {}, True),
    ("checked", True, {}, True),
    ("places", True, {}, True),
    ("places", True, {"hidden": True}, True),
    ("code", True, {}, True),
    ("region", True, {}, True),
    ("not_offered", True, {}, False),
    ("village", False, {}, False),
])
def test_standalone_result_detail_positive_classifier(manifest, prompt, guarded, settings, expected):
    body = _standalone_result_detail_app(prompt, guarded)
    for field in body["modules"][0]["search_config"]["properties"]:
        if field["name"] == prompt:
            field.update(settings)
    found = manifest_usage.Uses()
    manifest_usage.app_json_uses(body, manifest, "app.json", found)
    (field,) = [use for use in found.uses if use.key == "schema:DetailColumn.field"]
    assert classes.standalone_result_detail_text(field, manifest) is expected


@pytest.mark.parametrize(("route", "second", "guarded", "expected"), [
    ("results", "district", False, True),
    ("details", "district", True, True),
    ("details", "district", False, True),
    ("browse-item", "district", False, False),
    ("results", "not_offered", False, False),
    ("details", "not_offered", True, False),
    ("default_search", "district", False, True),
    ("inline", "district", True, False),
    ("android", "district", True, False),
])
def test_compound_search_calculation_requires_the_route_and_all_answer_nodes(
    manifest, route, second, guarded, expected,
):
    body = _standalone_result_detail_app("village")
    (module,) = body["modules"]
    day = f"instance('search-input:results')/input/field[@name = '{second}']"
    village = "instance('search-input:results')/input/field[@name = 'village']"
    expression = f"concat(./case_name, ': ', string({village}), if(count({day}) > 0, string({day}), 'any district'))"
    if guarded:
        expression = f"if(count(current()/../../results) > 0, {expression}, ./case_name)"
    detail = module["case_details"].pop("long")
    module["case_details"]["short" if route in {"results", "default_search"} else "long"] = detail
    detail["columns"][0]["field"] = expression
    if route == "default_search":
        module["search_config"]["default_search"] = True
    elif route == "browse-item":
        module["case_list"] = {"doc_type": "CaseList", "show": True}
    elif route == "inline":
        module["search_config"]["inline_search"] = True
    elif route == "android":
        body["cloudcare_enabled"] = False
    field, = _app_uses(body, manifest, "schema:DetailColumn.field")
    assert classes.search_result_calculation(field, manifest) is expected


def test_distance_sort_needs_more_than_a_displayable_calculation(manifest):
    def decisions(formula, *, search, sort):
        order = {"doc_type": "SortElement", "field": "_cc_calculated_0", "type": sort}
        menu = _detail_module(
            columns=[_column(formula, useXpathExpression=True)],
            short={"doc_type": "Detail", "sort_elements": [order]},
        )
        if search:
            menu["search_config"] = _search_module(auto_launch=True, properties=[_prompt("village")])["search_config"]
        source = {**_app([menu]), "cloudcare_enabled": True}
        field, = _app_uses(source, manifest, "schema:DetailColumn.field")
        if sort == "distance":
            assert not classes.standalone_result_list_text(field, manifest)
        return (classes.distance_without_coordinates(field, manifest),
                classes.case_row_alternatives(field), classes.search_result_calculation(field, manifest))

    answer = "instance('search-input:results')/input/field[@name = 'village']"
    count = "count(instance('results')/results/case)"
    assert decisions(answer, search=True, sort="distance") == (None, None, False)
    for search, expressions in (
        (False, ("count(*)", "if(case_name = 'Ada', 2, 'pending') + 1")),
        (True, (count, f"if(case_name = 'Ada', string({answer}), 2) + 1",
                f"if(count(current()/../../results) > 0, {count}, case_name)")),
    ):
        held = (False, None if search else "calculated-lifting-into-value-expression", search)
        for formula in expressions:
            assert decisions(formula, search=search, sort="plain") == held, formula
            assert decisions(formula, search=search, sort="distance") == (True, None, False), formula
        # The sort sees the converted string. Knowing the nested operand's
        # type alone cannot establish whether that string gives coordinates.
        label = (f"string(if(case_name = 'Ada', {answer}, case_name))" if search
                 else "string(if(case_name = 'Ada', 2, 'pending'))")
        assert decisions(label, search=search, sort="plain") == held
        assert decisions(label, search=search, sort="distance") == (None, None, False)


def test_standalone_returned_case_calculation():
    """A label on the ordinary list and a label using returned cases have different field claims."""
    from proof.checks import parity

    ordinary = "menus-and-case-lists/usexpathexpression-field-xpath-lifting-into-valueexpression"
    refused = "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression"
    search = parity.SEARCH_RESULT_CALCULATION
    base = _standalone_result_detail_app("village")
    pair = base["modules"][0]["case_details"]
    pair["long"]["columns"][0]["field"] = "case_name"
    pair["short"] = deepcopy(pair["long"])
    short = "/modules/0/case_details/short/columns/0/field"
    long = "/modules/0/case_details/long/columns/0/field"

    def decisions(label, result):
        source = deepcopy(base)
        pair = source["modules"][0]["case_details"]
        pair["short"]["columns"][0]["field"] = label
        pair["long"]["columns"][0]["field"] = (
            f"if(count(current()/../../results) > 0, {result}, concat('Local: ', ./case_name))"
        )
        entries = (ordinary, refused, search)
        return sorted(
            (one.use.where, entry.id, one.standing)
            for one in parity.added_uses(base, source, entries=entries)
            for entry in one.entries if entry.id in entries
        )

    choice = "if(count(instance('results')/results/case[@case_id != @case_id]) = 1, 'one other', 0)"
    label = "concat('Status: ', string(if(case_name = 'Ada', outcome_note, 7)))"
    expected = [(long, search, manifest_usage.HELD), (short, ordinary, manifest_usage.HELD)]
    assert decisions(label, f"concat('Found: ', {choice})") == expected
    assert decisions("concat('V', string(if(case_name = 'Bea', '02', 2)))", f"string({choice})") == expected
    inferred = "concat('Total: ', if(case_name = 'Ada', previous_count, 7) + 1)"
    assert decisions(inferred, f"string({choice})") == expected
    operand = "if(case_name = 'Ada', 2, 'pending')"
    for formula in ("concat('Total: ', {} + 1)", "if(string({}) = '2', 'yes', 'no')"):
        assert decisions(formula.format(operand), formula.format(choice)) == expected


def test_returned_case_calculation_requires_available_results(manifest):
    app = _standalone_result_detail_app("village")
    menu = app["modules"][0]
    column = menu["case_details"]["long"]["columns"][0]
    rows = "instance('results')/results/case"

    def decision(result, *, local="case_name", guarded=True):
        column["field"] = f"if(count(current()/../../results) > 0, {result}, {local})" if guarded else result
        field, = _app_uses(app, manifest, "schema:DetailColumn.field")
        return classes.search_result_calculation(field, manifest), classes.case_row_alternatives(field)

    for expression in (
        f"count({rows})", f"count({rows}[@case_id != @case_id])",
        f"count({rows}[2147483647])", f"{rows}[@case_id = 'known-id']/case_name",
        f"{rows}[@case_id = current()/@case_id]/case_name", f"{rows}[1]/case_name",
        f"{rows}[@status = 'open'][2]/case_name", f"join(' / ', {rows}[true()]/case_name)",
    ):
        assert decision(expression) == (True, None), expression
        assert decision(expression, guarded=False) == (True, None), expression
    count = f"count({rows})"
    for invalid in (
        count.replace("'results'", "'results:inline'"), count.replace("/results/", "/other/"),
        f"count({rows}[missing()])", f"count({rows}/case_name[1])", f"count({rows}[@bad = 'x'])",
        f"count({rows}[@status = 'invalid'])", f"count({rows}[1][@status = 'open'])",
        f"count({rows}[0])", f"count({rows}[2147483648])", f"count({rows}[1.5])",
        f"count(string({rows}/case_name))", f"sum({rows})", f"join(' / ', {rows})",
        f"{rows}[true()]/case_name", f"concat('Cases: ', {rows})",
        f"if({count} > 1, {count}, instance('unknown')/value)",
    ):
        assert decision(invalid) == (False, None), invalid
    assert decision("case_name", local=count) == (False, None)
    menu["search_config"]["search_button_display_condition"] = "1 = 0"
    assert decision(count) == (False, "search-calculation-without-query")
    assert decision(f"if(false(), {count}, case_name)") == (True, None)
    assert decision(f"if(false(), {count}, case_name)", guarded=False) == (True, None)
    menu["search_config"]["inline_search"] = True
    assert decision(count) == (False, None)
    menu["search_config"] = {"doc_type": "CaseSearch", "auto_launch": True}
    assert decision(count) == (False, None)


def test_returned_case_property_requires_one_available_declaration(manifest):
    from proof.checks import parity

    app = _standalone_result_detail_app("village")
    column = app["modules"][0]["case_details"]["long"]["columns"][0]
    rows = "instance('results')/results/case"

    def held(expression, catalog):
        column["field"] = expression
        uses = parity.source_uses(app, manifest, case_types=catalog)
        field, = [use for use in uses.uses if use.key == "schema:DetailColumn.field"]
        return classes.search_result_calculation(field, manifest)

    assert held(f"{rows}[1]/case_name", None)
    for excluded in ("location_id", "closed_on"):
        assert not held(f"{rows}[1]/{excluded}", {"patient": {excluded: "text"}})
    for expression in (
        f"{rows}[1]/village", f"count({rows}/village)", f"sum({rows}/village)",
        f"min({rows}[true()]/village)", f"max({rows}[true()]/village)", f"join(' / ', {rows}/village)",
    ):
        for formula in (expression, f"if(count(current()/../../results) > 0, {expression}, case_name)"):
            assert held(formula, {"patient": {"village": "text"}}), formula
            assert not held(formula, None), formula
            assert not held(formula, {"patient": {"unrelated": "text"}}), formula
            assert not held(formula, {"patient": {"village": "text"}, "visit": {"village": "text"}}), formula


def test_returned_case_property_keeps_its_type_in_an_operand(manifest):
    from proof.checks import parity

    app = _standalone_result_detail_app("village")
    pair = app["modules"][0]["case_details"]
    pair["short"] = pair.pop("long")

    def decisions(name, declared, fallback, use, *, reverse=False):
        returned = f"instance('results')/results/case[1]/{name}"
        columns = []
        for prop in (name, returned):
            left, right = (fallback, prop) if reverse else (prop, fallback)
            expression = use.format(f"if(case_name = 'Ada', {left}, {right})")
            columns.append(_column(expression, useXpathExpression=True))
        pair["short"]["columns"] = columns
        properties = {name: declared, "quantity": "int", "code": "single_select"}
        uses = parity.source_uses(app, manifest, case_types={"patient": properties})
        ordinary, result = [one for one in uses.uses if one.key == "schema:DetailColumn.field"]
        return classes.case_row_alternatives(ordinary), classes.search_result_calculation(result, manifest)

    displayed = ("calculated-lifting-into-value-expression", True)
    for conversion, pending in (("string({})", "pending"), ("concat('Status: ', {})", "Status: pending")):
        guard = f"if({conversion} = '{pending}', 'yes', 'no')"
        for declared in ("int", "decimal"):
            assert decisions("total", declared, "'pending'", guard) == displayed
            assert decisions("total", declared, "'pending'", conversion) == displayed
            assert decisions("total", declared, "2", guard) == (None, True)
            assert decisions("total", declared, "./quantity", guard) == (None, True)
        for declared in ("text", "single_select", "multi_select"):
            assert decisions("tags", declared, "'pending'", guard) == (None, True)
            assert decisions("tags", declared, "2", guard) == displayed
        assert decisions("tags", "multi_select", "code", guard) == displayed

    guard = "if(string({}) = 'pending', 'yes', 'no')"
    for reverse in (False, True):
        assert decisions("total", "int", "''", guard, reverse=reverse) == (None, True)
        assert decisions("total", "int", "''", "{} + 1", reverse=reverse) == (None, True)
        assert decisions("total", "int", "' '", guard, reverse=reverse) == displayed
        for formula in ("{} + 1", "1 - {}", "{} * 2", "{} div 2", "{} mod 2", "-({})",
                        "string-length({})", "double({})", "abs({})", "pow({}, 2)", "max(2, {})"):
            assert decisions("total", "int", "'pending'", formula, reverse=reverse) == displayed
        for name, declared, literal in (
            ("seen", "date", "'2024-02-29'"),
            ("seen", "datetime", "'2024-02-29T09:30:00.123Z'"),
            ("visit_time", "time", "'10:30'"),
        ):
            for formula in (guard, "string({})", "{}"):
                assert decisions(name, declared, literal, formula, reverse=reverse) == (None, True)
            assert decisions(name, declared, "'pending'", guard, reverse=reverse) == displayed
    for clock in ("'9:15'", "'09:15:00'", "'9:15:00.1234'"):
        assert decisions("visit_time", "time", clock, guard) == (None, True)
    for label in ("'10:3'", "'10:30Z'", "string('10:30')"):
        assert decisions("visit_time", "time", label, guard) == displayed
        assert decisions("visit_time", "time", label, "string({})") == displayed
    assert decisions("visit_time", "time", "'10:30'", "{} = '09:00'") == (None, True)
    assert decisions("visit_time", "time", "'10:30'", "{} < '09:00'") == (None, False)
    assert decisions("visit_time", "time", "'10:30'", "'pending' = {}") == (None, False)
    assert decisions("visit_time", "time", "'10:30'", "{} = ''") == (None, False)
    assert decisions("visit_time", "time", "'10:30'", "'' != {}") == (None, False)
    for condition in ("if({}, 'yes', 'no')", "not({})", "{} and true()", "false() or {}"):
        assert decisions("visit_time", "time", "'10:30'", condition) == (None, False)
        assert decisions("visit_time", "time", "'10:30'", condition.replace("{}", "({} = '09:00')")) == (None, True)
    assert decisions("seen", "datetime", "'2024-02-29T09:30:00.1234Z'", guard) == (None, False)
    assert decisions("seen", "date", "'2024-02-29T09:30:00Z'", guard) == displayed
    nested = "if(case_name = 'Ben', '2024-02-29', '2025-01-02')"
    assert decisions("seen", "date", nested, guard) == (None, False)
    nested = "if(case_name = 'Ben', '09:00', '10:00')"
    assert decisions("visit_time", "time", nested, guard) == (None, False)


@pytest.mark.parametrize("guarded", [False, True])
def test_returned_case_calculation_layout(manifest, guarded):
    app = _standalone_result_detail_app("village")
    pair = app["modules"][0]["case_details"]
    count = "count(instance('results')/results/case)"
    formula = f"if(count(current()/../../results) > 0, {count}, case_name)" if guarded else count
    field = _column(formula, useXpathExpression=True)
    pair["long"]["columns"] = [field, deepcopy(field)]
    pair["short"] = {"doc_type": "Detail", "columns": [deepcopy(field)]}

    def held():
        return {use.where for use in _app_uses(app, manifest, "schema:DetailColumn.field")
                if classes.search_result_calculation(use, manifest)}

    short = "/modules/0/case_details/short/columns/0/field"
    first, second = (f"/modules/0/case_details/long/columns/{i}/field" for i in range(2))
    assert held() == {short, first, second}
    pair["long"]["tabs"] = [
        {"doc_type": "DetailTab", "starting_index": 0},
        {"doc_type": "DetailTab", "starting_index": 1, "has_nodeset": True, "nodeset_case_type": "visit"},
    ]
    assert held() == {short, first}
    pair["short"]["case_tile_template"] = "icon_text_grid"
    assert held() == {first}
    pair["long"].pop("tabs")
    pair["long"]["case_tile_template"] = "custom"
    assert held() == set()
    assert all(classes.case_row_alternatives(use) is None
               for use in _app_uses(app, manifest, "schema:DetailColumn.field"))


@pytest.mark.parametrize("source", ["instance('results')/results/case",
                                    "instance('search-input:results')/input/field[@name = 'village']"])
def test_sorting_a_standalone_search_calculation(manifest, source):
    app = _standalone_result_detail_app("village")
    pair = app["modules"][0]["case_details"]
    count = _column(f"count({source})", useXpathExpression=True, header={"en": "Count"})
    pair["short"] = {"doc_type": "Detail", "columns": [_column("name"), count]}
    pair["long"]["columns"] = [_column("name"), deepcopy(count)]
    long = pair["long"]["columns"][1]

    def placements():
        return {use.where.split("/")[-4]: (classes.search_result_calculation(use, manifest),
                                           classes.case_row_alternatives(use))
                for use in _app_uses(app, manifest, "schema:DetailColumn.field") if use.where.endswith("/1/field")}

    held = (True, None)
    refused = (False, "search-calculation-without-query")
    assert placements() == {"short": held, "long": held}
    pair["short"]["sort_elements"] = [
        {"doc_type": "SortElement", "field": "_cc_calculated_1", "type": "plain", "direction": "descending"},
    ]
    assert placements() == {"short": held, "long": held}
    long["field"] = f"count( {source} )"
    assert placements() == {"short": held, "long": held}
    long["field"] = f"if(count(current()/../../results) > 0, count({source}), case_name)"
    assert placements() == {"short": held, "long": held}
    long.update(field=count["field"], header={"en": "Another count"})
    assert placements() == {"short": held, "long": held}
    app["modules"][0]["search_config"]["search_button_display_condition"] = "false()"
    assert placements() == {"short": refused, "long": refused}


@pytest.mark.parametrize("kind", ["short", "long"])
def test_search_calculation_checks_the_operands_of_arithmetic(manifest, kind):
    body = _standalone_result_detail_app("village")
    pair = body["modules"][0]["case_details"]
    detail = pair.pop("long")
    pair[kind] = detail
    answer = "instance('search-input:results')/input/field[@name = 'village']"
    def recognized(formula):
        detail["columns"][0]["field"] = formula
        field, = _app_uses(body, manifest, "schema:DetailColumn.field")
        return classes.search_result_calculation(field, manifest)

    for function in ("string", "count"):
        choice = f"if(case_name = 'Ada', {function}({answer}), 2)"
        for formula in (choice, f"{choice} + 1", f"1 - {choice}", f"-({choice})",
                        f"concat('Total ', ({choice} * 2) div 3 mod 4)", f"if({choice} + 1 = 2, 'one', 'other')"):
            assert recognized(formula), formula
        assert not recognized(f"{choice} + undeclared")
        assert not recognized(f"{choice} div unknown()")
        assert not recognized(f"1 - {choice.replace('village', 'unoffered')}")


def test_hidden_search_action_decides_the_live_field_and_preserves_the_dead_answer():
    from proof.checks import parity

    held = parity.SEARCH_RESULT_CALCULATION
    unavailable = "menus-and-case-lists/search-calculation-without-query"
    field = "/modules/0/case_details/short/columns/0/field"
    answer = "instance('search-input:results')/input/field[@name = 'village']"
    base = _standalone_result_detail_app("village")
    pair = base["modules"][0]["case_details"]
    pair["short"] = pair.pop("long")
    pair["short"]["columns"][0]["field"] = "case_name"

    def decisions(button, expression):
        source = deepcopy(base)
        module = source["modules"][0]
        module["search_config"]["search_button_display_condition"] = button
        module["case_details"]["short"]["columns"][0]["field"] = (
            f"if(count(current()/../../results) > 0, {expression}, case_name)"
        )
        return [
            (one.use.where, entry.id, one.standing)
            for one in parity.added_uses(base, source, entries=(held, unavailable))
            for entry in one.entries if entry.id in (held, unavailable)
        ]

    mixed = f"if(case_name = 'Ada', string({answer}), 2)"
    assert decisions("1 = 1", mixed) == [(field, held, manifest_usage.HELD)]
    assert decisions("1 = 0", mixed) == [(field, unavailable, manifest_usage.REFUSED)]
    for test in ("abs(2) = 2", "starts-with('Ada', 'Ad')", "contains('Ada', 'd')", "ends-with('Ada', 'a')",
                 "contains(case_name, '')", "ends-with(case_name, '')", "contains(case_name, case_name)",
                 "starts-with(case_name, concat('', ''))", "case_name = case_name", "@case_id = @case_id"):
        assert decisions("1 = 0", f"if({test}, string({answer}), 2)") == [(field, unavailable, manifest_usage.REFUSED)]
        assert decisions("1 = 0", f"if({test}, 2, string({answer}))") == [(field, held, manifest_usage.HELD)]
    for test in ("1 = 0", "2 = 0", "not(1 = 1)"):
        assert decisions("1 = 0", f"if({test}, string({answer}), case_name)") == [(field, held, manifest_usage.HELD)]
    assert decisions("1 = 0", f"if(2 + 1 = 0, string({answer}), case_name)") == []
    assert decisions("1 = 0", f"if(optional = optional, string({answer}), 2)") == []
    assert decisions("1 = 0", "case_name") == [(field, held, manifest_usage.HELD)]
    # A dead arm is still parsed and bound. Its unknown prompt proves neither supported content nor placement.
    assert decisions("1 = 0", f"if(false(), string({answer.replace('village', 'unknown')}), 2)") == []


@pytest.mark.parametrize(("above", "prompt"), [(False, "village"), (True, "village"), (True, "missing")])
def test_hidden_search_refuses_prompt_text_but_keeps_fixed_detail_text(manifest, above, prompt):
    app = _standalone_result_detail_app(prompt)
    menu = app["modules"][0]
    if above:
        menu["put_in_root"] = True
    else:
        menu["search_config"]["search_button_display_condition"] = "1 = 0"
    pair = menu["case_details"]
    pair["short"] = deepcopy(pair["long"])
    answer = "instance('search-input:results')/input/field[@name = 'village']"
    pair["short"]["columns"][0]["field"] = f"string({answer})" if above else answer
    fields = _app_uses(app, manifest, "schema:DetailColumn.field")
    assert len(fields) == 2
    for field in fields:
        assert not classes.standalone_result_list_text(field, manifest)
        assert not classes.standalone_result_detail_text(field, manifest)
        assert not classes.standalone_result_detail_without_prompt(field, manifest)
        assert not classes.search_result_calculation(field, manifest)
        assert classes.case_row_alternatives(field) == "search-calculation-without-query"
    menu["search_config"]["auto_launch"] = False
    for field in _app_uses(app, manifest, "schema:DetailColumn.field"):
        assert classes.case_row_alternatives(field) is None
    menu["search_config"]["auto_launch"] = True
    del pair["short"]
    pair["long"]["columns"][0]["field"] = "if(count(current()/../../results) > 0, 'Found', 'Local')"
    field, = _app_uses(app, manifest, "schema:DetailColumn.field")
    assert classes.standalone_result_detail_fixed_text(field, manifest)
    assert classes.case_row_alternatives(field) is None


@pytest.mark.parametrize(("layout", "inline", "available"), [
    ("own", False, False), ("own", True, True),
    ("borrowed", False, False), ("borrowed", True, False),
    ("fallback", False, False), ("fallback", True, True),
    ("collapsed", False, True),
])
def test_expanded_details_require_the_owners_query(manifest, layout, inline, available):
    app = _standalone_result_detail_app("village")
    menu = app["modules"][0]
    menu["search_config"]["inline_search"] = inline
    if layout == "borrowed" and inline:
        menu["case_list"] = {"doc_type": "CaseList", "show": True}
    pair = menu["case_details"]
    pair["short"] = {
        "doc_type": "Detail", "case_tile_template": "custom", "columns": [_column("case_name")],
        "persist_tile_on_forms": True, "pull_down_tile": layout in {"own", "fallback"},
    }
    if layout in {"borrowed", "fallback"}:
        other = deepcopy(menu)
        other["unique_id"] = "another"
        other["case_details"]["long"]["columns"] = []
        app["modules"].append(other)
        chooser, source = (other, menu) if layout == "borrowed" else (menu, other)
        chooser["case_details"]["short"].update(
            persistent_case_tile_from_module=source["unique_id"], pull_down_tile=True,
        )

    def detail_field():
        return next(use for use in _app_uses(app, manifest, "schema:DetailColumn.field") if "/long/" in use.where)

    column = pair["long"]["columns"][0]
    refusal = None if available else "search-calculation-without-query"
    if not inline:
        for name, predicate in [("village", classes.standalone_result_detail_text),
                                ("missing", classes.standalone_result_detail_without_prompt)]:
            column["field"] = column["field"].replace("village", name)
            field = detail_field()
            assert predicate(field, manifest) is available
            assert classes.case_row_alternatives(field) == refusal
        column["field"] = "if(count(current()/../../results) > 0, 'Found', 'Local')"
        assert classes.standalone_result_detail_fixed_text(detail_field(), manifest)

    suffix = ":inline" if inline else ""
    answer = f"string(instance('search-input:results{suffix}')/input/field[@name = 'village'])"
    column["field"] = answer
    field = detail_field()
    assert classes.search_result_calculation(field, manifest) is available
    assert classes.case_row_alternatives(field) == refusal
    column["field"] = f"if(count(current()/../../results) > 0, if(false(), {answer}, case_name), 'Local')"
    assert classes.search_result_calculation(detail_field(), manifest)
    if inline:
        column["field"] = f"if(false(), {answer}, case_name)"
        assert classes.search_result_calculation(detail_field(), manifest)
        rows = "instance('search-input:results:inline')/input/field"
        saved = f"if(count({rows}) > 0, {rows}[@name = 'village'], '')"
        column["field"] = f"if(count(current()/../../results) > 0, case_name, {saved})"
        assert classes.search_result_calculation(detail_field(), manifest)
        assert classes.case_row_alternatives(detail_field()) is None
        column["field"] = column["field"].replace("'village'", "'missing'")
        assert not classes.search_result_calculation(detail_field(), manifest)


@pytest.mark.parametrize("borrowed", [False, True])
def test_named_tile_search_answer_only_runs_in_a_slot_or_sort(manifest, borrowed):
    menu = _search_module(auto_launch=True, inline_search=True, properties=[_prompt("village")])
    menu["unique_id"] = "directory"
    path = "instance('search-input:results:inline')/input/field"
    answer = _column(f"if(count({path}) > 0, {path}[@name = 'village'], '')", useXpathExpression=True)
    slots = [_column(slot, case_tile_field=slot) for slot in sorted(classes.NAMED_TILE_FIELDS)]
    short = {"doc_type": "Detail", "columns": [answer, *slots], "case_tile_template": "icon_text_grid"}
    menu["case_details"] = {"doc_type": "DetailPair", "short": short}

    def decision(index=0):
        if borrowed:
            chooser = _module(case_details={
                "doc_type": "DetailPair",
                "short": {"doc_type": "Detail", "persistent_case_tile_from_module": "directory"},
            })
            app = _app([menu, chooser])
        else:
            app = _advanced_app([_load("chosen", details_module="directory")], modules_before=(menu,))
        app["cloudcare_enabled"] = True
        field = next(use for use in _app_uses(app, manifest, "schema:DetailColumn.field")
                     if use.where.endswith(f"/columns/{index}/field"))
        return classes.case_row_alternatives(field), classes.search_result_calculation(field, manifest)

    refusal = ("search-calculation-without-query", False)
    held = (None, True)
    assert decision() == refusal
    short["sort_elements"] = [{"doc_type": "SortElement", "field": slots[0]["field"]}]
    assert decision() == held
    short["sort_elements"][0]["field"] = "_cc_calculated_0"
    assert decision() == refusal
    short["columns"].insert(1, {**answer, "header": {"en": "Village again"}})
    short["sort_elements"][0]["field"] = "_cc_calculated_1"
    assert decision() == refusal
    assert decision(1) == held
    short["columns"].pop(1)
    short["sort_elements"][0]["field"] = slots[0]["field"]
    answer["case_tile_field"] = slots[1].pop("case_tile_field")
    assert decision() == refusal


def test_advanced_manual_choice_uses_the_list_and_only_the_confirmation_it_opens(manifest):
    menu = _search_module(
        auto_launch=True, inline_search=True, properties=[_prompt("village")],
        search_button_display_condition="1 = 0",
    )
    menu["unique_id"] = "directory"
    answer = "instance('search-input:results:inline')/input/field[@name = 'village']"
    formula = f"if(case_name = 'Ada', string({answer}), 2)"
    menu["case_details"] = {
        "doc_type": "DetailPair",
        **{kind: {"doc_type": "Detail", "columns": [_column(formula, useXpathExpression=True)]}
           for kind in ("short", "long")},
    }

    def recognized(loads, opens=()):
        app = _advanced_app(loads, opens, modules_before=(menu,))
        app["cloudcare_enabled"] = True
        fields = _app_uses(app, manifest, "schema:DetailColumn.field")
        assert len(fields) == 2
        return {field.where.split("/")[-4] for field in fields if classes.search_result_calculation(field, manifest)}

    # An inline query runs independently of the Search action's visibility.
    assert recognized([_load("other")]) == {"short", "long"}
    chosen = _load("chosen", details_module="directory")
    assert recognized([chosen]) == set()
    narrowed = [chosen, _load("next", case_index=_index("chosen"))]
    assert recognized(narrowed) == {"long"}
    assert recognized(narrowed, [_open("child", case_indices=[_index("chosen")])]) == set()

    menu["case_details"]["short"]["columns"][0]["field"] = (
        "instance('results:inline')/results/case[not(commcare_is_related_case = true())]"
        "[@case_id = current()/@case_id]/village"
    )
    for loads, missing in (([_load("other")], False), (narrowed, True)):
        app = _advanced_app(loads, modules_before=(menu,))
        app["cloudcare_enabled"] = True
        [use] = [field for field in _app_uses(app, manifest, "schema:DetailColumn.field")
                 if "/short/" in field.where]
        assert classes.inline_search_result_own_text_property(use, manifest) is not missing
        assert classes.search_calculation_without_query(use, manifest) is missing


@pytest.mark.parametrize(("result", "expected"), [
    ("./case_name", True),
    ("count(instance('casedb')/casedb/case[@case_type = 'client'])", True),
    ("instance('missing')/x", False),
    ("unverified-function(./case_name)", False),
    ("count(instance('casedb')/casedb/case[unverified-function(./case_name)])", False),
])
def test_guarded_search_result_does_not_classify_an_unrecognized_branch(manifest, result, expected):
    body = _standalone_result_detail_app("village")
    body["modules"][0]["case_details"]["long"]["columns"][0]["field"] = (
        f"cond(count(current()/../../results) > 0, {result}, ./case_name)"
    )
    field, = _app_uses(body, manifest, "schema:DetailColumn.field")
    assert classes.search_result_calculation(field, manifest) is expected


def _scalar_answer_counts(answer, guard):
    return (
        f"count({guard})",
        f"count(string({guard}))",
        f"count(concat('Entered: ', {guard}))",
        f"count(count({answer}))",
        f"not(count({answer} = ''))",
    )


def test_standalone_search_answer_guard_requires_the_submitted_branch_and_the_named_answer(manifest):
    rows = "instance('search-input:results')/input/field"
    village = f"{rows}[@name = 'village']"
    guard = f"if(count({rows}) > 0, {village}, '')"
    app = _standalone_result_detail_app("village")
    pair = app["modules"][0]["case_details"]
    pair["short"] = deepcopy(pair["long"])

    def held(value, local="./case_name"):
        formula = f"if(count(current()/../../results) > 0, concat(./case_name, ' / ', {value}), {local})"
        for screen in ("short", "long"):
            pair[screen]["columns"][0]["field"] = formula
        fields = _app_uses(app, manifest, "schema:DetailColumn.field")
        return [classes.search_result_calculation(field, manifest) for field in fields]

    for value in (village, guard, f"string({guard})", f"count({village})"):
        assert held(value) == [True, True]
        assert held(guard, local=value) == [False, False]
    assert held(guard, local="count(./case_name)") == [True, True]
    assert held(guard, local="count(string(./case_name))") == [False, False]
    for value in (
        guard.replace("results", "results:inline", 1),
        guard.replace("'village'", "'missing'"),
        guard.replace("> 0", "> 1"),
        guard.replace(", '')", ", 'unknown')"),
        *_scalar_answer_counts(village, guard),
    ):
        assert held(value) == [False, False], value
    app["modules"][0]["search_config"]["auto_launch"] = False
    for value in (village, guard):
        assert held(value) == [False, False], value


@pytest.mark.parametrize("copy", [
    "exact", "same syntax", "self", "guard", "different header", "different literal",
    "nonzero", "zero", "negated", "repeated calculation", "if to cond", "cond to if", "same cond",
    "cond with self", "cond spacing",
])
def test_sorting_an_inline_search_calculation_cannot_discard_its_saved_alternative(manifest, copy):
    rows = "instance('search-input:results:inline')/input/field"
    answer = f"if(count({rows}) > 0, {rows}[@name = 'village'], '')"
    saved = f"if(count(current()/../../results) > 0, case_name, {answer})"
    if copy == "guard":
        saved = f"if(count(current()/../../results) > 0, concat(case_name, {answer}), 'local')"
    elif copy == "repeated calculation":
        saved = f"if(count(current()/../../results) > 0, concat(case_name, {answer}), case_name)"
    elif copy in ("if to cond", "cond to if", "same cond", "cond with self", "cond spacing"):
        choose = "if" if copy == "if to cond" else "cond"
        saved = saved.replace(", case_name,", f", {choose}(case_name = 'Ada', 'A', 'B'),")
    app = _standalone_result_detail_app("village")
    menu = app["modules"][0]
    menu["search_config"]["inline_search"] = True
    columns = [_column("case_name"), _column(answer, useXpathExpression=True),
               _column(saved, useXpathExpression=True)]
    pair = menu["case_details"]
    pair["short"] = {"doc_type": "Detail", "columns": columns}
    pair["long"]["columns"] = deepcopy(columns)
    other = pair["long"]["columns"][2]
    if copy == "same syntax":
        other["field"] = saved.replace(", case_name", ",  case_name")
        other["header"]["fr"] = ""
    elif copy == "self":
        other["field"] = saved.replace(", case_name", ", ./case_name")
    elif copy == "guard":
        other["field"] = saved.replace(answer, f"{rows}[@name = 'village']")
    elif copy == "different header":
        other["header"]["en"] = "Another column"
    elif copy == "different literal":
        other["field"] = saved.replace(", case_name,", ", 'case_name',")
    elif copy == "nonzero":
        columns[2]["field"] = saved.replace(" > 0", " != 0", 1)
    elif copy == "zero":
        columns[2]["field"] = f"if(count(current()/../../results) = 0, {answer}, case_name)"
    elif copy == "negated":
        columns[2]["field"] = f"if(not(1 <= count(current()/../../results)), {answer}, case_name)"
    elif copy == "if to cond":
        other["field"] = saved.replace(", if(case_name", ", cond(case_name")
    elif copy == "cond to if":
        other["field"] = saved.replace(", cond(case_name", ", if(case_name")
    elif copy == "cond with self":
        other["field"] = saved.replace("cond(case_name", "cond(./case_name")
    elif copy == "cond spacing":
        other["field"] = saved.replace("cond(", "cond( ")
    for index in (None, 1, 2):
        pair["short"]["sort_elements"] = [] if index is None else [
            {"doc_type": "SortElement", "field": f"_cc_calculated_{index}",
             "type": "plain", "direction": "descending"}]
        if index == 2 and copy == "repeated calculation":
            pair["short"]["sort_elements"][0]["sort_calculation"] = "case_name"
        uses = _app_uses(app, manifest, "schema:DetailColumn.field")
        decisions = {use.where: (classes.search_result_calculation(use, manifest),
                                classes.case_row_alternatives(use))
                     for use in uses if use.where.endswith(("/1/field", "/2/field"))}
        assert len(decisions) == 4
        assert all(decision == (True, None) for decision in decisions.values()), decisions


@pytest.mark.parametrize(("field", "override", "refused"), [
    ("if(case_name = 'Ada', ' ', 2)", None, True),
    ("concat(if(case_name = 'Ada', ' ', '2'), '')", None, True),
    ("concat(if(case_name = 'Ada', 'A', '2'), '')", None, False),
    ("if(case_name = 'Ada', '2', 2)", None, False),
    ("if(count(current()/../../results) > 0, case_name, {answer})", "{answer}", True),
    ("if(count(current()/../../results) > 0, case_name, {answer})", "case_name", True),
    ("if(count(current()/../../results) > 0, case_name, {answer})", None, True),
    ("{answer}", None, True),
])
def test_a_search_sort_override_must_preserve_the_actual_key(manifest, field, override, refused):
    rows = "instance('search-input:results:inline')/input/field"
    answer = f"if(count({rows}) > 0, {rows}[@name = 'village'], '')"
    app = _standalone_result_detail_app("village")
    menu = app["modules"][0]
    menu["search_config"]["inline_search"] = True
    menu["case_details"]["short"] = {
        "doc_type": "Detail", "columns": [_column("case_name", "invisible"),
                                         _column(field.format(answer=answer), useXpathExpression=True)],
        "sort_elements": [{"doc_type": "SortElement", "field": "_cc_calculated_1",
                           "sort_calculation": (override or field).format(answer=answer),
                           "type": "plain", "direction": "ascending", "blanks": "first"}],
    }
    use, = _app_uses(app, manifest, "schema:SortElement.sort_calculation")
    assert classes.beside_a_field_on_another_format(use, manifest) is refused


@pytest.mark.parametrize("rule", [
    {"type": "plain", "blanks": "first"},
    {"type": "plain"},
    {"type": "string", "blanks": ""},
    {"type": "plain", "direction": "descending", "blanks": "first"},
    {"type": "plain", "blanks": "last"},
    {"type": "int", "blanks": "first"},
])
def test_sorting_an_inline_search_calculation_after_a_hidden_field(manifest, rule):
    rows = "instance('search-input:results:inline')/input/field"
    answer = f"if(count({rows}) > 0, {rows}[@name = 'village'], '')"
    saved = _column(f"if(count(current()/../../results) > 0, case_name, {answer})", useXpathExpression=True)
    app = _standalone_result_detail_app("village")
    menu = app["modules"][0]
    menu["search_config"]["inline_search"] = True
    pair = menu["case_details"]
    pair["short"] = {"doc_type": "Detail", "columns": [_column("case_name", "invisible"), saved],
                     "sort_elements": [{"doc_type": "SortElement", "field": "_cc_calculated_1",
                                        "direction": "ascending", **rule}]}
    pair["long"]["columns"] = [_column("case_name"), deepcopy(saved)]
    uses = _app_uses(app, manifest, "schema:DetailColumn.field")
    assert [classes.search_result_calculation(use, manifest)
            for use in uses if use.where.endswith("/1/field")] == [True, True]


def test_inline_search_calculations_require_their_own_query_and_each_answer_path(manifest):
    rows = "instance('search-input:results:visits')/input/field"
    home = f"{rows}[@name = 'home']"
    area = f"{rows}[@name = 'area']"
    guard = f"if(count({rows}) > 0, {home}, '')"
    shown = f"concat({area}, ' ', {guard})"
    presence = f"if(if(count({home}), false(), true()), 'missing', 'present')"
    counted = f"if(count({home}) > 0, 'present', 'missing')"
    module = _search_module(
        inline_search=True, auto_launch=True, default_search=True, instance_name="visits",
        properties=[_prompt("home", appearance="address", exclude=True), _prompt("area", hidden=True, exclude=True)],
    )

    def held(expression):
        module["case_details"] = {
            "doc_type": "DetailPair",
            **{screen: {"doc_type": "Detail", "columns": [_column(expression, useXpathExpression=True)]}
               for screen in ("short", "long")},
        }
        fields = _app_uses(_app([module], cloudcare_enabled=True), manifest, "schema:DetailColumn.field")
        assert len(fields) == 2
        return [classes.search_result_calculation(field, manifest) for field in fields]

    for expression in (home, shown, presence, counted, f"string({guard})", f"string(count({home}))"):
        assert held(expression) == [True, True], expression
    for expression in (
        f"if(count({home}), 'present', 'missing')",
        f"not(count({home}))",
        presence.replace("'home'", "'other'"),
        shown.replace("results:visits", "results:inline"),
        shown.replace("results:visits", "results"),
        shown.replace("'area'", "'other'"),
        shown.replace("@name", "@id"),
        shown.replace("> 0", "> 1"),
        shown.replace(", '')", ", 'unknown')"),
        *_scalar_answer_counts(home, guard),
        f"concat({area}, instance('results:visits')/results/case)",
    ):
        assert held(expression) == [False, False], expression
    config = module["search_config"]
    config["auto_launch"] = False
    for expression in (home, guard, shown):
        assert held(expression) == [False, False], expression
    config["auto_launch"] = True
    config["properties"].append(_prompt("home"))
    assert held(shown) == [False, False]


def _search_case_choice_editor_source():
    nodeset = "instance('casedb')/casedb/case[@case_type = 'patient'][@status = 'open']"

    def app(*, editor_table=None, source=nodeset, input_="select1", **bindings):
        itemset = {
            "doc_type": "Itemset",
            "nodeset": source,
            "label": "case_name",
            "value": "case_name",
            "sort": "case_name",
        }
        itemset.update(bindings)
        if editor_table is not None:
            itemset["instance_id"] = editor_table
        menu = _search_module(properties=[_prompt("name", input_=input_, itemset=itemset)])
        menu["forms"] = [_form_json("none")]
        return _app([menu], _attachments={"f.xml": _form().decode()})

    table = "item-list:districts"
    rows = f"instance('{table}')/districts_list/districts"
    groups = "instance('groups')/groups/group"

    def binding(shape, key, value, **options):
        return shape("app", app(editor_table=table, source=rows, **{key: value}),
                     f"schema:Itemset.{key}", f"/itemset/{key}", **options)

    def frame(*declared):
        instances = "".join(f'<instance id="{name}" src="{source}"/>' for name, source in declared)
        return (f'<suite><remote-request><command id="search_command.m0"/>{instances}'
                '<session><query><prompt key="name"/></query></session>'
                '</remote-request></suite>').encode()

    return {
        "case-search/choice-nodes-from-a-missing-lookup-column": (
            refused("app", app(editor_table=table, source=rows + "/missing"),
                    "schema:Itemset.nodeset", "/itemset/nodeset",
                    lookup_fields=({"districts": {"id", "name"}},)),
            accepted("app", app(editor_table=table, source=rows + "/name[. != '']"),
                     "schema:Itemset.nodeset", "/itemset/nodeset",
                     lookup_fields=({"districts": {"id", "name"}},)),
            unsettled("app", app(editor_table=table, source=rows + "/name"),
                      "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(editor_table=table, source=rows + "/name"),
                     "schema:Itemset.nodeset", "/itemset/nodeset", lookup_fields=({},)),
            unsettled("app", app(editor_table=table, source=rows + "/name"),
                      "schema:Itemset.nodeset", "/itemset/nodeset",
                      lookup_fields=({"districts": {"name"}}, {"districts": {"id"}})),
        ),
        "case-search/choice-projection-fixture-is-not-loaded": (
            binding(refused, "sort", "instance('groups')/groups", entry_suites=(frame(),)),
            binding(accepted, "sort", "instance('groups')/groups",
                    entry_suites=(frame(("groups", "jr://fixture/user-groups")),)),
            binding(refused, "value", "if(false(), name, instance('locations')/locations)",
                    entry_suites=(frame(),)),
            binding(accepted, "value", "if(true(), name, instance('locations')/locations)",
                    entry_suites=(frame(),)),
            binding(unsettled, "sort", "instance('groups')/groups"),
        ),
        "case-search/choice-binding-climbs-to-a-parent": (
            refused("app", app(editor_table=table, source=rows + "/../name"),
                    "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(editor_table=table, source=rows + "[../place = 'north']"),
                     "schema:Itemset.nodeset", "/itemset/nodeset"),
            *(binding(refused, key, "parent::node()/name") for key in ("label", "value", "sort")),
            *(binding(accepted, key, "name[../id = 'd2']") for key in ("label", "value", "sort")),
        ),
        "case-search/choice-translation-key-label-closes-early": (
            binding(refused, "label", "jr:itext(name[position() = 1])"),
            binding(refused, "label", "jr:itext('a)b')"),
            binding(accepted, "label", "jr:itext(name)"),
            binding(accepted, "label", "name[position() = 1]"),
        ),
        "case-search/choice-binding-does-not-name-the-lookup-root": (
            refused("app", app(editor_table=table, source=f"instance('{table}')/*/districts"),
                    "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(editor_table=table, source=f"instance('{table}')/districts_list/*"),
                     "schema:Itemset.nodeset", "/itemset/nodeset"),
        ),
        "case-search/itemset-nodeset-other-than-a-table-s-item-list": (
            *(refused("app", app(input_=widget, source=groups, label="name", value="@id", sort="name"),
                      "schema:Itemset.nodeset", "/itemset/nodeset")
              for widget in ("select1", "select", "checkbox")),
            refused("app", app(source=f"{groups}[count({rows}) > 0]", editor_table=""),
                    "schema:Itemset.nodeset", "/itemset/nodeset"),
            refused("app", app(source="instance('groups')/groups/*", label="name", value="@id", sort="name"),
                    "schema:Itemset.nodeset", "/itemset/nodeset"),
            refused("app", app(source="instance('search-input:results')/input/field", sort="."),
                    "schema:Itemset.nodeset", "/itemset/nodeset"),
            *(refused("app", app(source=rows, editor_table=table, **{key: ""}),
                      "schema:Itemset.nodeset", "/itemset/nodeset") for key in ("label", "value", "sort")),
            accepted("app", app(source=groups, editor_table=table, label="name", value="@id", sort="name"),
                     "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(source="instance('groups')/groups/*", editor_table=table,
                                label="name", value="@id", sort="name"),
                     "schema:Itemset.nodeset", "/itemset/nodeset"),
            # The specific omitted-source refusal for restored case selections owns this one.
            accepted("app", app(), "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(source=f"instance('{table}')/districts_list/*"),
                     "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(source=rows + "/name[. != '']", editor_table=""),
                     "schema:Itemset.nodeset", "/itemset/nodeset",
                     lookup_fields=({"districts": {"id", "name"}},)),
        ),
        "case-search/case-itemset-without-an-editor-source": (
            refused("app", app(), "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(editor_table="item-list:districts"), "schema:Itemset.nodeset", "/itemset/nodeset"),
            accepted("app", app(source="instance('item-list:districts')/districts_list/districts"),
                     "schema:Itemset.nodeset", "/itemset/nodeset"),
        ),
    }


def _inline_preference_shapes():
    key, where = "schema:CaseSearch.inline_search", "/modules/0/search_config/inline_search"

    def source(*, automatic=False, prompt=False):
        return _app(
            [_search_module(inline_search=True, auto_launch=automatic,
                            properties=[_prompt("case_name")] if prompt else [])],
            cloudcare_enabled=False,
        )

    return {
        "case-search/inline-preference-without-search-rows": (
            refused("app", source(), key, where),
            refused("app", source(automatic=True), key, where),
            accepted("app", source(prompt=True), key, where, standing=manifest_usage.HELD),
        ),
        "case-search/inline-search-true-with-auto-launch-false": (
            refused("app", source(prompt=True), key, where),
            accepted("app", source(automatic=True, prompt=True), key, where, standing=manifest_usage.HELD),
        ),
    }


def _navigation_audio_address_shapes():
    local = "jr://file/commcare/audio/data/default.mp3"
    url = "https://example.org/audio/visit.mp3"
    key = "schema:Application.translations"

    def app(value, locale_key="modules.m0.audio"):
        return _app([_module([_form_json("none")], media_audio={"en": local})],
                    langs=["en"], translations={"en": {locale_key: value}})

    return (
        refused("app", app(url), key, "/translations"),
        refused("app", app("legacy audio address"), key, "/translations"),
        refused("app", {**app("commcare/audio/pruned.mp3"),
                        "multimedia_map": {"commcare/audio/pruned.mp3": {"media_type": "CommCareAudio"}}},
                key, "/translations"),
        accepted("app", app(url, locale_key="modules.m1.audio"), key, "/translations", standing=manifest_usage.HELD),
        accepted("app", app(local), key, "/translations", standing=manifest_usage.HELD),
    )


SHAPES = {
    **_case_count_shapes(),
    "application-and-settings/translations-generated-navigation-audio-without-local-reference": _navigation_audio_address_shapes(),
    "application-and-settings/translations-generated-navigation-relative-audio-address": (
        refused("app", _app([_module(media_audio={"en": "jr://file/commcare/audio/original.mp3"})],
                              translations={"en": {"modules.m0.audio": "./visit.mp3\rnote"}}),
                "schema:Application.translations", "/translations"),
        accepted("app", _app([_module(media_audio={"en": "jr://file/commcare/audio/original.mp3"})],
                               translations={"en": {"modules.m0.audio": "https://example.invalid/visit.mp3"}}),
                 "schema:Application.translations", "/translations", standing=manifest_usage.HELD),
    ),
    **_inline_preference_shapes(),
    "menus-and-case-lists/advanced-inline-search-without-entry-query": _root_advanced_inline_search_shapes(),
    "forms-and-case-writes/basic-case-owner-written-from-a-datetime-answer": _basic_root_datetime_owner_shapes(),
    "menus-and-case-lists/detail-auto-select-true-on-a-single-select-basic-list": _basic_auto_select_shapes(),
    **{entry: shapes for entry, shapes in _bounded_flat_close_shapes().items()
       if entry != "menus-and-case-lists/detail-max-select-value-for-flat-followup"},
    **_direct_host_text_filter_shapes(),
    **_standalone_result_detail_shapes(),
    **_search_case_choice_editor_source(),
    **_android_callout_shapes(),
    **_lookup_count_shapes(),
    **_case_list_lookup_shapes(),
    **_grouped_root_child_shapes(),
    **_connect_activities(),
    **_questions(),
    **_settings_and_forms(),
    **_advanced_actions(),
    **_search_and_menus(),
    **_search_wire_shapes(),
    **_data_binds_and_itext(),
    **_save_to_case_effects(),
    **_localized_media(),
    **_per_rows(),
    **_label_texts(),
    **_held_new(),
    **_listed_forms_and_first_menu(),
    **_menu_badges(),
    **_submitted_answers(),
}

# Classes whose refused shape no export holds, by why: the export leaves the class open (None) where it would be in it.
UNSETTLED = {
    "menus-and-case-lists/badge-calculation-outside-typed-values": (
        "Nova prints every badge calculation it sends from a typed value; only Nova's reader types one HQ holds"
    ),
    "menus-and-case-lists/navigation-condition-outside-typed-worker-context": (
        "Nova prints every display condition it sends from a typed one; only Nova's reader types one HQ holds"
    ),
}
# Classes whose refused value is HQ's default, which is no use, by why: they have no refused shape.
DEFAULT_ONLY = {
    "menus-and-case-lists/shadowmodule-version-1-or-key-absent-model-default-1": (
        "version 1 is the model's default, and a key at its default is no use"
    ),

    "forms-and-case-writes/automatic-connection-to-a-load-renamed-by-its-parent": (
        "whether the earlier load keeps its own id is the alignment HQ's build makes under the parent menu, which the"
        " app's JSON does not settle"
    ),
}
# Classes that take every use of their keys, by why: they have no accepted shape.
EVERY_USE_TAKEN = {
    "questions/authored-orx-pollsensor": (
        "every pollsensor a form's source holds is authored, since HQ's build writes its own only into what it builds"
    ),
    "case-search/search-button-label-any-other-value": (
        "every value but HQ's default is in the class, and HQ's default is no use"
    ),
    "menus-and-case-lists/module-with-is-training-module-true-training-menu-root-training": (
        "is_training_module is a use only where it is true, which is the class; a suite's menu root it does not read"
    ),
    "forms-and-case-writes/form-type-other-than-the-form-s-own-kind": (
        "form_type is a use only where it is not its class's default, the form's own kind, so every use is another"
    ),
}
# Classes whose uses the check never consults their reader on, by why (each a gap the inventory's keys close).
UNCONSULTED = {}


def test_every_reader_has_a_refused_shape_and_an_accepted_one_beside_it():
    """Every reader the registry holds has its shapes here, and every set of shapes a reader: one the reader places in
    its class and one beside it that it places outside (or, where the export cannot settle the class, one it leaves
    open), so a reader that places every use outside its class, or every use inside it, fails."""
    assert sorted(set(classes.VALUE_CLASSES | classes.POSITIVE_VALUE_CLASSES) ^ set(SHAPES)) == []
    unconsulted = {entry_id for entry_id, shapes in SHAPES.items() if not all(shape.named for shape in shapes)}
    assert unconsulted == set(UNCONSULTED)
    for entry_id, shapes in SHAPES.items():
        needed = (set() if entry_id in DEFAULT_ONLY else {None if entry_id in UNSETTLED else True}) | (
            set() if entry_id in EVERY_USE_TAKEN else {False}
        )
        assert needed <= {shape.verdict for shape in shapes}, f"{entry_id} has no {needed} shape"


def _shape_uses(shape, manifest, readings=None):
    found = manifest_usage.Uses()
    artifact = ARTIFACTS[shape.export]
    if shape.export == "form":
        manifest_usage.xform_uses(shape.source, manifest, artifact, found)
    elif shape.export == "app":
        manifest_usage.app_json_uses(
            shape.source,
            manifest,
            artifact,
            found,
            configurations=shape.configurations,
            authored=shape.authored,
            read=shape.read,
            legacy_lookup=shape.legacy_lookup,
        )
    else:
        manifest_usage.runtime_xml_uses(shape.source, "SuiteParser", manifest, artifact, found)
    for document in found.documents:
        if isinstance(document, (classes.App, classes.Form, classes.Runtime)):
            document.case_types = shape.case_types
        if isinstance(document, classes.App):
            document.lookup_fields = shape.lookup_fields
            if shape.address_options is not None:
                document.address_options = shape.address_options
        if isinstance(document, classes.Form) and shape.entry_suites:
            document.entry_suites = tuple(etree.fromstring(suite) for suite in shape.entry_suites)
    if readings is not None:
        manifest_usage.read_observed(found, manifest, readings)
    return found


def _holds_its_shapes(entry_id, manifest, readings=None):
    entry = next(entry for held in manifest.entries.values() for entry in held if entry.id == entry_id)
    for shape in SHAPES[entry_id]:
        found = _shape_uses(shape, manifest, readings if shape.readings else None)
        uses = [use for use in found.uses if use.key == shape.key and use.where.endswith(shape.where)]
        assert len(uses) == shape.uses, (
            f"{entry_id}: {shape.key} at {shape.where} is {len(uses)} uses, not {shape.uses}"
        )
        named = entry in manifest.entries.get(shape.key, ())
        # A key the entry should name and does not is a gap listed in UNCONSULTED; one it names now moves its shape.
        assert named is shape.named, f"{entry_id} {'does not name' if shape.named else 'now names'} {shape.key}"
        for use in uses:
            verdict = manifest.readers[entry_id](use, manifest)
            assert verdict is shape.verdict, f"{entry_id} reads {shape.key} at {shape.where} as {verdict}"
            if not named:
                continue
            # The check consults the reader for that use: the use stands in the class where the reader takes it.
            kind, held = manifest_usage.standing(manifest, use)
            if shape.verdict and entry.disposition == "HELD-NEW":
                assert kind == manifest_usage.HELD_NEW and entry in held, f"{entry_id} stands {kind} at {shape.where}"
            elif entry_id in classes.POSITIVE_VALUE_CLASSES:
                expected = {
                    True: manifest_usage.HELD,
                    False: manifest_usage.HELD_NEW,
                    None: manifest_usage.UNDECIDED,
                }
                assert kind == (shape.standing or expected[shape.verdict]), f"{entry_id} stands {kind} at {shape.where}"
                # An ordinary allowing row takes precedence and returns no attribution.
                if shape.verdict is True and not held:
                    assert any(
                        other.disposition in ("HELD", "TARGET-OWNED", "INERT")
                        and other.id not in classes.POSITIVE_VALUE_CLASSES
                        for other in manifest.entries.get(shape.key, ())
                    )
                else:
                    attributed = (
                        shape.verdict is True
                        or (shape.verdict is None and kind == manifest_usage.UNDECIDED)
                        or shape.standing == manifest_usage.UNHELD
                    )
                    assert (entry in held) == attributed
            elif shape.verdict:
                refuses = not manifest_usage.is_build(use.artifact) or entry.judges_builds()
                assert kind == (manifest_usage.REFUSED if refuses else manifest_usage.SOURCE) and entry in held
            elif shape.verdict is False:
                assert entry not in held


@pytest.mark.parametrize(
    "entry_id", sorted(entry for entry, shapes in SHAPES.items() if not any(shape.readings for shape in shapes))
)
def test_a_reader_places_each_shape_of_its_class(entry_id, manifest):
    _holds_its_shapes(entry_id, manifest)


@pytest.mark.parametrize(("name", "widget", "held_entry"), [
    ("parent/village", None, "case-search/prompt-key-matching-a-direct-parent-property"),
    ("parent/parent/village", None, "case-search/prompt-key-matching-two-parent-links"),
    ("parent/parent/parent/village", None, "case-search/prompt-key-matching-three-parent-links"),
    ("parent/parent/parent/parent/village", None, "case-search/prompt-key-matching-three-parent-links"),
    ("parent/" * 9 + "village", None, "case-search/prompt-key-matching-three-parent-links"),
    ("parent/parent/parent/village", "date", "case-search/prompt-key-matching-three-parent-links-for-a-date"),
    ("parent/parent/parent/parent/village", "date", "case-search/prompt-key-matching-four-parent-links-for-a-date"),
    ("parent/parent/parent/parent/parent/village", "date", "case-search/prompt-key-matching-five-parent-links-for-a-date"),
    ("parent/parent/parent/parent/parent/parent/village", "date", "case-search/prompt-key-matching-five-parent-links-for-a-date"),
    ("parent/" * 7 + "village", "date", "case-search/prompt-key-matching-five-parent-links-for-a-date"),
    ("parent/" * 8 + "village", "date", "case-search/prompt-key-matching-five-parent-links-for-a-date"),
    ("parent/" * 12 + "village", "date", "case-search/prompt-key-matching-five-parent-links-for-a-date"),
    ("host/parent/village", None, "case-search/prompt-key-matching-two-parent-links"),
    ("parent/location_id", None, None),
    ("parent/village", "date", "case-search/prompt-key-matching-a-direct-parent-date"),
    ("parent/parent/village", "date", "case-search/prompt-key-matching-two-parent-links-for-a-date"),
])
def test_retained_search_matches_only_proven_parent_prompt_paths(manifest, name, widget, held_entry):
    from proof.checks import parity

    assert parity.PARENT_PROMPT_SHAPES.keys().isdisjoint(manifest.readers)
    source = _app([_search_module(properties=[_prompt(name=name, label={"en": "Village"}, input_=widget)])])
    key = "schema:CaseSearchProperty.name"
    pointer = "/modules/0/search_config/properties/0/name"
    shape = accepted("app", source, key, pointer)
    found = _shape_uses(shape, manifest)
    use, = (one for one in found.uses if one.key == key and one.where.endswith(pointer))
    matches = [entry for entry, classify in parity.PARENT_PROMPT_SHAPES.items() if classify(use, manifest)]
    assert matches == ([held_entry] if held_entry else [])


@pytest.mark.parametrize(("receive", "publisher", "input_", "held"), [
    ("home||city", "home", None, True),
    ("home||city", None, None, True),
    ("home||city", "home||city", None, False),
    ("home||city", "home", "checkbox", False),
    ("home||city", "home", "select", False),
    ("home", "home", None, False),
    ("home-city-extra", "home", None, False),
    ("home||city||region", "home", None, True),
    ("absent", "home", None, True),
    ("absent", "absent", None, False),
])
def test_retained_search_unmatched_topic_is_scoped_to_plain_text_and_no_publisher(manifest, receive, publisher, input_, held):
    from proof.checks import parity

    prompts = [_prompt("village", receiver_expression=receive, input_=input_)]
    if publisher is not None:
        prompts.append(_prompt(publisher, appearance="address", exclude=True))
    key = "schema:CaseSearchProperty.receiver_expression"
    pointer = "/modules/0/search_config/properties/0/receiver_expression"
    source = _app([_search_module(properties=prompts)])
    found = _shape_uses(accepted("app", source, key, pointer), manifest)
    use, = (one for one in found.uses if one.key == key and one.where.endswith(pointer))
    assert classes.unmatched_address_receive_topic(use, manifest) is held
    base = _app([_search_module(properties=[_prompt("village")])])
    decided = parity.added_uses(base, source, entries=(parity.UNMATCHED_ADDRESS_TOPIC,))
    unmatched = [one for one in decided if any(entry.id == parity.UNMATCHED_ADDRESS_TOPIC for entry in one.entries)]
    assert [one.use.where for one in unmatched] == ([pointer] if held else [])


def test_literal_itemset_row_position_is_scoped_to_retained_parity(manifest):
    from proof.checks import parity

    held = "questions/itemset-filter-lifting-into-predicate"
    assert held not in manifest.readers
    source = _form(
        data="<choice/>",
        model='<instance id="items" src="jr://fixture/item-list:items"/>',
        body="""
          <select1 ref="/data/choice"><itemset nodeset="instance('items')/items_list/items[2]">
            <label ref="name"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/choice"><itemset nodeset="instance('items')/items_list/items[2.5]">
            <label ref="name"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/choice"><itemset nodeset="instance('items')/items_list/items[0]">
            <label ref="name"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/choice"><itemset nodeset="instance('items')/items_list/items[2147483648]">
            <label ref="name"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/choice"><itemset nodeset="instance('items')/items_list/items[(1 + 1)]">
            <label ref="name"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/choice"><itemset nodeset="instance('items')/items_list/items[(1 - 2)]">
            <label ref="name"/><value ref="id"/></itemset></select1>
          <select1 ref="/data/choice"><itemset nodeset="instance('items')/items_list/items[last() - 1]">
            <label ref="name"/><value ref="id"/></itemset></select1>
        """,
    )
    shape = refused("form", source, "xform:select1/itemset@nodeset", "select1[1]/itemset[1]/@nodeset")
    found = _shape_uses(shape, manifest)
    assert list(parity._forms_variant_uses(found, manifest, set())) == []
    ordinals = list(parity._forms_variant_uses(found, manifest, {held}))
    assert [(ordinal.standing, [entry.id for entry in ordinal.entries]) for ordinal in ordinals] == [
        (manifest_usage.HELD, [held]),
    ] * 5
    assert [ordinal.use.where.split("select1")[-1] for ordinal in ordinals] == [
        "[1]/itemset[1]/@nodeset", "[2]/itemset[1]/@nodeset", "[3]/itemset[1]/@nodeset",
        "[4]/itemset[1]/@nodeset", "[5]/itemset[1]/@nodeset",
    ]
    other, = parity._forms_variant_uses(found, manifest, {parity.QUERIED_CHOICES})
    assert other.standing == manifest_usage.HELD
    assert [entry.id for entry in other.entries] == [parity.QUERIED_CHOICES]
    assert other.use.where.endswith("select1[6]/itemset[1]/@nodeset")


@pytest.fixture(scope="module")
def observed(hq, core_runner):
    """The observation's readings of every shape that needs them, read once."""
    forms, runtimes, apps, media = [], [], [], {}
    for shapes in SHAPES.values():
        for shape in shapes:
            if not shape.readings:
                continue
            if shape.export == "form":
                forms.append(shape.source)
            elif shape.export == "suite":
                runtimes.append(shape.source)
            else:
                apps.append(shape.source)
                forms += observed_manifest.app_forms(shape.source)
            media.update(shape.media)
    table = observed_manifest.readings(core_runner, forms=forms, runtimes=runtimes, apps=apps, media=media)
    return manifest_usage.Readings.of(table)


@pytest.mark.parametrize(
    "entry_id", sorted(entry for entry, shapes in SHAPES.items() if any(shape.readings for shape in shapes))
)
def test_a_reader_places_each_shape_read_with_the_observations_readings(entry_id, manifest, observed):
    _holds_its_shapes(entry_id, manifest, observed)


def test_a_held_new_reader_decides_by_the_uses_own_value(manifest):
    """Contract: a HELD-NEW class's reader decides by the use's own value and the objects or elements that hold it,
    never by another part of the app or by what the observation read. Each of its shapes is read again with no app
    beside the use (an app JSON's slot keeps its enclosing objects and an answer write keeps its own form
    source) and with no readings, and gives the same verdict. The plausible failure: a reader that
    reads the app's languages, its other menus or a parse, so its class is no longer one value's, and parity's join
    over a variant's added uses compares a reading the use alone does not settle."""
    readers = sorted(entry.id for entry in _held_new_readers(manifest))
    assert readers, "the registry holds no HELD-NEW reader"
    for entry_id in readers:
        reader = classes.VALUE_CLASSES[entry_id]
        for shape in SHAPES[entry_id]:
            assert not _made_by_readings(shape), f"{entry_id}: its use requires the observation’s readings"
            found = _shape_uses(shape, manifest)
            uses = [use for use in found.uses if use.key == shape.key and use.where.endswith(shape.where)]
            assert uses, f"{entry_id}: no use of {shape.key} at {shape.where}"
            for use in uses:
                at = use.at
                if isinstance(at, classes.JsonAt):
                    alone = replace(at, app=None)
                else:
                    at.document.readings = None
                    alone = at
                verdict = reader(replace(use, at=alone), manifest)
                assert verdict is shape.verdict, f"{entry_id} reads more than the use at {shape.where}"


def _made_by_readings(shape):
    """Whether a shape's use exists only as the observation's readings make it: a question's type, as HQ's question
    reader reads the form (``manifest_usage._question_uses``), and a session path, as Core's parse of the expression
    gives its instance paths."""
    return shape.key.startswith(("mug:", "session-path:"))


def _entry_suite(*datum_ids):
    """A suite whose one entry opens the form ``FORM`` writes (namespace ``http://example.org/t``), writing
    ``datum_ids`` into the session."""
    datums = "".join(
        f"<datum id={quoteattr(datum_id)} value='./@case_id'"
        f" nodeset=\"instance('casedb')/casedb/case[@case_type='patient']\"/>"
        for datum_id in datum_ids
    )
    return (
        '<suite version="1"><entry><form>http://example.org/t</form><command id="m0-f0"><text><locale id="c"/>'
        f'</text></command><instance id="casedb" src="jr://instance/casedb"/><session>{datums}</session></entry>'
        "</suite>"
    ).encode()


def test_an_app_json_forms_session_reads_are_judged_by_the_entries_hq_built_of_its_upload(hq, core_runner, manifest):
    """Contract: ``expressions-and-data/session-data-datum-the-entry-does-not-supply`` reads an app JSON form's
    ``session/data/<id>`` against the entries that open the form in HQ's build of the upload that carried it
    (``manifest_usage.export_uses``: A's state for a first publish), falls back to the local archive Nova built of
    the same export only where HQ built nothing, and is undecided only where neither says. The plausible failures:
    a document that declares no Android, so Nova hands it no local archive, whose every session read is undecided
    (which no register entry may hold); and a judge that reads Nova's own suite where HQ's build, which is what
    runs the app JSON, writes other datums. A form link's condition and carried value, which HQ's build writes into
    the stack of the form's own entry (``m0-f0``), are read against that entry's datums the same way."""
    from types import SimpleNamespace

    from proof.observe.record import ConfigurationRecords, DocumentRecords

    form = _form(
        data="<c/><p/>",
        model="""<bind nodeset="/data/c" calculate="instance('commcaresession')/session/data/case_id"/>
          <bind nodeset="/data/p" calculate="instance('commcaresession')/session/data/parent_id"/>""",
    )
    link = {
        "doc_type": "FormLink",
        "xpath": "instance('commcaresession')/session/data/case_id = ''",
        "form_id": "f",
        "datums": [
            {"doc_type": "FormDatum", "name": "case_id", "xpath": "instance('commcaresession')/session/data/parent_id"}
        ],
    }
    app = _with_forms(_app([_module([{**_form_json("none"), "unique_id": "f", "form_links": [link]}])]), f=form)
    built_suite, local_suite = _entry_suite("case_id"), _entry_suite("parent_id", "case_id")
    table = observed_manifest.readings(core_runner, forms=[form], runtimes=[local_suite], apps=[app])
    document = SimpleNamespace(
        id="datum-reads",
        exports={"minimum": SimpleNamespace(two_imports=False, republish=None, configuration=PLAIN)},
        edit=None,
        migration_witness=False,
        hq_side=None,
    )
    reader = classes.VALUE_CLASSES["expressions-and-data/session-data-datum-the-entry-does-not-supply"]
    binds = {"bind[1]/@calculate": "case_id", "bind[2]/@calculate": "parent_id"}
    slots = {"/form_links/0/xpath": "link case_id", "/form_links/0/datums/0/xpath": "link parent_id"}

    def judged(built, local):
        records = DocumentRecords(document.id, "corpus")
        blobs = records.blobs
        a = {"kind": "a"}
        if built is not None:  # HQ built A: its files, each a blob, as ``outcome_record`` keeps them
            a["state"] = {"build": {"files": {"suite.xml": blobs.put(built)}}}
        records.configurations["minimum"] = ConfigurationRecords("minimum", {}, a=a)
        observed = {
            "uploads": {"minimum/create": blobs.put(json.dumps(app).encode())},
            "archives": {} if local is None else {"local.ccz": {"suite.xml": blobs.put(local)}},
            "readings": blobs.put_json(table),
        }
        records.local = {"kind": "local", "hooks": {"manifest": observed}}
        found = manifest_usage.export_uses(document, records, manifest)
        uses = [use for use in found.uses if use.key == "session-path:session/data/*"]
        return {
            read: reader(use, manifest)
            for use in uses
            for where, read in (binds if use.artifact == "form:0.0" else slots).items()
            if use.where.endswith(where) and use.artifact in ("form:0.0", "app.json")
        }

    def both(case_id, parent_id):
        return {"case_id": case_id, "parent_id": parent_id, "link case_id": case_id, "link parent_id": parent_id}

    # No local archive (an app declared for Web Apps alone): HQ's build of the upload decides.
    assert judged(built_suite, None) == both(False, True)
    # HQ's build decides where Nova's local archive writes more.
    assert judged(built_suite, local_suite) == both(False, True)
    # HQ built nothing (it refused the publish, which the bar reports): the local archive of the same export.
    assert judged(None, local_suite) == both(False, False)
    # Neither says what opens the form: the reader cannot tell.
    assert judged(None, None) == both(None, None)


# REFUSED classes the inventory keys whose reader the registry does not hold, each a gap: every use of their keys
# is undecided (``manifest_usage.standing``), which no register entry may hold (``proof.checks.registers``), so an
# export that uses one of their keys cannot pass the lane, and the allowing classes beside them hold nothing. They
# were keyed before their readers were written, and no export of the corpus run uses their keys; a reader added
# moves its class out of this list.
KNOWN_GAPS = frozenset(
    {
        "application-and-settings/2-properties-lazy-load-video-files-true",
        "application-and-settings/41p-hq-use-custom-suite-true",
        "application-and-settings/44p-hq-translation-strategy-select-known",
        "application-and-settings/48p-hq-target-commcare-flavor-commcare-commcare-lts",
        "application-and-settings/non-empty-custom-assertions-app",
        "expressions-and-data/commtrack-products-commtrack-programs",
        "expressions-and-data/lookup-table-instance-undiscovered-in-suite",
        "expressions-and-data/reports-commcare-reports-commcare-reports-commcare-reports",
        "expressions-and-data/tag-containing-casedb-or-ledgerdb",
        "expressions-and-data/nova-table-tag-colliding-with-the-form-builder-s-ids",
        "expressions-and-data/tag-has-own-property",
        "expressions-and-data/tag-proto-read-by-a-form",
        "expressions-and-data/non-ascii-lookup-name-a-form-reads",
        "expressions-and-data/non-ascii-lookup-name-in-a-search-option-hq-checks",
        "expressions-and-data/tag-or-field-name-core-s-xpath-lexer-does-not-read-as-a-name-any",
        "forms-and-case-writes/custom-assertions-form-non-empty",
        "forms-and-case-writes/is-release-notes-form-true-with-or-without-enable-release-notes",
        "forms-and-case-writes/show-count-true",
        "forms-and-case-writes/unknown-form-doc-type",
        "menus-and-case-lists/advancedmodule-has-schedule-true-or-schedule-phases-non-empty",
        "menus-and-case-lists/attachment-name-with-any-other-format",
        "menus-and-case-lists/detail-instance-name-any-other-stored-value",
        "menus-and-case-lists/fixture-select-active-true",
        "menus-and-case-lists/indicator-any-other-set-name",
        "menus-and-case-lists/indicator-call-center-name",
        "menus-and-case-lists/module-lazy-load-case-list-fields-true",
        "menus-and-case-lists/parent-select-relationship-null-other",
        "menus-and-case-lists/report-context-tile-true",
        "questions/a-choice-bind-type-contradicting-the-control-listitem-select1-on",
        # Their one key is ``mug:SaveToCase``, of which the extraction makes no use: HQ's reader types a question
        # from its body control (``xform.py::_infer_vellum_type``), a SaveToCase node has none, and ``get_questions``
        # lists its leaves and its case's attributes as ``DataBindOnly``. Nova's gate refuses each class, so no export
        # holds one.
        "questions/a-savetocase-case-type-outside-the-case-type-grammar-or-longer-than-255-characters",
        "questions/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself",
        "questions/a-savetocase-change-that-reads-the-case-a-menu-chooses-on-a-form-whose-menu-chooses-none",
        "questions/a-savetocase-create-with-no-case-type-or-no-case-name",
        "questions/a-savetocase-link-name-longer-than-commcare-hq-stores",
        "questions/bare-repeat-with-no-group-wrapper",
        "questions/send-submission",
        "questions/unknown-body-control-vellum-readonly-e-g-range",
    }
)


def test_an_app_form_s_undeclared_choice_instance_is_decided_only_by_hq_s_observed_scan(manifest):
    """Contract: whether HQ's build declares an app form's undeclared choice instance is what its FormBase pipeline
    scanned on every build profile, as the observation ran it, so the class decides it only from that scan: refused
    where no profile's scan names the instance, accepted where one does, and undecided where the reading holds no
    observation (a variant's parity reads its source without one, ``parity.source_uses``). The plausible failure:
    the class asking for a scan in a reading that cannot hold one, which raises through the matrix's parity of every
    variant over the base."""
    xml = _form(
        data="<q/>",
        body='<select1 ref="/data/q"><itemset nodeset="instance(&apos;item-list:meeting.1&apos;)/zones/zone">'
        '<label ref="name"/><value ref="id"/></itemset></select1>',
    )
    app = _with_forms(_app([_module([_form_json("none")])]), f=xml)
    tables = ("questions", "expressions", "strings", "csql", "trees", "conditions", "media", "authoredMedia")

    def verdict(scans):
        (use,) = _app_uses(app, manifest, "xform:select1/itemset@nodeset")
        if scans is not None:
            use.at.document.readings = manifest_usage.Readings.of({table: {} for table in tables})
            use.at.document.scans = scans
        return classes.itemset_undeclared_unscanned_source(use, manifest)

    assert verdict(None) is None
    assert verdict({'["en"]': {"names": ["commcaresession"]}}) is True
    assert verdict({'["en"]': {"names": ["item-list:meeting.1"]}}) is False


def test_every_keyed_refused_class_has_a_reader_or_is_a_known_gap(manifest):
    """A REFUSED entry that names keys and a value class needs a reader of that class, or every use of its keys is
    undecided: each such entry (but one refused only because HQ's build refuses its state, which is the bar's) has a
    reader in the registry or is a known gap, and a known gap that has a reader, or names no key, leaves the list."""
    entries = {entry.id: entry for held in manifest.entries.values() for entry in held}
    unread = {
        entry_id
        for entry_id, entry in entries.items()
        if entry.disposition == "REFUSED"
        and entry.value_class is not None
        and not entry.refused_by_hq_build()
        and entry_id not in classes.VALUE_CLASSES
    }
    assert sorted(unread - KNOWN_GAPS) == []
    assert sorted(KNOWN_GAPS - unread) == []


def test_the_undeclared_keys_the_catch_alls_leave_are_the_ones_the_rows_name(manifest):
    """The REFUSED catch-alls for keys a class does not declare refuse every name but the ones the inventory's other
    rows name for that class (``ROW_UNDECLARED_KEYS``): for each class a catch-all names, the map holds exactly the
    names the items of the allowing entries naming ``schema:<Class>.<undeclared>`` spell (each backticked, a
    ``<Class>.`` before it aside), so a row added or renamed fails here rather than its key staying refused. A row
    that also names a declared key of the class holds the object whole by where it sits (a menu's ``ref_details``),
    not keys by name, and spells none."""
    import json
    import re

    catch_alls = {
        entry_id for entry_id, reader in classes.VALUE_CLASSES.items() if reader is classes.undeclared_key_no_row_names
    }
    named, held = {}, {}
    for path in sorted((manifest_usage.SURFACE_DIR / "entries").glob("*.json")):
        if path.name == "gates.json":
            continue
        for entry in json.loads(path.read_text(encoding="utf-8")):
            for key in entry.get("surfaceKeys") or ():
                if not (key.startswith("schema:") and key.endswith(classes.UNDECLARED)):
                    continue
                cls = key[len("schema:") : -len(classes.UNDECLARED)]
                whole = any(other.startswith(f"schema:{cls}.") and other != key for other in entry["surfaceKeys"])
                if entry["id"] in catch_alls:
                    named.setdefault(cls, set())
                elif entry["disposition"] != "REFUSED" and not whole:
                    spelled = {name.split(".")[-1] for name in re.findall(r"`([^`]+)`", entry["item"])}
                    held.setdefault(cls, set()).update(spelled)
    assert set(classes.ROW_UNDECLARED_KEYS) == set(named)
    assert {cls: set(names) for cls, names in classes.ROW_UNDECLARED_KEYS.items()} == {
        cls: held.get(cls, set()) for cls in named
    }


def test_the_observation_reads_a_call_after_a_comma_and_vellums_hashtags(hq):
    """The observation reads an expression's structure with eulxml's grammar and XPath's own rule for a name after a
    comma, which eulxml's lexer leaves out (it refuses ``if(c, concat(a, b), '')``, which Core reads), so a text
    eulxml reads is read alike and one it refuses only there is read; a required condition is read with Vellum's
    hashtag production, as js-xpath allows it (an operand, with no step or predicate after it), and a plain
    expression never with it."""
    from eulxml.xpath import parse

    text = "if(/data/c, concat(/data/a, 'b'), '')"
    with pytest.raises(RuntimeError):
        parse(text)
    parse("thisisdumb")  # eulxml's parser after an error
    tree = observed_manifest.expression_tree(text)
    assert tree[:2] == ["call", "if"] and tree[2][1][:2] == ["call", "concat"]
    for read in ("/data/a/../b", "count(instance('x')/a[@b = 1]) > 0", "a div b * -c", "x and not(y or z)"):
        assert observed_manifest.expression_tree(read) == observed_manifest._tree(parse(read))
    assert observed_manifest.hashtag_tree("#form/a = 'x'") == ["binary", "=", ["hashtag", "#form/a"], ["text", "x"]]
    assert observed_manifest.hashtag_tree("count(#case/p) > 0")[2][2] == [["hashtag", "#case/p"]]
    assert observed_manifest.hashtag_tree("#form/a[1]") is None
    assert observed_manifest.hashtag_tree("#form/a/@b") is None
    assert observed_manifest.expression_tree("#form/a = 'x'") is None


@pytest.mark.parametrize("ref", [None, "/data/place"])
def test_the_pollsensor_hqs_build_writes_is_held_in_a_local_archive_and_refused_in_a_source(manifest, ref):
    """The ``pollsensor`` HQ's build writes (bare, and capturing the location) is a held use of a local archive:
    every key it uses stands held there (``questions/hq-generated-pollsensor``), and each of the four setvalue
    readers answers False for the event it carries, which no setvalue carries. In a form's source the refused
    entry's two keys rest on ``questions/authored-orx-pollsensor``, and the element's other keys are held."""
    xml = _pollsensor_form(ref)
    refused_keys = {"jr-action:pollsensor", "jr-extension:PollSensorExtensionParser"}
    for artifact in ("local.ccz/form:0.0", "form:0.0"):
        found = manifest_usage.Uses()
        manifest_usage.xform_uses(xml, manifest, artifact, found)
        uses = [use for use in found.uses if "pollsensor" in use.where]
        keys = {use.key for use in uses}
        assert refused_keys <= keys and "xform:pollsensor@event" in keys, keys
        assert ("xform:pollsensor@ref" in keys) is (ref is not None)
        for use in uses:
            kind, held = manifest_usage.standing(manifest, use)
            source = artifact == "form:0.0" and use.key in refused_keys
            assert kind == (manifest_usage.REFUSED if source else manifest_usage.HELD), (artifact, use.key, kind)
            if source:
                assert "questions/authored-orx-pollsensor" in [entry.id for entry in held]
            if use.key == "jr-event:xforms-ready":
                for reader in (
                    classes.default_event_mismatching_placement,
                    classes.form_level_setvalue,
                    classes.savetocase_blank_create_id,
                    classes.second_default,
                ):
                    assert reader(use, manifest) is False, (reader.__name__, use.where)

@pytest.mark.parametrize(("layout", "stored", "held"), [
    ("manual", "'Old address'", True),
    ("manual", "concat('Old ', 'address')", True),
    ("manual", "concat('Old ', instance('commcaresession')/session/context/username)", True),
    ("manual", "concat('Old ', instance('commcaresession')/session/context/userid)", True),
    ("manual", "concat('Old ', instance('commcaresession')/session/context/deviceid)", True),
    ("manual", "concat('Old ', instance('commcaresession')/session/context/appversion)", True),
    ("manual", "concat('Old ', instance('commcaresession')/session/context/drift)", True),
    ("manual", "concat('Old ', instance('commcaresession')/session/context/applanguage)", False),
    ("linked", "concat('Old ', 'address')", True),
    ("automatic", "concat('Old ', 'address')", True),
    ("manual", "''", False),
    ("manual", '"Old address"', False),
    ("linked", "'Old address'", True),
    ("bare-topic", "'Old address'", True),
    ("excluded", "'Old address'", True),
    ("automatic", "'Old address'", True),
    ("inline", "'Old address'", True),
    ("clear", "'Old address'", True),
    ("grouped", "'Old address'", True),
])
def test_retained_default_spellings_have_their_own_claim_across_search_layouts(manifest, layout, stored, held):
    from proof.checks import parity

    picker = _prompt("village", appearance="address", default_value=stored)
    neighbor = _prompt("name")
    config = {"auto_launch": True}
    if layout == "linked":
        neighbor["receiver_expression"] = "village-city"
    if layout == "bare-topic":
        neighbor["receiver_expression"] = "village"
    if layout == "excluded":
        picker["exclude"] = True
    if layout == "automatic":
        config["default_search"] = True
    if layout == "inline":
        config["inline_search"] = True
    if layout == "clear":
        config["search_on_clear"] = True
    if layout == "grouped":
        picker["group_key"] = "location"
    base = _app([_search_module(properties=[_prompt("village"), neighbor], **config)])
    saved = _app([_search_module(properties=[picker, neighbor], **config)])
    pointer = "/modules/0/search_config/properties/0/default_value"
    decided = parity.added_uses(base, saved, entries=(parity.ADDRESS_SAVED_TEXT,))
    claims = [one.use.where for one in decided if any(entry.id == parity.ADDRESS_SAVED_TEXT for entry in one.entries)]
    assert claims == ([pointer] if held else [])
