"""Evaluate reports what Core computes for a form or a case list, with given session and case data.

An intent check asks Core a question whose answer is fixed by hand from what
a document authors (a constraint's verdict for an answer, a list's order), so
evaluate must report Core's own answer: constraint verdicts from
FormEntryController, expression values from Core's XPath engine over the
runtime's instances, and rows in the order Core's case list gives them.

An expression Core cannot evaluate is reported as the exception it raised,
with where Core constructed it (``FormRun.java::site``), which the trace
comparison names a failure by (``proof.checks.compare.trace.exception_cause``).

The plausible failures: verdicts that do not follow the form's constraint,
instances that are not the session's and the restore's, a clock the request
did not set (in a form or in a case list's text), a row order that does not
follow the case list's sort, a several-case selection the form cannot read, a
label that is not the request's locale's, and a site that merges two of Core's
templates or splits one. Where a test needs a known constraint or sort, it authors that
itself, so the expected answer follows from the test's own input rather than
from reading XPath out of a fixture.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Callable
from pathlib import Path

import pytest
from lxml import etree

from proof.core.artifacts import (
    BASIC_APP,
    BASIC_RESTORE,
    archive_variant,
    core_site,
    form_xmlns,
    read_archive_entry,
)
from proof.core.client import CoreRunnerError

CASE_XMLNS = "http://commcarehq.org/case/transaction/v2"
CONSTRAINTS_FORM = "modules-1/forms-0.xml"
# Core's Calendar.DAY_OF_WEEK (Sunday 1) for the two clocks the time tests set.
CLOCKS = {"2026-01-15T10:30:00.000Z": "5", "2030-06-01T08:05:00.000Z": "7"}


def restore64(restore: bytes = BASIC_RESTORE.read_bytes()) -> str:
    return base64.b64encode(restore).decode("ascii")


def number_form(constraint: str) -> bytes:
    """A form with one required integer question under the given constraint."""
    return (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"'
        ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
        "<h:head><h:title>Numbers</h:title><model>"
        '<instance><data xmlns="http://example.org/numbers"><n/></data></instance>'
        f'<bind nodeset="/data/n" type="xsd:int" required="true()" constraint="{constraint}"/>'
        '</model></h:head><h:body><input ref="/data/n"><label>A number</label></input></h:body></h:html>'
    ).encode()


def test_constraint_verdicts_follow_the_forms_constraint(core_runner):
    """The same values under two constraints: each verdict follows the constraint the form holds."""
    values = ("25", "7", "9000", "")
    verdicts = {}
    for constraint in (". &gt; 20 and . &lt; 8000", ". &lt; 20"):
        result = core_runner.evaluate(
            restoreBase64=restore64(),
            formBase64=base64.b64encode(number_form(constraint)).decode(),
            constraintChecks=[{"path": "/data/n", "value": value} for value in values],
        )
        verdicts[constraint] = [check["result"] for check in result["constraints"]]
    assert verdicts == {
        ". &gt; 20 and . &lt; 8000": ["ok", "constraint", "constraint", "required"],
        ". &lt; 20": ["constraint", "ok", "constraint", "required"],
    }


# Expressions Core raises for, each with where Core's source constructs the exception: the file under its
# src/main/java, the method, and the text on that line alone. One template with two sets of values
# (XPathSelectedAtFunc.selectedAt), two templates of one exception class in one method (two of FunctionUtils.toDate's
# three), and two NumberFormatExceptions the Java platform constructs (Integer.parseInt), one for each line of Core's
# DateUtils.parseTimeAndStore that calls it on a time zone it cannot read.
FAILING = {
    "selected-at('a b', 5)": ("org/javarosa/xpath/expr/XPathSelectedAtFunc.java", "selectedAt", "select element"),
    "selected-at('a b c d', 9)": ("org/javarosa/xpath/expr/XPathSelectedAtFunc.java", "selectedAt", "select element"),
    "date('abc')": ("org/javarosa/xpath/expr/FunctionUtils.java", "toDate", '"converting string "'),
    "date(100000000000000000000)": ("org/javarosa/xpath/expr/FunctionUtils.java", "toDate", "out-of-range value"),
    "date('2020-01-01T10:00+ab')": (
        "org/javarosa/core/model/utils/DateUtils.java",
        "parseTimeAndStore",
        "Integer.parseInt(hours)",
    ),
    "date('2020-01-01T10:00+01:xy')": (
        "org/javarosa/core/model/utils/DateUtils.java",
        "parseTimeAndStore",
        "Integer.parseInt(tzPieces[1])",
    ),
}


def test_a_failure_is_recorded_where_core_constructed_it(core_runner):
    """Each failure names the line of Core's that constructed it, whatever values its message carries: one template
    is one site, two templates in one method are two, and an exception the Java platform constructs is named by the
    line of Core's that called the platform, so two such lines are two sites. The same request twice records the
    same."""
    request = {
        "restoreBase64": restore64(),
        "formBase64": base64.b64encode(number_form("true()")).decode(),
        "expressions": list(FAILING),
    }
    first, second = (core_runner.evaluate(**request)["values"] for _ in range(2))
    assert first == second
    sites = {value["expression"]: value["error"]["site"] for value in first}
    assert sites == {expression: core_site(*where) for expression, where in FAILING.items()}
    assert len(set(sites.values())) == 5


def test_distance_order_needs_coordinates_only_for_a_nonblank_result(core_runner):
    """HQ's Distance.SORT_XPATH_FUNCTION with a known worker position in place of here()."""
    def order(text):
        return f"if('{text}' = '', 2147483647, round(distance('{text}', '1 2')))"

    blank, point, label = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=[order(""), order("1 2"), order("pending")],
    )["values"]
    assert blank["value"] == "2147483647"
    assert point["value"] == "0"
    assert label["error"]["site"] == core_site(
        "org/javarosa/core/model/data/GeoPointData.java", "cast", "Fewer than two coordinates provided",
    )


