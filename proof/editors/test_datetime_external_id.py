"""The retained own update that saves a datetime question straight as external_id."""

from copy import deepcopy
from datetime import datetime

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare, pages
from proof.editors.test_save_to_case_worker_condition import _initial as worker_record
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission


BASE = next(base for base in registry.BASES if base.id == "hq-case-management")
CASE = "http://commcarehq.org/case/transaction/v2"
RECORD = "date-time-external-id-household"
ORIGINAL = "original opaque reference"
QUESTION = "/data/seen_at"
MOMENT = "2025-04-06T06:24:47.125Z"
OFFSET_INPUT = "2025-04-05T23:24:47.125-07:00"
OFFSET_CAST = "2025-04-05T06:24:47.125Z"
DAY = "2025-04-06"


@pytest.mark.parametrize(("property_name", "update_mode", "layout"), [
    pytest.param("external_id", "always", "close", id="external-id-and-close"),
    pytest.param("name", "edit", "close", id="changed-name-and-close"),
    pytest.param("category", "edit", "close", id="changed-category-and-close"),
    pytest.param("external_id", "always", "root", id="external-id"),
    pytest.param("name", "always", "root", id="case-name"),
    pytest.param("owner_id", "always", "root", id="case-owner"),
    pytest.param("category", "always", "root", id="case-category"),
    pytest.param("state", "always", "root", id="case-state"),
    pytest.param("members", "always", "root", id="day-and-number"),
    pytest.param("category", "edit", "root", id="changed-case-category"),
    pytest.param("state", "edit", "root", id="changed-case-state"),
    pytest.param("category", "edit", "group", id="grouped-changed-case-category"),
    pytest.param("state", "edit", "initial", id="starting-value-changed-case-state"),
    pytest.param("name", "edit", "root", id="changed-case-name"),
])
def test_datetime_question_stored_directly_in_a_case_text_facet(
    hq, core_runner, editor_driver, tmp_path, property_name, update_mode, layout,
):
    question = "/data/seen/seen_at" if layout == "group" else QUESTION
    wire_property = "case_name" if property_name == "name" else property_name
    ordinary_property = property_name in ("category", "state", "members")
    with hq_check(BASE.configuration) as (unit, record):
        authoring = Authoring(state=unit, documents={}, base=BASE.id, driver=editor_driver, operation=unit.operation)
        app_id = BASE.build(authoring)
        for menu, form in BASE.vellum:
            ops.builder_save(authoring, app_id, menu, form)

        def prepare_question(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [bind] = model.xpath("./*[local-name()='bind'][@nodeset=$path]", path=QUESTION)
            if layout == "initial":
                namespace = etree.QName(bind).namespace
                etree.SubElement(model, f"{{{namespace}}}setvalue", event="xforms-ready", ref=QUESTION, value="now()")
                return
            [instance] = model.xpath("./*[local-name()='instance' and not(@id)]")
            [data] = instance
            [seen] = data.xpath("./*[local-name()='seen_at']")
            [control] = root.xpath("//*[local-name()='input'][@ref=$path]", path=QUESTION)
            node_ns, control_ns = etree.QName(seen).namespace, etree.QName(control).namespace
            group = etree.Element(f"{{{node_ns}}}seen")
            seen.addprevious(group)
            group.append(seen)
            section = etree.Element(f"{{{control_ns}}}group", ref="/data/seen")
            etree.SubElement(section, f"{{{control_ns}}}label").text = "Visit"
            control.addprevious(section)
            section.append(control)
            control.set("ref", question)
            bind.set("nodeset", question)
            vellum = "{http://commcarehq.org/xforms/vellum}"
            for element in root.iter():
                for key, value in tuple(element.attrib.items()):
                    edited = value.replace(QUESTION, question)
                    if key.startswith(vellum):
                        edited = edited.replace("#form/seen_at", "#form/seen/seen_at")
                    if edited != value:
                        element.set(key, edited)

        if layout in ("group", "initial"):
            ops.set_form_source(authoring, app_id, 0, 3, prepare_question, what="place or initialize the visit clock")
            result = ops.builder_save(authoring, app_id, 0, 3)
            assert result.saved and not result.form_errors, result

        ops.set_json(
            authoring, app_id, f"/modules/0/forms/3/actions/update_case/update/{property_name}",
            {"question_path": question, "update_mode": update_mode, "doc_type": "ConditionalCaseUpdate"},
        )

        if layout == "close":
            ops.set_json(authoring, app_id, "/modules/0/forms/3/actions/close_case/condition/type", "always")

        def held_form():
            return operations.held_app(unit, app_id).get_module(0).get_form(3)

        form = held_form()
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form.unique_id)
        assert saved.save is not None and not saved.refused, (saved.alerts, saved.unsent, saved.response)
        form = held_form()
        fields = form.actions.update_case.update
        assert fields[property_name].question_path == question
        assert fields[property_name].update_mode == update_mode
        assert fields["seen_at"].question_path == "/data/nova_datetime_seen_at"
        number_form = operations.held_app(unit, app_id).get_module(0).get_form(1)
        if property_name == "members":
            assert number_form.actions.update_case.update["members"].question_path == "/data/members"
            assert number_form.actions.update_case.update["members"].update_mode == "edit"

        stored_property = wire_property if ordinary_property else "external_id"
        def read(label, answers, starting_value=ORIGINAL):
            name = starting_value if property_name == "name" and starting_value != ORIGINAL else "One household"
            starting_case = _case(
                RECORD, _create("household", name)
                + f"<update><{stored_property}>{starting_value}</{stored_property}></update>",
            )
            initial_cases = [starting_case]
            if property_name == "members":
                initial_cases.append(worker_record())
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            for block in initial_cases:
                restore.append(etree.fromstring(block.encode()))
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-0/forms-3.xml"])
            (bind,) = xml.xpath(f"//*[local-name()='bind'][contains(@nodeset,'/update/{wire_property}')]")
            assert bind.get("calculate") == question
            assert bind.get("type") is None
            relevant = bind.get("relevant")
            if update_mode == "edit":
                assert relevant.startswith(f"count({question}) > 0 and instance('casedb')"), relevant
                assert relevant.endswith(f"/{wire_property} != {question}"), relevant
            else:
                assert relevant == f"count({question}) > 0"
            table = load_answer_table()
            table["novaKinds"]["original-datetime-answer"] = answers
            kinds = {question: "original-datetime-answer"}
            if property_name == "members":
                table["novaKinds"]["case-members-answer"] = ["7"]
                kinds["/data/members"] = "case-members-answer"
            with admitted(core_runner, arrange(built.files, tmp_path / label)) as admission:
                assert admission["admitted"], admission["problems"]
                trace = core_runner.session(
                    admission["app"], restore=etree.tostring(restore), answer_table=table,
                    question_kinds=kinds, clock=MOMENT,
                )
            (run,) = (
                run for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == form.xmlns
            )
            assert run["end"] == "submitted", run.get("refusal")
            submission, tokens = unmarked_submission(run)
            payload = etree.fromstring(submission)
            snapshot = etree.fromstring(form_step(run)["caseDb"].encode())
            stored = snapshot.findtext(f"case[@case_id='{RECORD}']/{wire_property}")
            initial = operations.process_case_blocks(unit, _submission(*initial_cases))
            assert initial.refusal is None
            applied = operations.process_case_blocks(unit, submission, cases=[entry.case for entry in initial.touched.values()])
            assert applied.refusal is None
            kept = applied.touched.get(RECORD) or initial.touched[RECORD]
            processed_case = kept.case
            if layout == "close":
                assert processed_case.closed
                assert payload.find(f"{{{CASE}}}case/{{{CASE}}}close") is not None
            if property_name == "members" and label == "utc-clock":
                processed_case = deepcopy(kept.case)
                number_runs = [
                    run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == number_form.xmlns
                ]
                assert len(number_runs) == 1, [
                    (run.get("script"), run.get("end"), run.get("refusal"))
                    for run in trace["runs"]
                ]
                (number_run,) = number_runs
                assert number_run["end"] == "submitted", number_run.get("refusal")
                number_submission, _ = unmarked_submission(number_run)
                assert etree.fromstring(number_submission).findtext(
                    f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}members"
                ) == "7"
                next_case = operations.process_case_blocks(
                    unit, number_submission,
                    cases=[kept.case, *(entry.case for key, entry in initial.touched.items() if key != RECORD)],
                )
                assert next_case.refusal is None
                values = next_case.touched[RECORD].case.case_json
                assert values["members"] == "7"
                assert datetime.fromisoformat(values["seen_at"]) == datetime.fromisoformat(MOMENT)
            return payload, tokens.get(stored, stored), processed_case

        def hq_value(case):
            if ordinary_property:
                return case.case_json.get(wire_property)
            return case.name if property_name == "name" else case.external_id

        def expects_moment(label, answer, moment, day):
            payload, on_device, on_hq = read(label, [answer])
            assert datetime.fromisoformat(payload.findtext(".//{*}seen_at")) == datetime.fromisoformat(moment)
            update = payload.find(f"{{{CASE}}}case/{{{CASE}}}update")
            assert update.findtext(f"{{{CASE}}}{wire_property}") == day
            assert datetime.fromisoformat(update.findtext(f"{{{CASE}}}seen_at")) == datetime.fromisoformat(moment)
            assert on_device == hq_value(on_hq) == day
            if not ordinary_property:
                assert wire_property not in on_hq.case_json
            assert datetime.fromisoformat(on_hq.case_json["seen_at"]) == datetime.fromisoformat(moment)

        if property_name == "owner_id":
            from corehq.apps.users.cases import get_wrapped_owner

            payload, _, on_hq = read("case-owner", [MOMENT])
            update = payload.find(f"{{{CASE}}}case/{{{CASE}}}update")
            assert update.findtext(f"{{{CASE}}}owner_id") == DAY
            assert on_hq.owner_id == DAY
            assert get_wrapped_owner(on_hq.owner_id) is None
            return

        expects_moment("utc-clock", MOMENT, MOMENT, DAY)
        if update_mode == "edit":
            payload, on_device, on_hq = read("same-calendar-day", [MOMENT], starting_value=DAY)
            assert payload.find(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}{wire_property}") is None
            assert on_device == hq_value(on_hq) == DAY
        # The harness casts text the way Formplayer does. DateUtils applies a
        # foreign offset to hours/minutes while retaining the written day.
        expects_moment("foreign-offset-cast", OFFSET_INPUT, OFFSET_CAST, "2025-04-05")

        payload, on_device, on_hq = read("blank", [""])
        leaf = payload.find(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}{wire_property}")
        assert leaf is not None and not leaf.text
        assert not on_device and not hq_value(on_hq)

        if update_mode == "edit" or layout == "close":
            from proof.editors.conftest import write_evidence
            from proof.editors.test_first_advanced_parent_write import republish_linked_form

            review = republish_linked_form(
                authoring, BASE, app_id, 0, 3, question, f"changed-{property_name}-calendar-day",
                capture_source=lambda source: write_evidence(f"changed-day-{property_name}-{layout}-source", source),
            )
            form = held_form()
            expects_moment("same-app-reopened", MOMENT, MOMENT, DAY)
            if update_mode == "edit":
                payload, on_device, on_hq = read("unchanged-after-publish", [MOMENT], starting_value=DAY)
                assert payload.find(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}{wire_property}") is None
                assert on_device == hq_value(on_hq) == DAY
            review()

        def hide(root, _form):
            (bind,) = root.xpath("//*[local-name()='bind'][@nodeset=$path]", path=question)
            bind.set("relevant", "false()")

        ops.set_form_source(authoring, app_id, 0, 3, hide, what="hide the date-and-time question")
        payload, on_device, on_hq = read("irrelevant", [MOMENT])
        assert payload.find(f"{{{CASE}}}case/{{{CASE}}}update/{{{CASE}}}{wire_property}") is None
        assert on_device == hq_value(on_hq) == ("One household" if property_name == "name" else ORIGINAL)


