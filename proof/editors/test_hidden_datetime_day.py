"""An HQ-built hidden timestamp retains its time while the untyped case leaf saves its day."""

from datetime import datetime

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.client import load_answer_table
from proof.core.test_session import form_step, person_cases
from proof.editors import compare
from proof.editors.conftest import TWO_LANGUAGE_APP, publish_hq_app
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.test_case_processing import _case, _create, _submission
from proof.observe.build import arrange
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

CASE = "http://commcarehq.org/case/transaction/v2"
PERSON = "person-with-a-visit"
# Core's fixture parses the input with DateUtils. The fraction is binary-exact.
CLOCK = "2025-04-05T23:24:47.125Z"
DAY = CLOCK.split("T", 1)[0]
NEXT_CLOCK = "2025-04-06T01:30:00.000Z"
FOREIGN_TEXT = "2025-04-05T23:24:47.125-07:00"
FOREIGN_READ = "2025-04-05T06:24:47.125Z"
CLOCK_CALCULATIONS = [
    pytest.param("now()", CLOCK, id="current-time"),
    pytest.param("coalesce('', now(), today())", CLOCK, id="variadic-fallback"),
    pytest.param("if(false(), date('2025-02-29'), now())", CLOCK, id="unreached-invalid-branch"),
    pytest.param("/data/visit_at", NEXT_CLOCK, id="copy-a-clock-answer"),
    pytest.param(
        f"date(if(substr('{CLOCK}', 10, 11) = 'T', '{NEXT_CLOCK}', '{CLOCK}'))",
        NEXT_CLOCK,
        id="conditional-timestamp-text",
    ),
    pytest.param(f"date('{NEXT_CLOCK}')", NEXT_CLOCK, id="fixed-instant"),
    pytest.param(f"date('{FOREIGN_TEXT}')", FOREIGN_READ, id="fixed-foreign-offset"),
    pytest.param(
        f"if(string-length(/data/note) > 0, date('{NEXT_CLOCK}'), now())",
        NEXT_CLOCK,
        id="answer-selects-an-instant",
    ),
]