def test_calculated_text_uses_core_offsets_strings_and_sequence_order(core_runner):
    text = {
        "string-length('A😀B')": "4",
        "string-length(substr('A😀B', 1, 2))": "1",
        "concat(substr('A😀B', 1, 2), substr('A😀B', 2, 3))": "😀",
        "substr('A😀B', -3, -1)": "😀",
        "substr('abc', 0, 4)": "",
        "substr('abcd', 2.9, 3.9)": "c",
        "substr('abc', 'bad', 2)": "ab",
        "substring-before('east/east/west', '/')": "east",
        "substring-after('east/east/west', '/')": "east/west",
        "substring-after('east', 'absent')": "east",
        "translate('aaa', 'aa', 'b')": "",
        "translate('abc', 'aac', 'pqr')": "pbr",
        "upper-case('straße')": "STRASSE",
        "lower-case('ΟΣ')": "ος",
        "sort('😀 A ')": "A 😀 ",
        "sort('b a b', false())": "b b a",
        "selected-at('a  b', 1)": "b",
        "count-selected('a  b')": "2",
        "count-selected(' a  b  ')": "3",
        "count-selected('    ')": "0",
        "selected-at(' a  b  ', 0)": "",
        "selected-at(' a  b  ', 2.9)": "b",
        "is-selected('AB B', 'A')": "false",
        "sort-by('b a c', '1 1 0')": "c a b",
        "sort-by('b a c b', '1 1 0 1', false())": "b b a c",
        "join-chunked('/', -2, '😀A', 'B')": "😀/AB",
        "join-chunked('/', 0, '', 'A')": "A",
        "boolean('false')": "true",
        "boolean('')": "false",
        "boolean(0.0000000000001)": "false",
        "boolean(-0.00000000001)": "true",
        "boolean-from-string('TRUE')": "true",
        "boolean-from-string('  true ')": "false",
        "boolean-from-string(1)": "true",
        "contains('A😀B', substr('A😀B', 1, 2))": "true",
        "contains('aĀa', '愁')": "false",
        "ends-with('A😀B', '😀B')": "true",
        "ends-with('a', 'aa')": "false",
        "ends-with('', '')": "true",
        "checklist(0, 0)": "true",
        "checklist(1.9, 1.9, 'false', 0, 0.0000000000001, '')": "true",
        "checklist(-2, -1, 19, 20)": "true",
        "checklist(0, 'bad', 'yes')": "false",
        "weighted-checklist(-2, -2, true(), -2, false(), 'bad')": "true",
        "weighted-checklist(0, 3, true(), 'bad')": "false",
        "weighted-checklist(1, 1, 1, 10000000000000000, 1, -10000000000000000, 1, 1)": "true",
        "checksum('verhoeff', '')": "0",
        "checksum('verhoeff', '41310785898')": "4",
        "checksum('verhoeff', '٤١٣1０7٨5٨9٨')": "4",
        "checksum('verhoeff', 236)": "3",
        "checksum(concat('ver', 'hoeff'), '７')": "0",
        "id-compress(0, 'CD', 'AB', 'ABCDE', 1)": "AA",
        "id-compress(9, 'CD', 'AB', 'ABCDE', 1)": "BE",
        "id-compress(10.9, 'CD', 'AB', 'ABCDE', 1.9)": "DAA",
        "id-compress(0, 'CD', 'A', '', 0)": "A",
        "string-length(id-compress(1, '😀', 'A', '', 0))": "2",
        "string-length(id-compress(1, 'CD', 'A', '01', 63))": "64",
        "index-of('a b a', 'a')": "0",
        "index-of('a b a', 'c')": "",
        "index-of(' a  b a ', '')": "0",
        "number(index-of('b a', 'missing'))": "NaN",
        "join('/')": "",
        "join('/', 'b  a ')": "b  a ",
        "join('/', distinct-values(' b  a b '))": "/b/a",
        "index-of(distinct-values('b  a b c'), 'c')": "2",
    }
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=list(text),
    )
    observed = {row["expression"]: row.get("value", row.get("error")) for row in result["values"]}
    assert observed == text


def test_json_property_uses_object_string_values_and_permissive_syntax(core_runner):
    def xpath_text(value: str) -> str:
        if "'" not in value:
            return "'" + value + "'"
        parts = value.split("'")
        quote = '"' + "'" + '"'
        return "concat(" + (", " + quote + ", ").join(f"'{part}'" for part in parts) + ")"

    vectors = [
        ('{"value":"Ada","nested":[{},null]}', "value", "Ada"),
        ("{name:Ada;number:1,} trailing", "name", "Ada"),
        (r"{name:'Ada\'s case',arr:[ , 1]}", "name", "Ada's case"),
        ("{name:'Ada',arr:[1,,2]}", "name", ""),
        ("{name:'Ada',embedded:{other:1,other:2}}", "name", ""),
        ("{name:'Ada',name:0}", "name", ""),
        ("{true:'yes'}", "true", "yes"),
        ("{value:FALSE}", "value", ""),
        ("{value:null}", "value", ""),
        ("{value:01}", "value", "01"),
        ("{value:01.0}", "value", ""),
        ("{value:1.0f}", "value", ""),
        ("{value:1e9999}", "value", ""),
        ("{9223372036854775807:'long'}", "9223372036854775807", "long"),
        ("{-.5:'decimal',-0.00:'zero'}", "-0.5", "decimal"),
        ("{-0.00:'zero'}", "-0.0", "zero"),
        ("{1e2:'exponent'}", "1E+2", "exponent"),
        ("{0x1.0p2:'hex'}", "4.0", "hex"),
        (r"{name:'\uD83D\uDE00'}", "name", "😀"),
        (r"{name:'\uD83D'}", "name", "1"),
        (r"{name:'\u0000'}", "name", "1"),
        (r"{\uD83D:'bad'}", "name", ""),
        ("['outside']", "0", ""),
    ]
    expressions = {}
    for source, key, value in vectors:
        call = f"json-property({xpath_text(source)}, {xpath_text(key)})"
        if source.endswith((r"uD83D'}", r"u0000'}")):
            call = f"string-length({call})"
        expressions[call] = value
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=list(expressions),
    )
    assert {row["expression"]: row.get("value", row.get("error")) for row in result["values"]} == expressions


def test_checksum_rejects_an_unknown_algorithm_and_non_decimal_utf16_units(core_runner):
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=["checksum('Verhoeff', '236')", "checksum('verhoeff', '𝟚36')", "checksum('verhoeff', 66671496237)"],
    )
    assert [row["error"]["class"] for row in result["values"]] == [
        "org.javarosa.xpath.XPathUnsupportedException",
    ] * 3


def test_a_weighted_checklist_with_no_factors_fails_when_core_evaluates_it(core_runner):
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=["weighted-checklist(-1, -1)"],
    )
    row, = result["values"]
    assert row["error"]["class"] == "java.lang.RuntimeException"
    assert row["error"]["site"] == core_site(
        "org/javarosa/xpath/expr/FunctionUtils.java", "subsetArgList", 'throw new RuntimeException("error in subsetting arglist")'
    )