@pytest.mark.parametrize("mode", ["always", "edit"])
def test_basic_worker_record_receives_the_calendar_day(hq, core_runner, editor_driver, tmp_path, mode):
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.editors.test_save_to_case_worker_condition import WORKER_CASE

    with hq_check(BASE.configuration) as (unit, record):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        for menu, form in BASE.vellum:
            ops.builder_save(author, app_id, menu, form)
        ops.set_json(author, app_id, "/modules/0/forms/3/actions/usercase_update", {
            "doc_type": "UpdateCaseAction",
            "condition": {"doc_type": "FormActionCondition", "type": "always"},
            "update": {
                "visits": {
                    "question_path": QUESTION,
                    "update_mode": mode,
                    "doc_type": "ConditionalCaseUpdate",
                },
            },
        })
        form = operations.held_app(unit, app_id).get_module(0).get_form(3)
        page = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form.unique_id)
        assert page.save and page.save.status == 200 and not page.refused, page
        kept = operations.held_app(unit, app_id).get_module(0).get_form(3).actions.usercase_update.update["visits"]
        assert kept.question_path == QUESTION and kept.update_mode == mode

        def observe(stage, previous, expected_update):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-0/forms-3.xml"])
            [bind] = xml.xpath("//*[local-name()='bind'][contains(@nodeset,'/commcare_usercase/case/update/visits')]")
            assert bind.get("calculate") == QUESTION and bind.get("type") is None
            assert ("/visits !=" in bind.get("relevant")) == (mode == "edit")
            initial_cases = [_case(RECORD, _create("household", "Selected household")),
                             worker_record().replace("<visits>before</visits>", f"<visits>{previous}</visits>")]
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            for block in initial_cases:
                restore.append(etree.fromstring(block.encode()))
            table = load_answer_table()
            table["novaKinds"]["worker-clock"] = [MOMENT]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                trace = core_runner.session(
                    opened["app"], restore=etree.tostring(restore), answer_table=table, clock=MOMENT,
                    question_kinds={QUESTION: "worker-clock"},
                )
            [run] = [run for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
            assert run["end"] == "submitted", run
            submission, _ = unmarked_submission(run)
            payload = etree.fromstring(submission)
            effect = payload.xpath(
                "//*[local-name()='case'][@case_id=$case]/*[local-name()='update']/*[local-name()='visits']/text()",
                case=WORKER_CASE,
            )
            assert effect == ([DAY] if expected_update else [])
            initial = operations.process_case_blocks(unit, _submission(*initial_cases))
            assert initial.refusal is None
            result = operations.process_case_blocks(
                unit, submission, cases=[entry.case for entry in initial.touched.values()],
            )
            assert result.refusal is None
            worker = result.touched.get(WORKER_CASE) or initial.touched[WORKER_CASE]
            assert worker.case.case_json["visits"] == (DAY if expected_update else previous)
            assert "visits" not in result.touched[RECORD].case.case_json
            assert datetime.fromisoformat(result.touched[RECORD].case.case_json["seen_at"]) == datetime.fromisoformat(MOMENT)

        observe("worker-native", "before", True)
        observe("worker-native-already-current", DAY, mode == "always")
        review = republish_linked_form(
            author, BASE, app_id, 0, 3, QUESTION, f"worker-day-{mode}",
            capture_source=lambda source: write_evidence(f"worker-day-{mode}-source", source),
        )
        observe("worker-reopened", "before", True)
        observe("worker-reopened-already-current", DAY, mode == "always")
        review()


@pytest.mark.parametrize("mode", ["always", "edit"])
def test_advanced_worker_load_receives_the_calendar_day(hq, core_runner, editor_driver, tmp_path, mode):
    from dataclasses import replace

    from corehq.apps.app_manager.models import AutoSelectCase, ConditionalCaseUpdate, LoadUpdateAction
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.editors.test_save_to_case_worker_condition import WORKER_CASE
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_advanced import BASE as ADVANCED

    config = replace(ADVANCED.configuration, privileges=ADVANCED.configuration.privileges | {"USERCASE"},
                     flags={"SAVE_ONLY_EDITED_FORM_FIELDS"})
    with hq_check(config) as (unit, record):
        author = Authoring(unit, {}, ADVANCED.id, editor_driver, unit.operation)
        app_id = ADVANCED.build(author)

        def source(name):
            form = XFormBuilder(name)
            form.new_question("seen_at", "When was the visit?", "dateTime")
            return form.tostring(xml_declaration=True).decode()

        def worker_only(app):
            actions = app.get_module(1).get_form(0).actions
            actions.load_update_cases = [LoadUpdateAction(
                case_tag="worker_clock", case_type="commcare-user",
                auto_select=AutoSelectCase(mode="usercase", value_key=""),
                case_properties={"visits": ConditionalCaseUpdate(question_path=QUESTION, update_mode=mode)},
            )]

        ops.upload_form_source(author, app_id, 1, 0, source, "advanced-worker-clock")
        _pages.change_app_model(author, app_id, "save the visit time on the worker record", worker_only)
        form = operations.held_app(unit, app_id).get_module(1).get_form(0)
        saved = pages.fresh_section_save(editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        ops.builder_save(author, app_id, 1, 0)

        def observe(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-1/forms-0.xml"])
            [bind] = xml.xpath("//*[local-name()='bind'][contains(@nodeset, '/case_worker_clock/case/update/visits')]")
            assert bind.get("calculate") == QUESTION and bind.get("type") is None
            assert ("/visits !=" in bind.get("relevant")) == (mode == "edit")
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                for previous in ("before", DAY):
                    block = worker_record().replace("<visits>before</visits>", f"<visits>{previous}</visits>")
                    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                    restore.append(etree.fromstring(block.encode()))
                    table = load_answer_table()
                    table["novaKinds"]["worker-clock"] = [MOMENT]
                    trace = core_runner.session(opened["app"], restore=etree.tostring(restore), answer_table=table,
                                                clock=MOMENT, question_kinds={QUESTION: "worker-clock"})
                    [run] = [run for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                    assert run["end"] == "submitted", run
                    submission, _ = unmarked_submission(run)
                    payload = etree.fromstring(submission)
                    assert datetime.fromisoformat(payload.findtext("{*}seen_at")) == datetime.fromisoformat(MOMENT)
                    effect = payload.xpath("//*[local-name()='case'][@case_id=$case]"
                                           "/*[local-name()='update']/*[local-name()='visits']/text()", case=WORKER_CASE)
                    assert effect == ([DAY] if mode == "always" or previous != DAY else [])
                    initial = operations.process_case_blocks(unit, _submission(block))
                    assert initial.refusal is None
                    applied = operations.process_case_blocks(unit, submission, cases=[initial.touched[WORKER_CASE].case])
                    assert applied.refusal is None and set(applied.touched) <= {WORKER_CASE}
                    received = applied.touched.get(WORKER_CASE) or initial.touched[WORKER_CASE]
                    assert received.case.case_json["visits"] == DAY

        observe("advanced-worker-hq-source")
        review = republish_linked_form(
            author, ADVANCED, app_id, 1, 0, QUESTION, f"advanced-worker-day-{mode}",
            capture_source=lambda source: write_evidence(f"advanced-worker-day-{mode}-source", source),
        )
        observe("advanced-worker-nova-published")
        review()


@pytest.mark.parametrize("layout", ["section", "repeat"])
def test_advanced_create_preserves_a_datetime_question_as_the_case_name(
    hq, core_runner, editor_driver, tmp_path, layout,
):
    from corehq.apps.app_manager.models import AdvancedOpenCaseAction, ConditionalCaseUpdate, FormActionCondition
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import _seed, republish_linked_form
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_advanced import BASE as ADVANCED

    question = "/data/visits/seen_at"
    repeating = layout == "repeat"

    def source(name):
        form = XFormBuilder(name)
        form.new_question("notes", "Notes for this visit", "string")
        layout_node = form.new_group("visits", "Visit dates", data_type="repeatGroup" if repeating else "group")
        layout_node.new_question("seen_at", "When was the visit?", "dateTime")
        return form.tostring(xml_declaration=True).decode()

    with hq_check(ADVANCED.configuration) as (unit, record):
        author = Authoring(unit, {}, ADVANCED.id, editor_driver, unit.operation)
        app_id = ADVANCED.build(author)
        ops.upload_form_source(author, app_id, 1, 0, source, "advanced-clock-as-name")
        saved = ops.builder_save(author, app_id, 1, 0)
        assert not saved.question_errors(), saved.question_errors()

        def create_visit(app):
            actions = app.get_module(1).get_form(0).actions
            for load in actions.load_update_cases:
                load.case_properties = {}
                load.preload = {}
            actions.open_cases = [AdvancedOpenCaseAction(
                case_tag="open_member_clock", case_type="member", name_update=ConditionalCaseUpdate(question_path=question),
                repeat_context="/data/visits" if repeating else "", open_condition=FormActionCondition(type="always"),
            )]

        _pages.change_app_model(author, app_id, "name the new case with the visit time", create_visit)
        visit = operations.held_app(unit, app_id).get_module(1).get_form(0)
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for row in _seed():
            restore.append(etree.fromstring(row.encode()))

        def observe(stage):
            saved = pages.fresh_section_save(editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, visit.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            held_action, = operations.held_app(unit, app_id).get_module(1).get_form(0).actions.open_cases
            assert held_action.name_update.question_path == question
            assert (held_action.repeat_context or "") == ("/data/visits" if repeating else "")
            assert held_action.case_type == "member"
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                answers = load_answer_table()
                answers["repeats"]["add"] = 2
                answers["novaKinds"]["create-visit-clock"] = [MOMENT]
                trace = core_runner.session(opened["app"], restore=etree.tostring(restore), answer_table=answers,
                                            clock=MOMENT, question_kinds={question: "create-visit-clock"})
            [run] = [row for row in trace["runs"] if (step := form_step(row)) and step.get("xmlns") == visit.xmlns]
            assert run["end"] == "submitted", run
            submission, _ = unmarked_submission(run)
            payload = etree.fromstring(submission)
            assert [datetime.fromisoformat(value) for value in payload.xpath(
                "//*[local-name()='seen_at']/text()"
            )] == [datetime.fromisoformat(MOMENT)] * (2 if repeating else 1)
            changes = [row for row in payload.iter(f"{{{CASE}}}case") if row.find(f"{{{CASE}}}create") is not None]
            assert [row.findtext(f"{{{CASE}}}create/{{{CASE}}}case_name") for row in changes] == [DAY] * (2 if repeating else 1)
            applied = operations.process_case_blocks(unit, submission)
            assert applied.refusal is None
            assert [(applied.touched[row.get("case_id")].case.type, applied.touched[row.get("case_id")].case.name)
                    for row in changes] == [("member", DAY)] * len(changes)

        observe("advanced-clock-name-source")
        review = republish_linked_form(
            author, ADVANCED, app_id, 1, 0, "/data/notes", f"advanced-clock-name-{layout}",
            capture_source=lambda body: write_evidence(f"advanced-clock-name-{layout}-source", body),
        )
        observe("advanced-clock-name-published")
        review()
