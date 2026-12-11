"""A basic create that names its case by a date and time answer's calendar day.

HQ's build copies the named question into the create block's untyped ``case_name`` and requires an answer to it
(``xform.py::XFormCaseBlock.add_create_block``); Core keeps the day of a date and time there
(``Recalculate.wrapData``). Each placement is held through HQ's Case Management page, HQ's build, a Core walk and HQ's
case processing, before and after a Nova publish and a later HQ editor save.
"""

from datetime import datetime

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare, pages
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

BASE = next(base for base in registry.BASES if base.id == "hq-case-management")
CASE = "http://commcarehq.org/case/transaction/v2"
HOUSEHOLD = "created-day-household"
MOMENT = "2025-04-06T06:24:47.125Z"
DAY = "2025-04-06"
OFFSET_INPUT = "2025-04-05T23:24:47.125-07:00"
OFFSET_CAST = "2025-04-05T06:24:47.125Z"


@pytest.mark.parametrize(("change", "form", "question", "named"), [
    pytest.param("registration_named_by_a_date_and_time", 0, "/data/head_name", 1, id="registration"),
    pytest.param("registration_child_named_by_a_date_and_time", 0, "/data/first_member", 1, id="child"),
    pytest.param("visit_members_named_by_their_dates", 2, "/data/visits/seen_at", 2, id="repeat"),
])
def test_basic_create_names_its_case_by_the_calendar_day(
    hq, core_runner, editor_driver, tmp_path, change, form, question, named,
):
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    registration = change == "registration_named_by_a_date_and_time"
    with hq_check(BASE.configuration) as (unit, record):
        authoring = Authoring(state=unit, documents={}, base=BASE.id, driver=editor_driver, operation=unit.operation)
        app_id = BASE.build(authoring)
        for menu, position in BASE.vellum:
            ops.builder_save(authoring, app_id, menu, position)
        registry.named_change(change)(authoring, app_id)
        saved = ops.builder_save(authoring, app_id, 0, form)
        assert not saved.question_errors(), saved.question_errors()
        held = operations.held_app(unit, app_id).get_module(0).get_form(form)
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        initial = [] if form == 0 else [_case(HOUSEHOLD, _create("household", "One household"))]
        for block in initial:
            restore.append(etree.fromstring(block.encode()))

        def name_paths():
            actions = operations.held_app(unit, app_id).get_module(0).get_form(form).actions
            if registration:
                return [actions.open_case.name_update.question_path]
            return [subcase.name_update.question_path for subcase in actions.subcases]

        def observe(stage, answer, moment, day):
            page = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, held.unique_id)
            assert page.save is not None and page.save.status == 200 and not page.refused, page
            assert question in name_paths(), name_paths()
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files[f"modules-0/forms-{form}.xml"])
            leaves = [
                bind for bind in xml.xpath("//*[local-name()='bind'][contains(@nodeset, '/create/case_name')]")
                if bind.get("calculate", "").endswith(question.rsplit("/", 1)[1])
            ]
            assert leaves and all(bind.get("type") is None for bind in leaves), [b.attrib for b in leaves]
            (source,) = xml.xpath("//*[local-name()='bind'][@nodeset=$path]", path=question)
            assert source.get("type") == "xsd:dateTime" and source.get("required") == "true()", source.attrib
            table = load_answer_table()
            table["repeats"]["add"] = 2
            table["novaKinds"]["created-name-clock"] = [answer]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                trace = core_runner.session(
                    opened["app"], restore=etree.tostring(restore), answer_table=table, clock=MOMENT,
                    question_kinds={question: "created-name-clock"},
                )
            [run] = [row for row in trace["runs"] if (step := form_step(row)) and step.get("xmlns") == held.xmlns]
            assert run["end"] == "submitted", run.get("refusal")
            submission, _ = unmarked_submission(run)
            payload = etree.fromstring(submission)
            moments = [datetime.fromisoformat(value) for value in payload.xpath(
                f"//*[local-name()='{question.rsplit('/', 1)[1]}']/text()"
            )]
            assert moments and all(one == datetime.fromisoformat(moment) for one in moments), moments
            creates = [row for row in payload.iter(f"{{{CASE}}}case") if row.find(f"{{{CASE}}}create") is not None]
            day_named = [row for row in creates if row.findtext(f"{{{CASE}}}create/{{{CASE}}}case_name") == day]
            assert len(day_named) == named, [
                row.findtext(f"{{{CASE}}}create/{{{CASE}}}case_name") for row in creates
            ]
            known = []
            if initial:
                seeded = operations.process_case_blocks(unit, _submission(*initial))
                assert seeded.refusal is None
                known = [entry.case for entry in seeded.touched.values()]
            applied = operations.process_case_blocks(unit, submission, cases=known)
            assert applied.refusal is None
            cases = [applied.touched[row.get("case_id")].case for row in day_named]
            expected_type = "household" if registration else "member"
            assert [(case.type, case.name) for case in cases] == [(expected_type, day)] * named
            if not registration:
                households = {HOUSEHOLD} | {
                    row.get("case_id") for row in creates
                    if row.findtext(f"{{{CASE}}}create/{{{CASE}}}case_type") == "household"
                }
                parents = [row.findtext(f"{{{CASE}}}index/{{{CASE}}}parent") for row in day_named]
                assert len(set(parents)) == 1 and set(parents) <= households, parents

        observe("hq-source", MOMENT, MOMENT, DAY)
        # The harness casts text as Formplayer does: a foreign offset moves the clock and keeps the written day.
        observe("hq-source-offset", OFFSET_INPUT, OFFSET_CAST, "2025-04-05")
        review = republish_linked_form(
            authoring, BASE, app_id, 0, form, question, f"created-day-{change}",
            capture_source=lambda source: write_evidence(f"created-day-{change}-source", source),
        )
        observe("nova-published", MOMENT, MOMENT, DAY)
        review()
        observe("hq-edited-after-publish", MOMENT, MOMENT, DAY)