def test_id_compression_reports_overlapping_alphabets_and_overflowing_divisors(core_runner):
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=["id-compress(0, 'AB', 'BC', '01', 1)", "id-compress(1, 'CD', 'A', '01', 64)"],
    )
    overlap, overflow = result["values"]
    assert overlap["error"]["class"] == "org.javarosa.xpath.XPathException"
    assert overflow["error"]["class"] == "java.lang.ArithmeticException"


def test_case_sequences_skip_missing_children_and_keep_held_classes(core_runner):
    restore = etree.fromstring(with_cases_named(["2", "10", "4"]))
    for case in tuple(restore.iter(f"{{{CASE_XMLNS}}}case")):
        if not case.attrib["case_id"].startswith("ordered-"):
            case.getparent().remove(case)
            continue
        name = case.findtext(f".//{{{CASE_XMLNS}}}case_name")
        if name != "10":
            update = etree.SubElement(case, f"{{{CASE_XMLNS}}}update")
            etree.SubElement(update, f"{{{CASE_XMLNS}}}marker").text = "aa bb" if name == "2" else "last"
            etree.SubElement(update, f"{{{CASE_XMLNS}}}weight").text = "-2" if name == "2" else "3"
    model = number_form("true()").replace(
        b"</instance>", b'</instance><instance id="casedb" src="jr://instance/casedb"/>', 1,
    )
    cases = "instance('casedb')/casedb/case[@case_type='coverage_basic']"
    expressions = {
        f"join('/', {cases}/marker)": "aa bb/last",
        f"index-of({cases}/marker, 'aa')": "",
        f"index-of({cases}/marker, '')": "",
        f"index-of({cases}/date_opened, string({cases}[1]/date_opened))": "",
        f"index-of(distinct-values({cases}/date_opened), string({cases}[1]/date_opened))": "0",
        f"checklist(2, 2, {cases}/marker)": "true",
        f"checklist(0, 0, {cases}/absent)": "true",
        f"weighted-checklist(1, 1, {cases}/marker, {cases}/weight)": "true",
        f"weighted-checklist(5, 5, {cases}[1]/marker, 5)": "true",
        f"weighted-checklist(0, 0, {cases}/absent, {cases}/absent)": "true",
    }
    result = core_runner.evaluate(
        restoreBase64=restore64(etree.tostring(restore)),
        formBase64=base64.b64encode(model).decode(),
        expressions=[*expressions,
                     f"weighted-checklist(0, 0, {cases}/marker, {cases}/case_name)",
                     f"weighted-checklist(5, 5, {cases}/marker, 5)"],
    )
    *successful, mismatch, nonscalar = result["values"]
    observed = {row["expression"]: row.get("value", row.get("error")) for row in successful}
    assert observed == expressions
    assert mismatch["error"]["class"] == "org.javarosa.xpath.XPathTypeMismatchException"
    assert nonscalar["error"]["site"] == core_site(
        "org/javarosa/xpath/XPathNodeset.java", "unpack", "Refine path expression to match only one node."
    )


def test_position_requires_a_nodeset_when_a_candidate_is_evaluated(core_runner):
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=[
            "count(/data/n[position(3) < 3])",
            "count(/data/missing[position(3) < 3])",
            "count(/data/n[1])",
            "count(/data/n[position() < 3])",
        ],
    )
    invalid, empty, number, row_position = result["values"]
    assert invalid["error"]["class"] == "java.lang.ClassCastException"
    assert invalid["error"]["site"] == core_site(
        "org/javarosa/xpath/expr/XPathPositionFunc.java", "evalBody", "(XPathNodeset)evaluatedArgs[0]"
    )
    assert [x["value"] for x in (empty, number, row_position)] == ["0", "1", "1"]


def test_expressions_read_the_sessions_and_the_restores_data(core_runner, basic_app):
    restore = etree.fromstring(BASIC_RESTORE.read_bytes())
    case = next(
        block
        for block in restore.iter(f"{{{CASE_XMLNS}}}case")
        if block.find(f"{{{CASE_XMLNS}}}create/{{{CASE_XMLNS}}}case_type").text == "coverage_basic"
    )
    name = case.find(f"{{{CASE_XMLNS}}}create/{{{CASE_XMLNS}}}case_name").text
    form = read_archive_entry(BASIC_APP, "modules-2/forms-1.xml")
    result = core_runner.evaluate(
        app=basic_app,
        xmlns=form_xmlns(form),
        restoreBase64=restore64(),
        session={"command": "m2-f1", "data": {"case_id": case.get("case_id")}},
        expressions=[
            "instance('commcaresession')/session/data/case_id",
            "instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]/case_name",
            "count(instance('casedb')/casedb/case)",
        ],
        instances=["commcaresession"],
    )
    values = [value["value"] for value in result["values"]]
    assert values == [case.get("case_id"), name, str(len(list(restore.iter(f"{{{CASE_XMLNS}}}case"))))]
    session = etree.fromstring(result["instance"]["commcaresession"].encode())
    assert session.findtext("data/case_id") == case.get("case_id")


def test_date_reads_case_text_with_cores_calendar_and_lexical_rules(core_runner, basic_app):
    restore = etree.fromstring(BASIC_RESTORE.read_bytes())
    case = next(
        block
        for block in restore.iter(f"{{{CASE_XMLNS}}}case")
        if block.find(f"{{{CASE_XMLNS}}}create/{{{CASE_XMLNS}}}case_type").text == "coverage_basic"
    )
    values = (
        ("2024-01-02T01:00:00Z", "2024-01-02"),
        ("2024-01-02T23:45:00-11:00", "2024-01-02"),
        ("٢٠٢٤-٠٢-٢٩T7:8:9.25suffix", "2024-02-29"),
        ("1582-10-08", "1582-10-18"),
        ("", ""),
        ("tomorrow", None),
        ("2023-02-29", None),
        ("2024-01-02T", None),
        ("2024-01-02T25:00Z", None),
        ("2024-01-02T01:00:١", None),
        ("2024-01-02T01:00:59.999999999999999", None),
    )
    update = etree.SubElement(case, f"{{{CASE_XMLNS}}}update")
    for index, (value, _) in enumerate(values):
        etree.SubElement(update, f"{{{CASE_XMLNS}}}recorded_{index}").text = value
    form = read_archive_entry(BASIC_APP, "modules-2/forms-1.xml")
    leaf = "instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]"
    result = core_runner.evaluate(
        app=basic_app,
        xmlns=form_xmlns(form),
        restoreBase64=restore64(etree.tostring(restore)),
        session={"command": "m2-f1", "data": {"case_id": case.get("case_id")}},
        expressions=[f"string(date({leaf}/recorded_{i}))" for i in range(len(values))],
    )
    for (authored, expected), observed in zip(values, result["values"], strict=True):
        if expected is None:
            assert "error" in observed, (authored, observed)
        else:
            assert observed["value"] == expected, (authored, observed)