def _source(xmlns, calculation):
    from xml.sax.saxutils import escape

    clock_question = calculation == "/data/visit_at"
    calculation = escape(calculation, {'"': "&quot;"})
    clock_node = "<visit_at/>" if clock_question else ""
    clock_bind = '<bind nodeset="/data/visit_at" type="xsd:dateTime"/>' if clock_question else ""
    clock_input = """<input ref="/data/visit_at"><label ref="jr:itext('visit-at-label')"/></input>""" if clock_question else ""
    clock_label = '<text id="visit-at-label"><value>Visit at</value></text>' if clock_question else ""
    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Visit</h:title><model>
        <instance><data xmlns="{xmlns}" name="Visit" version="1" uiVersion="1"><recorded_at/><note/>{clock_node}</data></instance>
        <bind nodeset="/data/recorded_at" type="xsd:dateTime"
          calculate="{calculation}"/>
        <bind nodeset="/data/note" type="xsd:string"/>
        {clock_bind}
        <itext><translation lang="en" default=""><text id="note-label"><value>Note</value></text>{clock_label}</translation></itext>
      </model></h:head>
      <h:body><input ref="/data/note"><label ref="jr:itext('note-label')"/></input>{clock_input}</h:body>
    </h:html>"""


def prepare_hidden_day(state, calculation="now()", *, update_mode="always", destinations=("visit_day",)):
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, DetailColumn

    app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
    app = operations.held_app(state, app_id)
    module = app.modules[0]
    form = module.forms[0]
    # The legacy app contains an unrelated image form and a catalog of images
    # whose bytes the synthetic app has never uploaded.
    module.forms = [form]
    module.media_image = {}
    app.multimedia_map = {}
    module.case_type = "person"
    for detail in (module.case_details.short, module.case_details.long):
        detail.columns = [DetailColumn(header={"en": "Name"}, model="case", field="name", format="plain")]
    form.requires = "case"
    form.actions.open_case.name_update = ConditionalCaseUpdate()
    form.actions.update_case.condition.type = "always"
    form.actions.update_case.update = {
        property_name: ConditionalCaseUpdate(question_path="/data/recorded_at", update_mode=update_mode)
        for property_name in destinations
    }
    app.save()
    _patched(state, app_id, form.unique_id, _source(form.xmlns, calculation), "save the day of the hidden timestamp")

    return app_id, form.xmlns


def assert_hidden_day_payload(submission, clock=CLOCK):
    payload = etree.fromstring(submission)
    assert datetime.fromisoformat(payload.findtext("{*}recorded_at")) == datetime.fromisoformat(clock)
    assert payload.findtext(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}visit_day") == clock.split("T", 1)[0]


def hidden_day_database():
    from proof.observe import casedata

    return casedata.CaseDatabase(
        user_id=casedata.USER_ID, username=casedata.USERNAME, user_data=(),
        cases=(
            casedata.CaseRecord(
                case_id=PERSON, case_type="person", name="One person", owner_id=casedata.USER_ID,
                opened_on="2025-04-01T00:00:00.000000Z", modified_on="2025-04-01T00:00:00.000000Z",
                external_id=None, properties=(),
            ),
        ),
    )


@pytest.mark.parametrize(("calculation", "expected_clock", "destinations"), [
    *(pytest.param(*case.values, ("visit_day",), id=case.id) for case in CLOCK_CALCULATIONS),
    pytest.param("now()", CLOCK, ("visit_day", "checked_day"), id="one-clock-two-properties"),
])
def test_a_hidden_timestamp_submits_its_instant_and_saves_only_its_day(
    hq, core_runner, editor_driver, tmp_path, request, calculation, expected_clock, destinations,
):
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_case_management import BASE
    with hq_check(Configuration()) as (state, record):
        app_id, xmlns = prepare_hidden_day(state, calculation, destinations=destinations)
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def observe(stage):
            form = operations.held_app(state, app_id).modules[0].forms[0]
            if len(destinations) > 1:
                kept = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
                assert kept.save and kept.save.status == 200 and not kept.refused, kept
                form = operations.held_app(state, app_id).get_form(form.unique_id)
                assert {name: row.question_path for name, row in form.actions.update_case.update.items()} == {
                    name: "/data/recorded_at" for name in destinations
                }
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            archive = arrange(built.files, tmp_path / stage)
            with admitted(core_runner, archive) as admission:
                assert admission["admitted"], admission["problems"]
                table = load_answer_table()
                table["novaKinds"]["visit-note"] = ["Visit recorded"]
                table["novaKinds"]["visit-clock"] = [expected_clock]
                trace = core_runner.session(
                    admission["app"], restore=person_cases(TEMPLATE_RESTORE.read_bytes(), [PERSON]), clock=CLOCK,
                    answer_table=table, question_kinds={"/data/note": "visit-note", "/data/visit_at": "visit-clock"},
                )

            run, = (
                run for run in trace["runs"]
                if (step := form_step(run)) and step.get("xmlns") == xmlns
            )
            assert run["end"] == "submitted", run
            submission, tokens = unmarked_submission(run)
            if calculation == "/data/visit_at":
                payload = etree.fromstring(submission)
                submitted_clock = payload.findtext("{*}visit_at")
                assert submitted_clock, (payload.tag, etree.tostring(payload, encoding="unicode"), form_step(run))
                assert datetime.fromisoformat(submitted_clock) == datetime.fromisoformat(expected_clock)
                write_evidence(f"hidden-clock-copy-{stage}", {
                    "clock": submitted_clock,
                    "hidden": payload.findtext("{*}recorded_at"),
                    "day": payload.findtext(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}visit_day"),
                })
            assert_hidden_day_payload(submission, expected_clock)
            expected_day = expected_clock.split("T", 1)[0]
            snapshot = etree.fromstring(form_step(run)["caseDb"].encode())
            payload = etree.fromstring(submission)
            for name in destinations:
                assert payload.findtext(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}{name}") == expected_day
                stored_day = snapshot.findtext(f"case[@case_id='{PERSON}']/{name}")
                assert tokens.get(stored_day, stored_day) == expected_day

            initial = operations.process_case_blocks(state, _submission(_case(PERSON, _create("person", "Person"))))
            assert initial.refusal is None
            stored = operations.process_case_blocks(
                state, submission, cases=[one.case for one in initial.touched.values()],
            )
            assert stored.refusal is None
            assert stored.touched[PERSON].case.case_json == {name: expected_day for name in destinations}
        observe("hq-source")
        review = republish_linked_form(
            author, BASE, app_id, 0, 0, "/data/note", "hidden-timestamp-calendar-day",
            capture_source=lambda source: write_evidence(f"hidden-timestamp-source-{request.node.callspec.id}", source),
        )
        observe("same-app-reopened")
        review()


def test_own_calendar_day_from_a_hidden_clock_compares_the_saved_day(
    hq, core_runner, editor_driver, tmp_path,
):
    from proof.editors.conftest import write_evidence
    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_case_management import BASE

    with hq_check(Configuration(flags={"SAVE_ONLY_EDITED_FORM_FIELDS"})) as (state, record):
        app_id, xmlns = prepare_hidden_day(state, update_mode="edit")
        form = operations.held_app(state, app_id).modules[0].forms[0]
        kept = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
        assert kept.save and kept.save.status == 200 and not kept.refused, kept
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def observe(stage, prior):
            initial_case = _case(PERSON, _create("person", "Person") +
                                 f"<update><visit_day>{prior}</visit_day></update>")
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            restore.append(etree.fromstring(initial_case.encode()))
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                trace = core_runner.session(admission["app"], restore=etree.tostring(restore), clock=CLOCK)

            [submitted] = [run for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == xmlns]
            assert submitted["end"] == "submitted", submitted
            payload, _ = unmarked_submission(submitted)
            tree = etree.fromstring(payload)
            assert datetime.fromisoformat(tree.findtext("{*}recorded_at")) == datetime.fromisoformat(CLOCK)
            written = tree.findtext(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}visit_day")
            assert written == (None if prior == DAY else DAY)
            before = operations.process_case_blocks(state, _submission(initial_case))
            assert before.refusal is None
            after = operations.process_case_blocks(state, payload, cases=[before.touched[PERSON].case])
            assert after.refusal is None
            saved = after.touched.get(PERSON) or before.touched[PERSON]
            assert saved.case.case_json == {"visit_day": DAY}
            write_evidence(f"hidden-clock-edited-day-{stage}", {"prior": prior, "written": written})

        observe("native-new-day", "2025-04-04")
        observe("native-same-day", DAY)
        review = republish_linked_form(
            author, BASE, app_id, 0, 0, "/data/note", "hidden-clock-edited-day",
            capture_source=lambda source: write_evidence("hidden-clock-edited-day-source", source),
        )
        observe("reopened-new-day", "2025-04-04")
        observe("reopened-same-day", DAY)
        review()


@pytest.mark.parametrize(("calculation", "expected_clock"), CLOCK_CALCULATIONS)
def test_vellum_keeps_the_hidden_clock_and_direct_day_mapping(
    hq, editor_driver, calculation, expected_clock,
):
    from proof.editors import vellum
    from proof.editors.hq import HQAnswers

    with hq_check(Configuration()) as (state, _):
        app_id, _ = prepare_hidden_day(state, calculation)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        result = vellum.fresh_open_and_save(editor_driver, HQAnswers(state, state), app_id, form.unique_id)
        assert result.loaded and result.saved and result.stored_source, (
            result.load_error, result.save_refusal, result.form_errors,
        )
        tree = etree.fromstring(result.stored_source.encode())
        bind, = tree.xpath("//*[local-name()='bind'][@nodeset='/data/recorded_at']")
        assert (bind.get("type"), bind.get("calculate")) == ("xsd:dateTime", calculation)
        kept = operations.held_app(state, app_id).modules[0].forms[0]
        assert kept.actions.update_case.update["visit_day"].question_path == "/data/recorded_at"


@pytest.mark.parametrize("calculation", [
    "date(true())",
    "date('soon')",
    "date('2025-02-29')",
    "date('2025-04-06T25:00Z')",
    "date(-2147483649)",
    "date(2147483648)",
    "string(date('soon'))",
    "concat('clock: ', date('soon'))",
    "string(date(true()))",
    "coalesce(7, date('soon'))",
    "coalesce('pending', date('soon'))",
    "coalesce(false(), date('soon'))",
    "coalesce('', now(), date('soon'))",
])
def test_hq_keeps_a_calculation_core_refuses(hq, core_runner, editor_driver, calculation):
    from base64 import b64encode

    from proof.editors import vellum
    from proof.editors.hq import HQAnswers

    with hq_check(Configuration()) as (state, _):
        app_id, _ = prepare_hidden_day(state, calculation)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        kept = vellum.fresh_open_and_save(editor_driver, HQAnswers(state, state), app_id, form.unique_id)
        assert kept.loaded and kept.saved and kept.stored_source, kept
        source = etree.fromstring(kept.stored_source.encode())
        [bind] = source.xpath("//*[local-name()='bind'][@nodeset='/data/recorded_at']")
        assert bind.get("calculate") == calculation

    expression_form = _source("http://example.invalid/native-date-conversion", "now()").encode()
    [evaluated] = core_runner.evaluate(
        formBase64=b64encode(expression_form).decode("ascii"),
        restoreBase64=b64encode(TEMPLATE_RESTORE.read_bytes()).decode("ascii"),
        expressions=[calculation],
    )["values"]
    assert evaluated["error"]["class"] == "org.javarosa.xpath.XPathTypeMismatchException", evaluated


@pytest.mark.parametrize("source_kind", [
    "mixed-calculation", "mixed-edited-only", "mixed-lazy", "opening-assignment", "opening-offset",
    "opening-restored-text",
])
def test_a_typed_hidden_clock_retains_the_class_of_its_actual_answer(
    hq, core_runner, editor_driver, tmp_path, source_kind,
):
    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.editors.hq import HQAnswers
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_case_management import BASE

    from xml.sax.saxutils import escape
    from proof.editors import pages

    changed = source_kind == "mixed-edited-only"
    lazy = source_kind == "mixed-lazy"
    mixed = source_kind in ("mixed-calculation", "mixed-edited-only", "mixed-lazy")
    offset = source_kind == "opening-offset"
    restored = source_kind == "opening-restored-text"
    case_clock = "2025-04-05T06:24:47.125000Z"
    case_read = ("instance('casedb')/casedb/case"
                 "[@case_id = instance('commcaresession')/session/data/case_id]/prior_clock")
    value = case_read if restored else f"'{FOREIGN_TEXT}'" if offset else "now()"
    calculate = (
        "cond(/data/note = 'clock', now(), /data/note = 'number', 7, "
        "/data/note = 'true', true(), /data/note = 'false', false(), /data/note)"
        if changed else
        "cond(/data/note = 'clock', now(), /data/note = 'fixed', if(1, 'yes', date('soon')), "
        "coalesce(/data/note, 'fallback', 'later'))"
        if lazy else "if(/data/note = 'clock', now(), /data/note)"
    )
    flags = {"SAVE_ONLY_EDITED_FORM_FIELDS"} if changed else set()
    with hq_check(Configuration(flags=flags)) as (state, record):
        app_id, xmlns = prepare_hidden_day(
            state, calculate if mixed else "now()", update_mode="edit" if changed else "always",
        )
        form = operations.held_app(state, app_id).modules[0].forms[0]
        if changed:
            actions = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
            assert actions.save and actions.save.status == 200 and not actions.refused, actions
        if not mixed:
            authored = _source(xmlns, "now()")
            assert authored.count('calculate="now()"') == 1
            authored = authored.replace('calculate="now()"', "").replace(
                "</model>",
                f'<setvalue event="xforms-ready" ref="/data/recorded_at" value="{value}"/></model>',
            )
            if restored:
                authored = authored.replace(
                    "</instance>",
                    '</instance><instance id="casedb" src="jr://instance/casedb"/>'
                    '<instance id="commcaresession" src="jr://instance/session"/>',
                    1,
                )
            _patched(state, app_id, form.unique_id, authored, "initialize the clock when the visit opens")
        saved = vellum.fresh_open_and_save(editor_driver, HQAnswers(state, state), app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, saved
        tree = etree.fromstring(saved.stored_source.encode())
        [bind] = tree.xpath("//*[local-name()='bind'][@nodeset='/data/recorded_at']")
        assert bind.get("type") == "xsd:dateTime"
        if mixed:
            assert bind.get("calculate") == calculate
        else:
            assert "calculate" not in bind.attrib
            [assignment] = tree.xpath("//*[local-name()='setvalue'][@ref='/data/recorded_at']")
            assert assignment.get("event") == "xforms-ready" and assignment.get("value") == value

        def observe(stage):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            recorded = [
                ("clock", DAY, CLOCK, None),
                ("clock", "prior", CLOCK, DAY),
                ("number", "007", "7", None),
                ("number", "8", "7", "7"),
                ("true", "pending", "1", None),
                ("true", "", "1", "1"),
                ("false", "", "0", None),
                ("false", "pending", "0", "0"),
                ("007", "7", "007", "007"),
            ] if changed else [
                ("clock", "", FOREIGN_READ if offset or restored else CLOCK, DAY),
                *((sample, "", sample, sample) for sample in (
                    "pending", "007", "2025-04-06T01:30:00.000Z",
                ) if mixed),
                *([("fixed", "", "yes", "yes"), ("", "", "fallback", "fallback")] if lazy else []),
            ]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for sample, (note, prior, hidden_value, case_value) in enumerate(recorded):
                    initial = _case(
                        PERSON,
                        _create("person", "Person") +
                        f"<update><visit_day>{escape(prior)}</visit_day>"
                        + (f"<prior_clock>{case_clock}</prior_clock>" if restored else "")
                        + "</update>",
                    )
                    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                    restore.append(etree.fromstring(initial.encode()))
                    table = load_answer_table()
                    table["novaKinds"]["visit-note"] = [note]
                    trace = core_runner.session(
                        admission["app"], restore=etree.tostring(restore),
                        clock=CLOCK, answer_table=table, question_kinds={"/data/note": "visit-note"},
                    )
                    [run] = [run for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == xmlns]
                    assert run["end"] == "submitted", run
                    payload, _ = unmarked_submission(run)
                    submitted = etree.fromstring(payload)
                    hidden = submitted.findtext("{*}recorded_at")
                    if note == "clock":
                        assert datetime.fromisoformat(hidden) == datetime.fromisoformat(hidden_value)
                    else:
                        assert hidden == hidden_value
                    assert submitted.findtext(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}visit_day") == case_value
                    before = operations.process_case_blocks(state, _submission(initial))
                    assert before.refusal is None
                    after = operations.process_case_blocks(state, payload, cases=[before.touched[PERSON].case])
                    assert after.refusal is None
                    server_value = (
                        "2025-04-06T01:30:00.000000Z" if note == "2025-04-06T01:30:00.000Z"
                        else prior if case_value is None
                        else case_value
                    )
                    saved = after.touched.get(PERSON) or before.touched[PERSON]
                    assert saved.case.case_json["visit_day"] == server_value
                    write_evidence(f"typed-hidden-class-{stage}-{sample}", {
                        "answer": note, "prior": prior, "hidden": hidden, "caseValue": case_value, "hqValue": server_value,
                    })

        observe(f"{source_kind}-source")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        review = republish_linked_form(
            author, BASE, app_id, 0, 0, "/data/note", f"typed-hidden-{source_kind}",
            capture_source=lambda source: write_evidence(f"typed-hidden-{source_kind}-source", source),
        )
        observe(f"{source_kind}-reopened")
        review()