@pytest.mark.parametrize(("zone", "values"), [
    ("America/Los_Angeles", (("2024-01-02T01:00:00Z", "2024-01-02 17:00"),)),
    ("Pacific/Apia", (
        ("2011-12-30", "2011-12-31 00:00"),
        ("2011-12-30T12:00:00", "2011-12-31 12:00"),
    )),
])
def test_date_formats_retained_clock_and_resolves_a_skipped_day(core_runner, monkeypatch, zone, values):
    from proof.core import client

    options = tuple(
        option for option in client.JVM_OPTIONS if not option.startswith("-Duser.timezone=")
    )
    monkeypatch.setattr(client, "JVM_OPTIONS", (*options, f"-Duser.timezone={zone}"))
    with client.CoreRunner(classes=core_runner.classes_dir) as zoned:
        result = zoned.evaluate(
            restoreBase64=restore64(),
            formBase64=base64.b64encode(number_form("true()")).decode(),
            expressions=[f"format-date(date('{value}'), '%Y-%m-%d %H:%M')" for value, _ in values],
        )
    assert [row["value"] for row in result["values"]] == [expected for _, expected in values]


def test_retained_clock_rounds_seconds_before_truncating_milliseconds(core_runner):
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(number_form("true()")).decode(),
        expressions=[
            "format-date(date('2024-01-02T01:00:00.00099999999999999999'), '%3')",
            "format-date(date('2024-01-02T01:00:00.00099999999999999'), '%3')",
        ],
    )
    assert [row["value"] for row in result["values"]] == ["001", "000"]


def test_values_are_cores_comparisons(core_runner, basic_app):
    """Core compares by number, so two times as text are not ordered (defect 6's Core symptom), while 2 < 10."""
    form = read_archive_entry(BASIC_APP, CONSTRAINTS_FORM)
    result = core_runner.evaluate(
        app=basic_app,
        xmlns=form_xmlns(form),
        restoreBase64=restore64(),
        expressions=["'14:30' < '15:00'", "'2' < '10'", "2 < 10"],
    )
    assert [(value["type"], value["value"]) for value in result["values"]] == [
        ("boolean", "false"),
        ("boolean", "true"),
        ("boolean", "true"),
    ]


FORM_COMPARISONS = Path(__file__).parent / "form-comparisons.json"
XSD_TYPES = {"date": "xsd:date", "datetime": "xsd:dateTime", "time": "xsd:time", "int": "xsd:int", "text": "xsd:string"}


def test_form_comparisons_are_cores_own(core_runner):
    """Each comparison of ``form-comparisons.json`` over typed answers gives Core's own value: an equality of a
    date with a date and time compares their ISO days, a yes or no against text or a date turns the other side into
    one (``XPathEqExpr.testEquality``, ``FunctionUtils.toBoolean``), and an ordering of a date and time against a
    date, a number, a date's text or other text compares day numbers or NaN (``XPathCmpExpr.evalRaw``,
    ``FunctionUtils.toNumeric``). Nova reads each of these as the comparison Core runs and Preview is held to the
    same values (``coreComparison.readBack.test.ts``). The plausible failure is a value that follows Nova's typed
    comparison of moments instead: ``/data/dob + 1 >= /data/seen`` is true here only by day numbers, and false if the
    date and time were ordered by its instant. Clocks and timestamps held as text compare as NaN, and a quoted
    timestamp never equals a day, even if it spells midnight on that same date. The refused controls put a clock
    on one side of an ordering, including a conditional branch that gives a clock."""
    spec = json.loads(FORM_COMPARISONS.read_text())
    answers = spec["answers"]
    nodes = "".join(f"<{name}/>" for name in answers)
    binds = "".join(
        f'<bind nodeset="/data/{name}" type="{XSD_TYPES[answer["type"]]}"/>' for name, answer in answers.items()
    )
    seeds = "".join(
        f"<setvalue event=\"xforms-ready\" ref=\"/data/{name}\" value=\"'{answer['value']}'\"/>"
        for name, answer in answers.items()
        if "value" in answer
    )
    form = (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"'
        ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
        "<h:head><h:title>Comparisons</h:title><model>"
        f'<instance><data xmlns="http://example.org/comparisons">{nodes}</data></instance>'
        f"{binds}{seeds}"
        "</model></h:head><h:body/></h:html>"
    ).encode()
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(form).decode(),
        expressions=[vector["source"] for vector in spec["vectors"] + spec["refused"]],
    )
    assert [(vector["source"], value["type"], value["value"]) for vector, value in zip(
        spec["vectors"] + spec["refused"], result["values"], strict=True
    )] == [(vector["source"], "boolean", vector["core"]) for vector in spec["vectors"] + spec["refused"]]
    # The typed answers are the ones the expressions read, as Core holds them.
    seeded = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(form).decode(),
        expressions=["string(/data/dob)", "string(/data/seen)", "string(/data/age + 1)", "string(/data/hour)"],
    )
    assert [value["value"] for value in seeded["values"]] == ["2024-01-01", "2024-01-02", "6", "14:30:00.000"]


def test_selected_looks_for_the_trimmed_key_between_single_spaces(core_runner, basic_app):
    """Core trims the key and looks for it, between spaces, in the value padded with spaces
    (XPathSelectedFunc.multiSelected): a run of two words matches itself, while two spaces or a tab between the
    value's words does not separate them."""
    form = read_archive_entry(BASIC_APP, CONSTRAINTS_FORM)
    result = core_runner.evaluate(
        app=basic_app,
        xmlns=form_xmlns(form),
        restoreBase64=restore64(),
        expressions=[
            "selected('a b', ' a ')",
            "selected('a b', 'a b')",
            "selected('a  b', 'a b')",
            "selected('a\tb', 'b')",
        ],
    )
    assert [(value["type"], value["value"]) for value in result["values"]] == [
        ("boolean", "true"),
        ("boolean", "true"),
        ("boolean", "false"),
        ("boolean", "false"),
    ]


def test_a_later_load_time_value_reads_a_default_its_calculate_replaces(core_runner):
    """A hidden value with the default 'D' and the calculate 'C' ends as C, and a second value whose own default
    reads the first, seeded after it, holds D: the calculate runs after the load-time seeds."""
    form = (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml">'
        "<h:head><h:title>Seeds</h:title><model>"
        '<instance><data xmlns="http://example.org/seeds"><first/><second/></data></instance>'
        '<bind nodeset="/data/first" calculate="\'C\'"/>'
        '<bind nodeset="/data/second"/>'
        '<setvalue event="xforms-ready" ref="/data/first" value="\'D\'"/>'
        '<setvalue event="xforms-ready" ref="/data/second" value="/data/first"/>'
        "</model></h:head><h:body/></h:html>"
    ).encode()
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(form).decode(),
        expressions=["/data/first", "/data/second"],
    )
    assert [value["value"] for value in result["values"]] == ["C", "D"]


@pytest.mark.parametrize(
    ("assignments", "expected"),
    [
        (("captured",), ""),
        (("captured", "stage"), ""),
        (("stage", "captured"), "blue"),
        (("stage", "captured", "relay"), "blue"),
        (("stage", "relay", "captured"), "7"),
    ],
)
def test_starting_answer_captures_the_relay_at_its_own_assignment(core_runner, assignments, expected):
    """Setting stage triggers the relay before the next ready action. The relay's own starting
    answer can overwrite that temporary result. Looking only at its final 7 would miss a form
    that cannot open when a case property's integer bind receives the temporary text."""
    starts = {"stage": "'blue'", "relay": "7", "captured": "current()/../relay"}
    actions = "".join(
        f'<setvalue event="xforms-ready" ref="/data/{name}" value="{starts[name]}"/>' for name in assignments
    )

    def open_form(bind):
        form = (
            '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"'
            ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
            "<h:head><h:title>Opening values</h:title><model>"
            '<instance><data xmlns="http://example.org/opening"><stage/><relay/><captured/></data></instance>'
            '<bind nodeset="/data/stage" type="xsd:string" calculate="7"/>'
            '<bind nodeset="/data/relay" type="xsd:string" calculate="/data/stage"/>'
            f'<bind nodeset="/data/captured" type="xsd:{bind}"/>'
            f"{actions}</model></h:head><h:body/></h:html>"
        ).encode()
        result = core_runner.evaluate(
            restoreBase64=restore64(),
            formBase64=base64.b64encode(form).decode(),
            expressions=["string(/data/stage)", "string(/data/relay)", "string(/data/captured)"],
        )
        return [value["value"] for value in result["values"]]

    assert open_form("string") == ["7", "7", expected]
    if expected == "blue":
        with pytest.raises(CoreRunnerError) as raised:
            open_form("int")
        message = raised.value.detail["message"]
        assert "captured" in message and "Invalid cast of data [blue] to type Integer" in message
    else:
        assert open_form("int") == ["7", "7", expected]


@pytest.mark.parametrize("bind", ["date", "dateTime"])
@pytest.mark.parametrize("via", ["direct", "text", "calculation"])
def test_opening_answer_casts_the_lookup_text_before_the_worker_can_answer(core_runner, bind, via):
    """SetValueAction sees the same spelling after an earlier Text answer."""
    source = "instance('visits')/visits/visit[1]/day"
    earlier = ""
    if via != "direct":
        earlier = f'<setvalue event="xforms-ready" ref="/data/note" value="{source}"/>'
        source = "/data/relay" if via == "calculation" else "/data/note"

    def opened(value):
        form = (
            '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"'
            ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
            "<h:head><h:title>Visit</h:title><model>"
            '<instance><data xmlns="http://example.org/visit"><note/><relay/><opened/></data></instance>'
            f'<instance id="visits"><visits><visit><day>{value}</day></visit></visits></instance>'
            '<bind nodeset="/data/note" type="xsd:string"/>'
            '<bind nodeset="/data/relay" calculate="/data/note"/>'
            f'<bind nodeset="/data/opened" type="xsd:{bind}"/>'
            f'{earlier}<setvalue event="xforms-ready" ref="/data/opened" value="{source}"/>'
            "</model></h:head><h:body/></h:html>"
        ).encode()
        result = core_runner.evaluate(
            restoreBase64=restore64(),
            formBase64=base64.b64encode(form).decode(),
            expressions=["format-date(coalesce(/data/opened, ''), '%Y-%m-%d %H:%M')"],
        )
        return result["values"][0]["value"]

    assert opened("2024-02-29") == "2024-02-29 00:00"
    clock = "2024-02-29T12:30:00Z"
    if bind == "dateTime":
        assert opened(clock) == "2024-02-29 12:30"
    invalid_clock = clock if bind == "date" else "2024-02-29T12:30.5"
    for invalid in ["later", "2026-02-30", invalid_clock]:
        with pytest.raises(CoreRunnerError) as raised:
            opened(invalid)
        message = raised.value.detail["message"]
        assert "opened" in message and f"Invalid cast of data [{invalid}]" in message


@pytest.mark.parametrize("stamp, clock", [
    ("2024-03-01T00:10:15+05:30", "2024-03-01 18:40"),
    ("2024-02-29T18:40:15Z", "2024-02-29 18:40"),
    ("2024-02-29T23:10:15-08:00", "2024-02-29 07:10"),
])
def test_opening_clock_projects_its_day_but_text_keeps_the_supplied_offset(core_runner, stamp, clock):
    """SetValueAction casts through DateUtils.parseTimeAndStore. The offset
    adjusts only the time, even across midnight. A text preload keeps its spelling."""
    restore = etree.fromstring(BASIC_RESTORE.read_bytes())
    case = next(restore.iter(f"{{{CASE_XMLNS}}}case"))
    update = etree.SubElement(case, f"{{{CASE_XMLNS}}}update")
    etree.SubElement(update, f"{{{CASE_XMLNS}}}prior_moment").text = stamp
    value = f"instance('casedb')/casedb/case[@case_id = '{case.get('case_id')}']/prior_moment"
    form = (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"'
        ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
        "<h:head><h:title>Preload</h:title><model>"
        f'<instance><data xmlns="http://example.org/preload"><prior>{stamp}</prior>'
        '<clock/><note/><copied/><update><last_modified/><case_id/></update></data></instance>'
        '<instance id="casedb" src="jr://instance/casedb"/>'
        '<bind nodeset="/data/clock" type="xsd:dateTime"/>'
        '<bind nodeset="/data/copied" type="xsd:dateTime"/>'
        '<bind nodeset="/data/note" type="xsd:string"/>'
        '<bind nodeset="/data/update/last_modified" calculate="/data/clock"/>'
        '<bind nodeset="/data/update/case_id" calculate="/data/note"/>'
        f'<setvalue event="xforms-ready" ref="/data/clock" value="{value}"/>'
        f'<setvalue event="xforms-ready" ref="/data/note" value="{value}"/>'
        '<setvalue event="xforms-ready" ref="/data/copied" value="/data/prior"/>'
        "</model></h:head><h:body/></h:html>"
    ).encode()
    result = core_runner.evaluate(
        restoreBase64=restore64(etree.tostring(restore)),
        formBase64=base64.b64encode(form).decode(),
        expressions=[
            "string(/data/update/last_modified)", "string(/data/update/case_id)",
            # expandDateSafe calls toDate on a nodeset, rounding the date to
            # midnight. coalesce unpacks the held Date before that check.
            "format-date(/data/clock, '%Y-%m-%d %H:%M')",
            "format-date(coalesce(/data/clock, ''), '%Y-%m-%d %H:%M')",
            "format-date(coalesce(/data/copied, ''), '%Y-%m-%d %H:%M')",
        ],
    )
    assert [value["value"] for value in result["values"]] == [clock[:10], stamp, clock[:10] + " 00:00", clock, clock]


@pytest.mark.parametrize("first, expected", [(True, "2"), (False, "")])
def test_starting_answer_can_follow_a_generated_count(core_runner, first, expected):
    """The generated repeat count relays the starting number to another
    calculation. A copy sees that chain only if the number was already set."""
    number = '<setvalue event="xforms-ready" ref="/data/n" value="1"/>'
    copy = '<setvalue event="xforms-ready" ref="/data/captured" value="/data/relay"/>'
    form = (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"'
        ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
        "<h:head><h:title>Count</h:title><model>"
        '<instance><data xmlns="http://example.org/count"><n/><rows_count/><relay/><captured/></data></instance>'
        '<bind nodeset="/data/n" type="xsd:int"/>'
        '<bind nodeset="/data/rows_count" type="xsd:int" calculate="/data/n + 1"/>'
        '<bind nodeset="/data/relay" calculate="/data/rows_count"/>'
        '<bind nodeset="/data/captured" type="xsd:int"/>'
        f"{number + copy if first else copy + number}</model></h:head><h:body/></h:html>"
    ).encode()
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(form).decode(),
        expressions=["string(/data/rows_count)", "string(/data/relay)", "string(/data/captured)"],
    )
    assert [value["value"] for value in result["values"]] == ["2", "2", expected]


SEVERAL_FORM = (
    '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml">'
    "<h:head><h:title>Chosen</h:title><model>"
    '<instance><data xmlns="http://example.org/chosen"><chosen/><each/></data></instance>'
    '<instance id="selected_cases" src="jr://instance/selected-entities/selected_cases"/>'
    '<bind nodeset="/data/chosen" calculate="count(instance(\'selected_cases\')/results/value)"/>'
    # Every value chosen, in the instance's order (``XPathJoinFunc`` joins a nodeset's values as it holds them). A
    # predicate cannot pick the last by counting the same nodes: inside it the context is the value being tested, and
    # ``TreeReference.contextualize`` gives the absolute path that position, so the count there is always 1.
    "<bind nodeset=\"/data/each\" calculate=\"join(' ', instance('selected_cases')/results/value)\"/>"
    "</model></h:head><h:body/></h:html>"
).encode()


def test_a_several_case_datum_serves_the_cases_chosen_together(core_runner):
    """A datum given a list is the cases a several-case list chose: the form's selected-entities instance holds
    each, in order, as Core's own list leaves them (``MultiSelectEntityScreen.updateDatum``). The plausible failure
    is a selection the form cannot read, which Core raises on as the form opens, as it does with none given."""
    chosen = {}
    for cases in (["household-one"], ["household-one", "household-two"]):
        result = core_runner.evaluate(
            restoreBase64=restore64(),
            formBase64=base64.b64encode(SEVERAL_FORM).decode(),
            session={"data": {"selected_cases": cases}},
            expressions=["/data/chosen", "/data/each"],
        )
        chosen[len(cases)] = [value["value"] for value in result["values"]]
    assert chosen == {1: ["1", "household-one"], 2: ["2", "household-one household-two"]}
    with pytest.raises(CoreRunnerError) as raised:
        core_runner.evaluate(
            restoreBase64=restore64(),
            formBase64=base64.b64encode(SEVERAL_FORM).decode(),
            expressions=["/data/chosen"],
        )
    assert "selected_cases" in str(raised.value.detail.get("message"))


def labelled_form(text_id: str) -> bytes:
    """A form whose one text question's label is under ``text_id`` in English and French."""
    return (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml"'
        ' xmlns:xsd="http://www.w3.org/2001/XMLSchema">'
        "<h:head><h:title>Labels</h:title><model>"
        '<instance><data xmlns="http://example.org/labels"><remark/></data></instance>'
        '<bind nodeset="/data/remark" type="xsd:string"/>'
        "<itext>"
        f'<translation lang="en" default=""><text id="{text_id}"><value>Remark</value></text></translation>'
        f'<translation lang="fr"><text id="{text_id}"><value>Remarque</value></text></translation>'
        "</itext>"
        f'</model></h:head><h:body><input ref="/data/remark"><label ref="jr:itext(\'{text_id}\')"/></input>'
        "</h:body></h:html>"
    ).encode()


def test_each_answer_and_check_reports_the_label_a_worker_reads_in_the_requests_locale(core_runner):
    """The label follows the request's locale and not the itext id the form keeps it under, so one expectation
    holds a form and a respelling of it whose ids differ. The plausible failures: the default language's text in
    every locale, or a label read from another question."""
    labels = {}
    for text_id in ("remark_text", "remark-label"):
        for locale in ("en", "fr"):
            result = core_runner.evaluate(
                restoreBase64=restore64(),
                formBase64=base64.b64encode(labelled_form(text_id)).decode(),
                locale=locale,
                answers=[{"path": "/data/remark", "value": "Dry season"}],
                constraintChecks=[{"path": "/data/remark", "value": "Dry season"}],
            )
            labels[(text_id, locale)] = (result["answers"][0]["label"], result["constraints"][0]["label"])
    assert labels == {
        ("remark_text", "en"): ("Remark", "Remark"),
        ("remark_text", "fr"): ("Remarque", "Remarque"),
        ("remark-label", "en"): ("Remark", "Remark"),
        ("remark-label", "fr"): ("Remarque", "Remarque"),
    }


def test_now_and_today_read_the_requests_clock(core_runner, basic_app):
    """The clock's own spellings are marked, and the marks name the clock each request set."""
    form = read_archive_entry(BASIC_APP, CONSTRAINTS_FORM)
    readings = []
    for clock in CLOCKS:
        result = core_runner.evaluate(
            app=basic_app,
            xmlns=form_xmlns(form),
            restoreBase64=restore64(),
            clock=clock,
            expressions=["format-date(now(), '%H:%M')", "format-date(today(), '%d/%m/%Y')", "today()"],
        )
        readings.append(([value["value"] for value in result["values"]], result["generated"]["clock"]))
    assert readings == [
        (
            ["10:30", "15/01/2026", "@clock:today"],
            {"@clock:now": "2026-01-15T10:30:00.000Z", "@clock:today": "2026-01-15"},
        ),
        (
            ["08:05", "01/06/2030", "@clock:today"],
            {"@clock:now": "2030-06-01T08:05:00.000Z", "@clock:today": "2030-06-01"},
        ),
    ]


def with_cases_named(names: list[str]) -> bytes:
    restore = etree.fromstring(BASIC_RESTORE.read_bytes())
    for index, name in enumerate(names):
        block = etree.SubElement(
            restore,
            f"{{{CASE_XMLNS}}}case",
            case_id=f"ordered-{index}",
            date_modified="2017-07-14T14:26:20.559000Z",
            user_id="7afceb0259b2866be17b3632392f8a4b",
        )
        create = etree.SubElement(block, f"{{{CASE_XMLNS}}}create")
        etree.SubElement(create, f"{{{CASE_XMLNS}}}case_type").text = "coverage_basic"
        etree.SubElement(create, f"{{{CASE_XMLNS}}}case_name").text = name
        etree.SubElement(create, f"{{{CASE_XMLNS}}}owner_id").text = "7afceb0259b2866be17b3632392f8a4b"
    return etree.tostring(restore)


def m2_list_variant(target: Path, edit: Callable[[list[etree._Element]], None]) -> Path:
    """basic.ccz with the fields of module m2's case list (its short detail) edited."""
    suite = etree.fromstring(read_archive_entry(BASIC_APP, "suite.xml"))
    detail = next(d for d in suite.iter("detail") if d.get("id") == "m2_case_short")
    edit(detail.findall("field"))
    return archive_variant(BASIC_APP, target, {"suite.xml": etree.tostring(suite)})


def m2_list(core_runner, archive: Path, restore: str, **request) -> dict:
    report = core_runner.admit(archive)
    assert report["admitted"], report["problems"]
    try:
        return core_runner.evaluate(
            app=report["app"], restoreBase64=restore, session={"command": "m2-f1"}, caseList={}, **request
        )["caseList"]
    finally:
        core_runner.release(report["app"])


def test_case_list_rows_come_in_the_order_the_lists_sort_gives(core_runner, tmp_path):
    """Case names sorted as strings put "10" before "2"; sorted as integers, "2" comes first."""

    def sorted_by_name(kind: str) -> Callable[[list[etree._Element]], None]:
        def edit(fields: list[etree._Element]) -> None:
            fields[0].find("template/text/xpath").set("function", "case_name")
            sort = fields[0].find("sort")
            sort.attrib.update({"type": kind, "order": "1", "direction": "ascending"})
            sort.find("text/xpath").set("function", "case_name")

        return edit

    restore = restore64(with_cases_named(["2", "10"]))
    orders = {}
    for kind in ("string", "int"):
        rows = m2_list(core_runner, m2_list_variant(tmp_path / f"{kind}-sort.ccz", sorted_by_name(kind)), restore)
        orders[kind] = [row["fields"][0] for row in rows["rows"] if row["fields"][0] in {"2", "10"}]
    assert orders == {"string": ["10", "2"], "int": ["2", "10"]}


def test_case_list_positions_belong_to_the_nodeset_before_detail_sort(core_runner, tmp_path):
    restore = etree.fromstring(with_cases_named(["2", "10", "4"]))
    for case in restore.iter(f"{{{CASE_XMLNS}}}case"):
        if not case.attrib["case_id"].startswith("ordered-"):
            case.getparent().remove(case)

    observed = {}
    for sort_type in ("string", "int"):
        for label, predicate in {
            "all": "true()",
            "position": "2",
            "fraction": "2.9",
            "float-division": "0.3 div 0.1",
            "string": "'2'",
            "cast": "double('2')",
            "position-call": "position()",
            "mixed": "if(case_name = '2', true(), 2)",
            "mixed-cond": "cond(case_name = '2', true(), 2)",
            "numeric-and": "2 and true()",
            "inner-position": "count(instance('casedb')/casedb/case[@case_type='coverage_basic'][position() = 2][case_name = '10'])",
            "later": "2][case_name = '4'",
            "earlier": "case_name = '4'][1",
        }.items():
            suite = etree.fromstring(read_archive_entry(BASIC_APP, "suite.xml"))
            entry, = suite.xpath("entry[command/@id='m2-f1']")
            datum, = entry.xpath("session/datum[@id='case_id']")
            datum.set("nodeset", f"{datum.get('nodeset')}[{predicate}]")
            field, = suite.xpath("detail[@id='m2_case_short']/field[1]")
            field.find("template/text/xpath").set("function", "case_name")
            sort = field.find("sort")
            sort.attrib.update({"type": sort_type, "order": "1", "direction": "ascending"})
            sort.find("text/xpath").set("function", "case_name")
            archive = archive_variant(BASIC_APP, tmp_path / f"{sort_type}-{label}.ccz", {"suite.xml": etree.tostring(suite)})
            rows = m2_list(core_runner, archive, restore64(etree.tostring(restore)))["rows"]
            observed[sort_type, label] = [row["fields"][0] for row in rows]

    assert observed["string", "all"] == ["10", "2", "4"]
    assert observed["int", "all"] == ["2", "4", "10"]
    for sort_type in ("string", "int"):
        assert observed[sort_type, "position"] == observed[sort_type, "fraction"] == observed[sort_type, "cast"] == ["10"]
        assert observed[sort_type, "float-division"] == ["10"]
        assert observed[sort_type, "position-call"] == observed[sort_type, "all"]
        assert observed[sort_type, "numeric-and"] == observed[sort_type, "all"]
        assert set(observed[sort_type, "mixed"]) == {"2", "10"}
        assert observed[sort_type, "mixed-cond"] == observed[sort_type, "mixed"]
        assert observed[sort_type, "inner-position"] == ["2"]
        assert observed[sort_type, "string"] == observed[sort_type, "later"] == []
        assert observed[sort_type, "earlier"] == ["4"]


def test_a_case_lists_text_reads_the_requests_clock(core_runner, tmp_path):
    """dow() in a case list's XPath text (Core's Text) reads the request's clock, not the wall clock."""

    def day_of_week(fields: list[etree._Element]) -> None:
        fields[-1].find("template/text/xpath").set("function", "dow()")

    variant = m2_list_variant(tmp_path / "dow.ccz", day_of_week)
    days = {}
    for clock in CLOCKS:
        rows = m2_list(core_runner, variant, restore64(), clock=clock)["rows"]
        assert rows
        days[clock] = {row["fields"][-1] for row in rows}
    assert days == {clock: {day} for clock, day in CLOCKS.items()}


def test_a_case_list_reads_each_rows_parent_through_a_case_index_table(core_runner, tmp_path):
    """A list column reading each row's parent case: past ``QueryContext.BULK_QUERY_THRESHOLD`` rows Core reads the
    rows' indices in bulk through the casedb's case index table (``CaseIndexQuerySetTransform``), which Formplayer
    and Android each keep and Core's own CommCareInstanceInitializer gives none. The plausible failure: the runner's
    casedb holding no table, so the list raises NullPointerException where every runtime shows the parent's name
    (``ProofSession``, ``CaseIndexes``)."""
    restore = etree.fromstring(with_cases_named(["Household"]))
    for index in range(60):
        block = etree.SubElement(
            restore,
            f"{{{CASE_XMLNS}}}case",
            case_id=f"member-{index}",
            date_modified="2017-07-14T14:26:20.559000Z",
            user_id="7afceb0259b2866be17b3632392f8a4b",
        )
        create = etree.SubElement(block, f"{{{CASE_XMLNS}}}create")
        etree.SubElement(create, f"{{{CASE_XMLNS}}}case_type").text = "coverage_basic"
        etree.SubElement(create, f"{{{CASE_XMLNS}}}case_name").text = f"member {index}"
        etree.SubElement(create, f"{{{CASE_XMLNS}}}owner_id").text = "7afceb0259b2866be17b3632392f8a4b"
        indices = etree.SubElement(block, f"{{{CASE_XMLNS}}}index")
        etree.SubElement(indices, f"{{{CASE_XMLNS}}}parent", case_type="coverage_basic").text = "ordered-0"

    def parent_name(fields: list[etree._Element]) -> None:
        fields[-1].find("template/text/xpath").set(
            "function", "instance('casedb')/casedb/case[@case_id = current()/index/parent]/case_name"
        )

    rows = m2_list(
        core_runner, m2_list_variant(tmp_path / "parent.ccz", parent_name), restore64(etree.tostring(restore))
    )["rows"]
    members = [row["fields"][-1] for row in rows if row["fields"][0].startswith("member ")]
    assert len(members) == 60
    assert set(members) == {"Household"}


def test_a_case_list_search_matches_as_cores_list_does(core_runner, basic_app):
    restore = restore64(with_cases_named(["zebra crossing", "alpha"]))
    everything = core_runner.evaluate(app=basic_app, restoreBase64=restore, session={"command": "m2-f1"}, caseList={})[
        "caseList"
    ]
    searched = core_runner.evaluate(
        app=basic_app, restoreBase64=restore, session={"command": "m2-f1"}, caseList={"searchText": "zebra"}
    )["caseList"]
    assert len(everything["rows"]) > 1
    assert [row["fields"][0] for row in searched["rows"]] == ["zebra crossing"]


@pytest.mark.parametrize("seed_first,expected", [(True, "prior-abc"), (False, "prior-")])
def test_an_exact_create_id_reads_the_seed_available_when_its_ready_action_runs(
    core_runner, seed_first, expected
):
    form = etree.fromstring(
        b'<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml">'
        b'<h:head><h:title>Visit</h:title><model>'
        b'<instance><data xmlns="http://example.org/visit"><key/><save>'
        b'<case xmlns="http://commcarehq.org/case/transaction/v2" case_id=""/>'
        b'</save></data></instance></model></h:head><h:body/></h:html>'
    )
    xforms = "http://www.w3.org/2002/xforms"
    model = form.find(f".//{{{xforms}}}model")
    seed = ("/data/key", "'abc'")
    set_id = ("/data/save/case/@case_id", "concat('prior-', /data/key)")
    order = [seed, set_id] if seed_first else [set_id, seed]
    for ref, value in order:
        etree.SubElement(model, f"{{{xforms}}}setvalue", event="xforms-ready", ref=ref, value=value)
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(etree.tostring(form)).decode(),
        expressions=["/data/key", "/data/save/case/@case_id"],
    )
    assert [value["value"] for value in result["values"]] == ["abc", expected]


def test_an_exact_repeat_create_id_calculates_in_each_concrete_row(core_runner):
    form = (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml">'
        '<h:head><h:title>Visits</h:title><model><instance>'
        '<data xmlns="http://example.org/visits">'
        + "".join(
            f'<visits><key>{key}</key><save><case xmlns="{CASE_XMLNS}" case_id=""/></save></visits>'
            for key in ("one", "two")
        )
        + '</data></instance><bind nodeset="/data/visits/save/case/@case_id" '
        'calculate="concat(\'visit-\', ../../../key)"/>'
        '</model></h:head><h:body><repeat nodeset="/data/visits"/></h:body></h:html>'
    ).encode()
    result = core_runner.evaluate(
        restoreBase64=restore64(),
        formBase64=base64.b64encode(form).decode(),
        expressions=["/data/visits[1]/save/case/@case_id", "/data/visits[2]/save/case/@case_id"],
    )
    assert [value["value"] for value in result["values"]] == ["visit-one", "visit-two"]


def test_an_explicit_position_uses_the_first_referenced_nodes_multiplicity(core_runner):
    """The reference's multiplicity is independent of a choice candidate's position."""
    form = (
        '<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml">'
        '<h:head><h:title>Visits</h:title><model><instance>'
        '<data xmlns="http://example.org/visits"><district/><visits><name/>'
        '</visits><visits><name/></visits><visits><name/></visits></data>'
        '</instance></model></h:head><h:body><repeat nodeset="/data/visits"/></h:body></h:html>'
    ).encode()
    queries = [
        "position(/data/district)",
        "position(/data/visits[1])",
        "position(/data/visits[2])",
        "position(/data/visits[3]/name)",
        "position(/data/visits[7])",
    ]
    result = core_runner.evaluate(
        restoreBase64=restore64(), formBase64=base64.b64encode(form).decode(), expressions=queries,
    )
    first, second, third, last, missing = result["values"]
    assert [item["value"] for item in (first, second, third, last)] == ["0", "0", "1", "0"]
    assert "value" not in missing and missing["error"]
