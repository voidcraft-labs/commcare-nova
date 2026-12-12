"""The first chosen case's declared parent receives the visit update."""

import json
from datetime import date

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare
from proof.editors.test_save_to_case_worker_condition import _initial as worker_record
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_advanced import BASE, HOUSEHOLD_LOAD, MEMBER_LOAD, new_advanced_module
from proof.matrix.bases.hq_case_management import BASE as BASIC
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

CASE = "{http://commcarehq.org/case/transaction/v2}"
DISTRICT = "first-load-district"
OTHER = "first-load-unrelated-district"
HOUSEHOLD = "first-load-household"
MEMBER = "first-load-member"


def _seed():
    return [
        _case(DISTRICT, _create("district", "Selected district")),
        _case(OTHER, _create("district", "Unrelated district")),
        _case(HOUSEHOLD, _create("household", "Selected household") +
              f'<index><parent case_type="district">{DISTRICT}</parent></index>'),
        _case(MEMBER, _create("member", "Selected member") +
              f'<index><parent case_type="household">{HOUSEHOLD}</parent></index>'),
    ]


def test_first_advanced_load_updates_the_declared_district(hq, core_runner, editor_driver, tmp_path):
    with hq_check(BASE.configuration) as (unit, _):
        authoring = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(authoring)
        for menu, form in BASE.vellum:
            ops.builder_save(authoring, app_id, menu, form)
        registry.named_change("first_load_writes_through_declared_parent")(authoring, app_id)
        app = operations.held_app(unit, app_id)
        visit = app.get_module(1).get_form(0)
        built = compare.build(unit, app_id, unit.record)
        assert not built.errors, built.errors

        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for block in _seed():
            restore.append(etree.fromstring(block.encode()))
        with admitted(core_runner, arrange(built.files, tmp_path / "advanced-first-parent")) as opened:
            assert opened["admitted"], opened["problems"]
            table = load_answer_table()
            table["novaKinds"]["visit-day"] = ["2026-01-30"]
            walk = core_runner.session(
                opened["app"], restore=etree.tostring(restore), answer_table=table,
                question_kinds={"/data/visited_on": "visit-day"},
            )
        visit_runs = [
            run for run in walk["runs"] if (step := form_step(run)) and step.get("xmlns") == visit.xmlns
        ]
        assert visit_runs and all(run["end"] == "submitted" for run in visit_runs), visit_runs
        body, _ = unmarked_submission(visit_runs[0])
        xml = etree.fromstring(body)
        visit_day = xml.findtext("{*}visited_on")
        date.fromisoformat(visit_day)
        updates = {
            block.get("case_id"): block.findtext(f"{CASE}update/{CASE}last_member_visit")
            for block in xml.findall(f".//{CASE}case")
        }
        assert updates[DISTRICT] == visit_day
        assert not updates.get(HOUSEHOLD) and not updates.get(MEMBER) and OTHER not in updates

        seeded = operations.process_case_blocks(unit, _submission(*_seed()))
        assert seeded.refusal is None
        applied = operations.process_case_blocks(
            unit, body, cases=[entry.case for entry in seeded.touched.values()],
        )
        assert applied.refusal is None
        assert applied.touched[DISTRICT].case.case_json["last_member_visit"] == visit_day
        assert OTHER not in applied.touched


@pytest.mark.parametrize("path", ["clinic-route/name", "clinique-é/name"])
@pytest.mark.parametrize("indexed", [False, True], ids=["first-load", "indexed-load"])
def test_an_advanced_load_prefills_from_the_restored_link_path(
    hq, core_runner, editor_driver, tmp_path, path, indexed,
):
    from proof.editors import pages

    with hq_check(BASE.configuration) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        for menu, form in BASE.vellum:
            ops.builder_save(author, app_id, menu, form)
        load = 1 if indexed else 0
        authored_path = f"parent/{path}" if indexed else path
        ops.set_json(author, app_id,
                     f"/modules/1/forms/0/actions/load_update_cases/{load}/preload/~1data~1notes", authored_path)
        visit = operations.held_app(state, app_id).get_module(1).get_form(0)
        saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, visit.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        held = operations.held_app(state, app_id).get_form(visit.unique_id)
        assert held.actions.load_update_cases[load].preload["/data/notes"] == authored_path

        if indexed:
            built = compare.build(state, app_id, record)
            assert any(error["type"] == "update_case word illegal" and error.get("case_tag") == MEMBER_LOAD
                       for error in built.errors), built.errors
            return

        def worker(stage):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as app:
                assert app["admitted"], app["problems"]
                for target_type, title in (("district", "North district"), ("clinic", "South clinic")):
                    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                    connection = path.split("/")[0]
                    for block in (
                        _case(DISTRICT, _create(target_type, title)),
                        _case(HOUSEHOLD, _create("household", "Selected household") +
                              f'<index><{connection} case_type="{target_type}">{DISTRICT}</{connection}></index>'),
                        _case(MEMBER, _create("member", "Selected member") +
                              f'<index><parent case_type="household">{HOUSEHOLD}</parent></index>'),
                    ):
                        restore.append(etree.fromstring(block.encode()))
                    table = load_answer_table()
                    table["novaKinds"]["untouched-starting-value"] = []
                    trace = core_runner.session(
                        app["app"], restore=etree.tostring(restore, encoding="UTF-8"), answer_table=table,
                        question_kinds={"/data/notes": "untouched-starting-value"},
                    )
                    runs = [run for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == visit.xmlns]
                    assert runs and all(run["end"] == "submitted" for run in runs), (stage, target_type, runs)
                    body, _ = unmarked_submission(runs[0])
                    assert etree.fromstring(body).findtext("{*}notes") == title, (stage, target_type, body)

        worker("hq-source")
        later_review = republish_linked_form(author, BASE, app_id, 1, 0, "/data/notes", "indexed-opening-path")
        worker("nova-reopened")
        later_review()


@pytest.mark.parametrize("variant", ["manual", "calculated", "calculated-different-type"])
def test_shared_advanced_entry_uses_a_primary_case_of_another_type(
    hq, core_runner, editor_driver, tmp_path, variant,
):
    from corehq.apps.app_manager.models import AutoSelectCase, LoadUpdateAction
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.matrix.bases import _pages

    replacement = "replacement-household"
    actual_type = "district" if variant == "calculated-different-type" else "household"
    calculated = variant != "manual"
    answer = "Completed the visit"
    with hq_check(BASE.configuration) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        for position in BASE.vellum:
            ops.builder_save(author, app_id, *position)
        new_advanced_module(author, app_id, "Shared visits")
        _pages.delete_form(author, app_id, 3, 0)
        menu_id = operations.held_app(state, app_id).get_module(3).unique_id
        body, content_type = ops.form_body([("form_type", "shadow")])
        with author.step("create a shared worker entry"):
            ops.post(author, "new_form", [app_id, menu_id], body, content_type, "a shared form", redirects=True)

        def share(app):
            module = app.get_module(3)
            module.case_type = "member"
            parent = app.get_module(1).get_form(0)
            shared = module.get_form(0)
            shared.name["en"] = "Visit a household"
            shared.shadow_parent_form_id = parent.unique_id
            details = app.get_module(0).unique_id
            shared.extra_actions.load_update_cases = [
                LoadUpdateAction(case_tag=HOUSEHOLD_LOAD, case_type="household", details_module=details),
                LoadUpdateAction(
                    case_tag=MEMBER_LOAD, case_type="household", details_module=details,
                    **({"auto_select": AutoSelectCase(mode="raw", value_key=repr(replacement))} if calculated else {}),
                ),
            ]

        _pages.change_app_model(author, app_id, "replace the shared form's primary case", share)
        held = operations.held_app(state, app_id)
        original_id = held.get_module(1).get_form(0).unique_id
        shared_id = held.get_module(3).get_form(0).unique_id

        def save_shared():
            saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, shared_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            shared = operations.held_app(state, app_id).get_form(shared_id)
            assert shared.shadow_parent_form_id == original_id
            second = shared.extra_actions.load_update_cases[1]
            assert second.details_module == operations.held_app(state, app_id).get_module(0).unique_id
            if calculated:
                assert second.auto_select.mode == "raw"
                assert second.auto_select.value_key in {repr(replacement), f'"{replacement}"'}
            assert shared.extra_actions.load_update_cases[1].case_type == "household"
            assert shared.actions.load_update_cases[1].case_properties["notes"].question_path == "/data/notes"

        alternate = "another-household"
        records = [
            *_seed(),
            _case(alternate, _create("household", "Another household")),
            _case(replacement, _create(actual_type, "Replacement record")),
        ]
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for block in records:
            restore.append(etree.fromstring(block.encode()))

        def worker(stage):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            suite = etree.fromstring(built.files["suite.xml"])
            parent = suite.xpath("//entry[command[@id='m1-f0']]/form/text()")
            shared = suite.xpath("//entry[command[@id='m3-f0']]/form/text()")
            assert shared and shared == parent
            table = load_answer_table()
            table["novaKinds"]["shared-visit-note"] = [answer]
            trials = [
                (first, chosen)
                for first in (HOUSEHOLD, alternate)
                for chosen in ((replacement,) if calculated else (replacement, HOUSEHOLD))
            ]
            evidence = []
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as app:
                assert app["admitted"], app["problems"]
                for first, expected in trials:
                    script = [
                        {"command": "m3"},
                        {"select": first},
                        *([] if calculated else [{"select": expected}]),
                        {"command": "m3-f0"},
                    ]
                    trace = core_runner.session(
                        app["app"], restore=etree.tostring(restore, encoding="UTF-8"),
                        script=[script], answer_table=table,
                        question_kinds={"/data/notes": "shared-visit-note"},
                    )
                    [run] = trace["runs"]
                    summary = {"script": script, "end": run["end"], "screens": [
                        {key: step[key] for key in ("screen", "root", "choices", "autoSelected", "error") if key in step}
                        for step in run["trace"]
                    ]}
                    assert run["end"] == "submitted", summary
                    payload, _ = unmarked_submission(run)
                    changed = [block.attrib["case_id"] for block in etree.fromstring(payload).iter(f"{CASE}case")
                               if block.findtext(f"{CASE}update/{CASE}notes") == answer]
                    assert changed == [expected], (summary, changed)
                    seeded = operations.process_case_blocks(state, _submission(*records))
                    assert seeded.refusal is None
                    applied = operations.process_case_blocks(
                        state, payload, cases=[row.case for row in seeded.touched.values()],
                    )
                    assert applied.refusal is None
                    assert applied.touched[expected].case.case_json["notes"] == answer
                    expected_type = actual_type if expected == replacement else "household"
                    assert applied.touched[expected].case.type == expected_type
                    assert MEMBER not in applied.touched
                    evidence.append({**summary, "caseId": expected, "submission": payload.decode()})
            write_evidence(f"shared-primary-{variant}-{stage}", evidence)

        save_shared()
        worker("hq-source")
        later = republish_linked_form(
            author, BASE, app_id, 1, 0, "/data/notes", "replace-primary-case",
            capture_source=lambda source: write_evidence(f"shared-primary-{variant}-reader-source", source),
        )
        save_shared()
        worker("nova-reopened")
        later()


def republish_linked_form(
    authoring, base, app_id, menu, form, question, journey,
    *, capture_source=None, capture_application=None, capture_later_source=None,
    extra_mutations=None, module_order=None, first_edit=None, reader_username="linked-write-reader@example.com",
):
    from corehq import privileges
    from proof.editors import vellum
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain

    unit = authoring.state

    def identities():
        return [(module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
                for module in operations.held_app(unit, app_id).modules]

    original = identities()
    form_id, form_xmlns = original[menu][1][form]
    form_key = json.dumps(["form", form_xmlns], ensure_ascii=False, separators=(",", ":"))
    published_order = original if module_order is None else [original[index] for index in module_order]
    published_menu = menu if module_order is None else module_order.index(menu)
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        with authoring.step("linked-write-reader"):
            credential = operations.seed_api_user(unit, reader_username, edit_locations=True)

    def read(stage, **extra):
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(authoring, app_id, credential)
            project, media = retain.project_data_reads(authoring, app_id, credential)
        source = retain.reading_input(answers, project, media, base, claims="full")
        if stage == "source" and capture_source:
            capture_source(source)
        if stage == "later-HQ-edit" and capture_later_source:
            capture_later_source(source)
        [result] = retain.run_bundle([{
            "id": f"linked-case-{journey}-{stage}", "mode": "first-read", "input": source,
            "holds": [
                {"key": "app", "pointer": "", "value": None},
                {"key": form_key, "pointer": "/uuid", "value": None},
            ], **extra,
        }])
        assert result["kind"] == "read", result.get("findings")
        doc = result["held"][0]["found"]
        return {key: value for key, value in doc.items() if key not in {"fieldParent", "refIndex"}}, result

    source, imported = read("source")
    visit = imported["held"][1]["found"]
    assert visit in source["forms"], imported["held"][1]
    field_id = visit
    for segment in question.split("/")[2:]:
        [field_id] = [field for field in source["fieldOrder"][field_id]
                      if source["fields"][field]["id"] == segment]
    edit, patch = first_edit or (
        "Record the visit for the linked case",
        {"label": {"parts": [{"kind": "text", "text": "Record the visit for the linked case"}]}},
    )
    _, edited = read("nova-edit", emitApplication={
        "appId": app_id, "domain": unit.domain, "mutations": [{
            "kind": "updateField", "uuid": field_id, "targetKind": source["fields"][field_id]["kind"],
            "patch": patch,
        }, *(extra_mutations(source) if extra_mutations else ())],
    })
    application = edited["application"]
    if capture_application:
        capture_application(application)
    with authoring.step("linked-write-first-publish"):
        result = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
    assert result.status == 200 and result.response["success"], result
    assert edit in ops.builder_save(authoring, app_id, published_menu, form).stored_source
    assert identities() == published_order
    published, _ = read("published")

    def later_review(later_edit=None):
        title = "Record the scheduled visit for the linked case"
        later = vellum.fresh_open_and_save(authoring.driver, unit, app_id, form_id, edit={
            "way": "builder-model", "path": question, "label": title,
        })
        assert later.loaded and later.saved and not later.page_errors
        if later_edit is not None:
            later_edit()
        _, reviewed = read("later-HQ-edit", expected=published, reviewChanges=True)
        assert reviewed["review"]["kind"] == "changes", reviewed["review"]
        assert reviewed["review"]["target"]["fields"][field_id]["label"] == {
            "parts": [{"kind": "text", "text": title}],
        }
        assert identities() == published_order
        return reviewed["review"]["target"]

    return later_review


@pytest.mark.parametrize("advanced", [False, True], ids=["basic-own", "advanced-load-and-open"])
def test_case_management_preserves_long_case_keys_outside_the_dictionary(hq, core_runner, editor_driver, tmp_path, advanced):
    from unittest.mock import patch

    from corehq.apps.app_manager.models import AdvancedOpenCaseAction, CaseIndex, ConditionalCaseUpdate, FormActionCondition
    from corehq.apps.app_manager.tasks import refresh_data_dictionary_from_app
    from django.db import DataError, transaction

    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.matrix.bases import _pages

    menu, position = (1, 0)
    base = BASE if advanced else BASIC
    question = "/data/notes" if advanced else "/data/status_note"
    changed_case = HOUSEHOLD if advanced else MEMBER
    answer = "Check the household’s visit"
    key = "k" * 256
    open_key = "o" * 1_024

    with hq_check(base.configuration) as (state, record), patch.object(refresh_data_dictionary_from_app, "apply_async") as queued:
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        for location in base.vellum:
            ops.builder_save(author, app_id, *location)

        if advanced:
            def configure(app):
                actions = app.get_module(menu).get_form(position).actions
                actions.load_update_cases[0].case_properties[key] = ConditionalCaseUpdate(question_path=question)
                actions.open_cases.append(AdvancedOpenCaseAction(
                    case_tag="open_observation", case_type="member",
                    open_condition=FormActionCondition(type="always"),
                    name_update=ConditionalCaseUpdate(question_path=question),
                    case_indices=[CaseIndex(tag=HOUSEHOLD_LOAD, reference_id="parent", relationship="child")],
                    case_properties={open_key: ConditionalCaseUpdate(question_path=question)},
                ))
            _pages.change_app_model(author, app_id, "map the new and selected case properties", configure)
        else:
            _pages.save_case_management(
                author, app_id, menu, position, what="map the case property",
                diff={"update_case": {"add": {key: [{"question_path": question, "update_mode": "always"}]}}},
            )

        original = operations.held_app(state, app_id).get_module(menu).get_form(position)
        page = pages.ADVANCED_CASE_MANAGEMENT if advanced else pages.CASE_MANAGEMENT
        queued.reset_mock()
        saved = pages.fresh_section_save(editor_driver, state, page, app_id, original.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        assert any(call.args[0] == (state.domain, app_id) for call in queued.call_args_list)
        with pytest.raises(DataError, match=r"character varying\(255\)") as refused, transaction.atomic():
            refresh_data_dictionary_from_app.run(state.domain, app_id)
        write_evidence("case-dictionary-refresh", str(refused.value))

        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for block in _seed():
            restore.append(etree.fromstring(block.encode()))

        def worker(stage):
            with state.fork():
                form = operations.held_app(state, app_id).get_module(menu).get_form(position)
                assert form.xmlns == original.xmlns
                mappings = form.actions.load_update_cases[0].case_properties if advanced else form.actions.update_case.update
                assert mappings[key].question_path == question
                if advanced:
                    assert form.actions.open_cases[0].case_properties[open_key].question_path == question
                built = compare.build(state, app_id, record)
                assert not built.errors, built.errors
                values = load_answer_table()
                values["novaKinds"]["case-key-answer"] = [answer]
                with admitted(core_runner, arrange(built.files, tmp_path / stage)) as opened:
                    assert opened["admitted"], opened["problems"]
                    walk = core_runner.session(opened["app"], restore=etree.tostring(restore), answer_table=values,
                                               question_kinds={question: "case-key-answer"})
                runs = [run for run in walk["runs"] if (step := form_step(run)) and step.get("xmlns") == original.xmlns]
                assert runs and all(run["end"] == "submitted" for run in runs), [
                    (run.get("command"), run["end"], run.get("refusal")) for run in walk["runs"]
                ]
                payload, _ = unmarked_submission(runs[0])
                root = etree.fromstring(payload)
                [modified] = [block for block in root.iter(f"{CASE}case") if block.findtext(f"{CASE}update/{CASE}{key}") == answer]
                assert modified.get("case_id") == changed_case
                seed = operations.process_case_blocks(state, _submission(*_seed()))
                assert seed.refusal is None
                applied = operations.process_case_blocks(state, payload, cases=[one.case for one in seed.touched.values()])
                assert applied.refusal is None
                assert applied.touched[changed_case].case.case_json[key] == answer
                if advanced:
                    [opened] = [block for block in root.iter(f"{CASE}case") if block.findtext(f"{CASE}update/{CASE}{open_key}") == answer]
                    assert opened.findtext(f"{CASE}index/{CASE}parent") == HOUSEHOLD
                    assert applied.touched[opened.get("case_id")].case.case_json[open_key] == answer
                write_evidence(f"long-case-key-{stage}", {"submission": payload.decode(), "form": form.source})

        worker("source")
        later = republish_linked_form(author, base, app_id, menu, position, question, "long-case-key",
                                     capture_source=lambda data: write_evidence("reader-source", data))
        worker("published")
        later()


@pytest.mark.parametrize(
    ("base", "variant_name", "menu", "form_index", "origin_type", "index", "property_name", "question", "answer"),
    [
        pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "parent",
                     "last_member_visit", "/data/visited_on", "2026-01-30", id="advanced-parent"),
        pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "parent",
                     "last_member_visit", "/data/visited_on", "2026-01-30T16:37:09.125Z", id="advanced-parent-calendar-day"),
        pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "parent",
                     "last_member_visit", "/data/notes", "clock", id="advanced-parent-hidden-clock"),
        pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "parent",
                     "last_member_visit", "/data/notes", "007", id="advanced-parent-hidden-text"),
        pytest.param(BASIC, "write-through-a-user-index", 1, 0, "member", "parent",
                     "status_note", "/data/status_note", "clock", id="basic-parent-hidden-clock"),
        pytest.param(BASIC, "write-through-a-user-index", 1, 0, "member", "parent",
                     "status_note", "/data/status_note", "007", id="basic-parent-hidden-text"),
        pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "parent",
                     "last_member_visit", "/data/visited_on", "2026-01-30", id="advanced-declared-parent"),
        pytest.param(BASIC, "write-through-a-user-index", 1, 0, "member", "parent",
                     "status_note", "/data/status_note", "One visit", id="basic-declared-parent"),
        pytest.param(BASIC, "write-through-an-unfixed-parent", 0, 1, "household", "parent",
                     "members", "/data/members", "7", id="basic-close-linked-parent"),
        pytest.param(BASE, "first-load-writes-through-worker-index", 1, 0, "household", "user",
                     "last_member_visit", "/data/visited_on", "2026-01-30", id="advanced-user"),
        pytest.param(BASIC, "write-through-an-unfixed-parent", 0, 1, "household", "parent",
                     "members", "/data/members", "7", id="basic-parent"),
        pytest.param(BASIC, "whole-number-through-the-user-link", 0, 1, "household", "user",
                     "members", "/data/members", "7", id="basic-user-number"),
        pytest.param(BASIC, "write-through-user-then-parent", 1, 0, "member", "user/parent",
                     "status_note", "/data/status_note", "One visit", id="basic-user-parent"),
        pytest.param(BASIC, "write-through-an-unfixed-host", 0, 1, "household", "host",
                     "members", "/data/members", "7", id="basic-host"),
        pytest.param(BASIC, "write-through-parent-user-host-user", 0, 1, "household", "parent/user/host/user",
                     "members", "/data/members", "7", id="basic-long-path"),
        pytest.param(BASE, "first-load-write-through-user-then-parent", 1, 0, "household", "user/parent",
                     "last_member_visit", "/data/visited_on", "2026-01-30", id="advanced-user-parent"),
        pytest.param(BASE, "first-load-write-through-an-unfixed-host", 1, 0, "household", "host",
                     "last_member_visit", "/data/visited_on", "2026-01-30", id="advanced-host"),
        pytest.param(BASE, "first-load-write-through-host-user-parent-host", 1, 0, "household", "host/user/parent/host",
                     "last_member_visit", "/data/visited_on", "2026-01-30", id="advanced-long-path"),
        pytest.param(BASIC, "write-through-a-user-index", 1, 0, "member", "user",
                     "status_note", "/data/status_note", "One visit", id="basic-user"),
        pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "visit-team/caregiver",
                     "last_member_visit", "/data/visited_on", "2026-01-30", id="advanced-named-connections"),
        pytest.param(BASIC, "write-through-user-then-parent", 1, 0, "member", "user/parent",
                     "name", "/data/status_note", "  ", id="basic-linked-retained-blank-name"),
        pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "parent",
                     "name", "/data/notes", "  ", id="advanced-linked-retained-blank-name"),
        *(pytest.param(BASIC, "write-through-user-then-parent", 1, 0, "member", "user/parent", prop,
                       "/data/status_note", "team-7", id=f"basic-linked-{prop}")
          for prop in ("name", "owner_id", "external_id", "location_id", "hq_user_id")),
        *(pytest.param(BASE, "first-load-writes-through-an-unbound-parent", 1, 0, "household", "parent", prop,
                       "/data/visited_on", "2026-01-30", id=f"advanced-linked-{prop}")
          for prop in ("name", "owner_id", "external_id", "location_id", "hq_user_id")),
    ],
)
def test_an_unbound_index_uses_the_restored_target_and_refuses_a_missing_link(
    hq, core_runner, editor_driver, tmp_path, request, base, variant_name, menu, form_index,
    origin_type, index, property_name, question, answer,
):
    """The saved action names the index. The restored case determines its destination."""
    variant = next(one for one in registry.load_variants() if one.id == f"{base.id}/{variant_name}")
    assert variant.change["op"] == "set-json"
    origin = MEMBER if origin_type == "member" else HOUSEHOLD
    journey = request.node.callspec.id
    close_selected = journey == "basic-close-linked-parent"
    calendar_day = journey == "advanced-parent-calendar-day"
    hidden_clock = journey.endswith(("-hidden-clock", "-hidden-text"))
    clock = "2026-01-30T16:37:09.125Z"

    def seed(target_type, linked_id):
        # The route is an ordered walk through actual restored rows. A
        # missing final edge leaves the intermediate case present.
        hops = index.split("/")
        intermediates = []
        final_id, final_type = linked_id, target_type
        edge = ""
        for position in reversed(range(len(hops))):
            name = hops[position]
            label = "district" if position == len(hops) - 1 else final_type
            edge = "" if final_type is None else f'<{name} case_type="{label}">{final_id}</{name}>'
            if position:
                final_id, final_type = f"linked-waypoint-{position}", "waypoint"
                intermediates.append(_case(final_id, _create(final_type, "Waypoint")
                                           + (f"<index>{edge}</index>" if edge else "")))
        if origin == MEMBER:
            parent = "" if hops[0] == "parent" else f'<parent case_type="household">{HOUSEHOLD}</parent>'
            member_indices = f"<index>{parent}{edge}</index>" if parent or edge else ""
            blocks = [
                _case(HOUSEHOLD, _create("household", "Selected household")),
                _case(MEMBER, _create("member", "Selected member") + member_indices),
            ]
        else:
            blocks = [
                _case(HOUSEHOLD, _create("household", "Selected household")
                      + (f"<index>{edge}</index>" if edge else "")),
                _case(MEMBER, _create("member", "Selected member")
                      + f'<index><parent case_type="household">{HOUSEHOLD}</parent></index>'),
            ]
        return [*blocks, *intermediates, _case(DISTRICT, _create(target_type or "district", "Linked case")),
                _case(OTHER, _create(target_type or "district", "Second candidate")), worker_record()]

    with hq_check(base.configuration) as (unit, _):
        authoring = Authoring(unit, {}, base.id, editor_driver, unit.operation)
        app_id = base.build(authoring)
        for position in base.vellum:
            ops.builder_save(authoring, app_id, *position)
        if journey == "advanced-declared-parent":
            registry.named_change("first_load_writes_through_declared_parent")(authoring, app_id)
        if close_selected:
            ops.set_json(authoring, app_id, f"/modules/{menu}/forms/{form_index}/actions/close_case/condition/type", "always")
        pointer = variant.change["pointer"]
        case_column = {"name": "name", "owner_id": "owner_id", "external_id": "external_id",
                       "location_id": "location_id", "hq_user_id": "external_id"}.get(property_name)
        pointer = pointer.rsplit("/", 1)[0] + "/" + "~1".join([*index.split("/"), property_name])
        value = variant.change["value"]
        retained_trim = property_name == "name" and answer == "  "
        expected_value = answer.strip() if retained_trim else answer
        if calendar_day:
            from datetime import datetime

            def make_date_time(root, _form):
                [bind] = root.xpath("//*[local-name()='bind'][@nodeset=$path]", path=question)
                bind.set("type", "xsd:dateTime")

            ops.set_form_source(authoring, app_id, menu, form_index, make_date_time,
                                what="a date and time question provides the day of the visit")
            result = ops.builder_save(authoring, app_id, menu, form_index)
            assert result.saved and not result.form_errors, result
            expected_value = datetime.fromisoformat(answer).strftime("%Y-%m-%d")
        if hidden_clock:
            def add_hidden_clock(root, _form):
                [model] = root.xpath("//*[local-name()='model']")
                [data] = model.xpath("./*[local-name()='instance' and not(@id)]/*")
                etree.SubElement(data, f"{{{etree.QName(data).namespace}}}recorded_at")
                etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind", {
                    "nodeset": "/data/recorded_at",
                    "type": "xsd:dateTime",
                    "calculate": f"if({question} = 'clock', now(), {question})",
                })

            ops.set_form_source(authoring, app_id, menu, form_index, add_hidden_clock,
                                what="save the actual kind of a typed hidden result")
            result = ops.builder_save(authoring, app_id, menu, form_index)
            assert result.saved and not result.form_errors, result
            value = {**value, "question_path": "/data/recorded_at"}
            if answer == "clock":
                expected_value = clock.split("T", 1)[0]
        if retained_trim:
            leaf = question.rsplit("/", 1)[-1]
            hidden = f"/data/nova_trimmed_{leaf}"
            vellum_namespace = "http://commcarehq.org/xforms/vellum"
            strip_spaces = r"'^[\x00-\x20]+|[\x00-\x20]+$'"

            def add_trimmed_name(root, _form):
                [model] = root.xpath("//*[local-name()='model']")
                [data] = model.xpath("./*[local-name()='instance' and not(@id)]/*")
                [visible] = model.xpath("./*[local-name()='bind' and @nodeset=$path]", path=question)
                [node] = data.xpath("./*[local-name()=$leaf]", leaf=leaf)
                node.addnext(etree.Element(f"{{{etree.QName(data).namespace}}}nova_trimmed_{leaf}"))
                visible.set("constraint", f"string-length(replace(., {strip_spaces}, '')) <= 255 and . != 'blocked'")
                visible.addnext(etree.Element(
                    visible.tag, nodeset=hidden, relevant=f"count({question}) > 0",
                    calculate=f"replace({question}, {strip_spaces}, '')",
                    attrib={
                        f"{{{vellum_namespace}}}nodeset": f"#form/nova_trimmed_{leaf}",
                        f"{{{vellum_namespace}}}relevant": f"count(#form/{leaf}) > 0",
                        f"{{{vellum_namespace}}}calculate": f"replace(#form/{leaf}, {strip_spaces}, '')",
                    },
                ))

            ops.set_form_source(authoring, app_id, menu, form_index, add_trimmed_name,
                                what="save a trimmed case-name value with its own visible validation")
            value = {**value, "question_path": hidden}
        ops.set_json(authoring, app_id, pointer, value)
        from proof.editors import pages
        form_id = operations.held_app(unit, app_id).get_module(menu).get_form(form_index).unique_id
        page = pages.ADVANCED_CASE_MANAGEMENT if base == BASE else pages.CASE_MANAGEMENT
        saved = pages.fresh_section_save(editor_driver, unit, page, app_id, form_id)
        assert saved.save and saved.save.status == 200 and not saved.refused and not saved.run["pageErrors"], saved
        later_review = None
        for phase in ("source", "published"):
            if phase == "published":
                from proof.editors.conftest import write_evidence
                later_review = republish_linked_form(
                    authoring, base, app_id, menu, form_index, question, journey,
                    **({"capture_source": lambda source: write_evidence(f"linked-case-update-{journey}-source", source)}
                       if calendar_day or hidden_clock else {}),
                )
                saved = pages.fresh_section_save(editor_driver, unit, page, app_id, form_id)
                assert saved.save and saved.save.status == 200 and not saved.refused and not saved.run["pageErrors"], saved
            visit = operations.held_app(unit, app_id).get_module(menu).get_form(form_index)
            built = compare.build(unit, app_id, unit.record)
            assert not built.errors, built.errors

            table = load_answer_table()
            table["novaKinds"]["answer-for-index-write"] = [answer]
            with admitted(core_runner, arrange(built.files, tmp_path / variant_name / phase)) as application:
                assert application["admitted"], application["problems"]
                for target_type, linked_id in (("district", DISTRICT), ("district", OTHER), ("outreach", OTHER), (None, None)):
                    unrelated_id = OTHER if linked_id == DISTRICT else DISTRICT
                    blocks = seed(target_type, linked_id)
                    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                    for block in blocks:
                        restore.append(etree.fromstring(block.encode()))
                    walk = core_runner.session(
                        application["app"], restore=etree.tostring(restore), answer_table=table,
                        question_kinds={question: "answer-for-index-write"},
                        **({"clock": clock} if hidden_clock else {}),
                    )
                    runs = [run for run in walk["runs"]
                            if (step := form_step(run)) and step.get("xmlns") == visit.xmlns]
                    assert runs, walk
                    if target_type is None:
                        assert all(run["end"] == "submission-refused" for run in runs), runs
                        assert all(form_step(run)["processing"]["class"] == "org.javarosa.xml.util.InvalidStructureException"
                                   for run in runs), runs
                        continue
                    assert all(run["end"] == "submitted" for run in runs), runs
                    submission, _ = unmarked_submission(runs[0])
                    root = etree.fromstring(submission)
                    if calendar_day:
                        assert root.findtext(f"{{*}}{question.rsplit('/', 1)[1]}") == answer
                    if hidden_clock:
                        from datetime import datetime

                        hidden = root.findtext("{*}recorded_at")
                        if answer == "clock":
                            assert datetime.fromisoformat(hidden) == datetime.fromisoformat(clock)
                        else:
                            assert hidden == answer
                    (update,) = root.findall(f".//{CASE}case[@case_id='{linked_id}']/{CASE}update")
                    wire_property = "case_name" if property_name == "name" else property_name
                    assert update.findtext(f"{CASE}{wire_property}") == expected_value
                    assert not root.findall(f".//{CASE}case[@case_id='{unrelated_id}']")
                    server_blocks = seed(target_type, OTHER) if linked_id == DISTRICT else blocks
                    initial = operations.process_case_blocks(unit, _submission(*server_blocks))
                    assert initial.refusal is None
                    applied = operations.process_case_blocks(
                        unit, submission, cases=[entry.case for entry in initial.touched.values()],
                    )
                    assert applied.refusal is None
                    case = applied.touched[linked_id].case
                    if case_column:
                        assert getattr(case, case_column) == expected_value
                    if case_column is None or property_name == "hq_user_id":
                        assert case.case_json[property_name] == expected_value
                    assert unrelated_id not in applied.touched
                    if close_selected:
                        assert applied.touched[origin].case.closed
            from proof.editors.conftest import write_evidence
            write_evidence(f"linked-case-update-{journey}-{phase}", {
                "appId": app_id, "formId": visit.unique_id, "xmlns": visit.xmlns, "index": index,
                "answer": answer, "property": property_name, "targetTypes": ["district", "outreach"],
                "missingLink": "submission-refused",
                "repointedAfterOpening": "updates-the-restored-target",
            })
        later_review()


@pytest.mark.parametrize("scenario", [
    "custom-property", "worker-label-on-household", "retype-to-editor-label", "automatic-different-type",
    "automatic-custom-property", "automatic-retype-to-editor-label", "manual-retype-to-third-type",
    "automatic-native-update-and-link", "automatic-retype-and-native-link", "manual-retype-and-native-link",
    "automatic-native-update-close-and-link", "automatic-native-irrelevant-update-and-link",
    "automatic-native-link-shadowed-by-parent", "automatic-native-link-shadowed-by-parent-worker",
])
def test_save_to_case_uses_the_named_advanced_selection_independently_of_its_editor_label(
    hq, core_runner, editor_driver, tmp_path, scenario,
):
    from dataclasses import replace

    from corehq.apps.app_manager.models import (
        AdvancedOpenCaseAction, AutoSelectCase, CaseIndex, ConditionalCaseUpdate, FormActionCondition, LoadUpdateAction,
    )

    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_save_to_case_worker_condition import WORKER_CASE
    from proof.matrix.bases import _pages
    from proof.matrix.variants.questions import _block, _edit, _with_blocks

    automatic = scenario.startswith("automatic-")
    close = scenario == "automatic-different-type"
    retype = "retype" in scenario
    native_close = scenario == "automatic-native-update-close-and-link"
    absent = scenario == "automatic-native-irrelevant-update-and-link"
    shadowed = scenario.startswith("automatic-native-link-shadowed-by-parent")
    links_worker = scenario.endswith("-worker")
    inherited_case = WORKER_CASE if links_worker else HOUSEHOLD
    native_update = scenario == "automatic-native-update-and-link" or native_close or absent or shadowed
    menu = 2 if shadowed else 1
    note = "review_note" if shadowed else "notes"
    native = native_update or scenario.endswith("-retype-and-native-link")
    manual_native_link = scenario == "manual-retype-and-native-link"
    tag = "load_external_household" if automatic else MEMBER_LOAD if manual_native_link else HOUSEHOLD_LOAD
    selected_id = OTHER if automatic else MEMBER if manual_native_link else HOUSEHOLD
    linked_type = "member" if manual_native_link else "household"
    datum = f"case_id_{tag}"
    case_id = f"instance('commcaresession')/session/data/{datum}"
    case_type = "commcare-user" if scenario == "worker-label-on-household" else "household" if automatic else "member"
    destination = "district" if scenario in {"manual-retype-to-third-type", "manual-retype-and-native-link"} else case_type
    if close:
        block = _block("record_area", case_type, "<close/>", case_id)
    else:
        key = "case_type" if retype else "recorded_area"
        value = destination if retype else "Cedar district"
        block = _block(
            "record_area", case_type, f"<update><{key}/></update>", case_id,
            [(f"update/{key}", f'calculate="{value!r}"')],
        )
    configuration = replace(
        BASE.configuration,
        privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"} | ({"USERCASE"} if links_worker else set()),
    )
    with hq_check(configuration) as (unit, _):
        authoring = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(authoring)
        for position in BASE.vellum:
            ops.builder_save(authoring, app_id, *position)
        if native:
            def hidden_area(text):
                extra = '<bind nodeset="/data/native_note" relevant="false()" />' if absent else ""
                data = "<native_note />" if absent else ""
                return text.replace(f"<{note} />", f"<native_area />{data}<{note} />", 1).replace(
                    "<itext>", '<bind nodeset="/data/native_area" calculate="&apos;Cedar district&apos;" />'
                    + extra + "<itext>", 1,
                )
            _edit(authoring, app_id, "constant-area", hidden_area, menu=menu)
        if automatic or native:
            def configure_advanced_case_management(app):
                route = app.get_module(menu)
                if shadowed:
                    parent = app.get_module(1)
                    route.root_module_id = parent.unique_id
                    parent.get_form(0).actions.load_update_cases.append(LoadUpdateAction(
                        case_tag=tag, case_type="household",
                        auto_select=AutoSelectCase(mode="raw", value_key=repr(inherited_case)),
                    ))
                form = route.get_form(0)
                if automatic:
                    form.actions.load_update_cases.append(LoadUpdateAction(
                        case_tag=tag, case_type="household",
                        auto_select=AutoSelectCase(mode="raw", value_key=repr(OTHER)),
                        case_properties={
                            "native_area": ConditionalCaseUpdate(question_path="/data/native_area"),
                            **({"native_note": ConditionalCaseUpdate(question_path="/data/native_note")} if absent else {}),
                        } if native_update else {},
                        close_condition=FormActionCondition(type="always" if native_close else "never"),
                    ))
                if native:
                    form.actions.open_cases.append(AdvancedOpenCaseAction(
                        case_tag="open_observation", case_type="member",
                        open_condition=FormActionCondition(type="always"),
                        name_update=ConditionalCaseUpdate(question_path="/data/native_area"),
                        case_indices=[CaseIndex(tag=tag, reference_id="observed", relationship="child")],
                    ))

            _pages.change_app_model(authoring, app_id, "configure Advanced case changes", configure_advanced_case_management)
            form_id = operations.held_app(unit, app_id).get_module(menu).get_form(0).unique_id
            saved = pages.fresh_section_save(editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
        if not native_update:
            _edit(authoring, app_id, "record-area-on-selected-household", lambda text: _with_blocks(
                text, [block], data_before="<notes />", binds_before="<itext>", group_after="<h:body>",
            ), menu=1)
        original = operations.held_app(unit, app_id).get_module(menu).get_form(0)
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        seeded_cases = [*_seed(), *([worker_record()] if links_worker else [])]
        if absent:
            seeded_cases[1] = _case(
                OTHER, _create("district", "Unrelated district") + "<update><native_note>Prior note</native_note></update>",
            )
        for record in seeded_cases:
            restore.append(etree.fromstring(record.encode()))
        for phase in ("source", "published"):
            if phase == "published":
                def capture(source):
                    name = "advanced-direct-selection-source" if scenario == "custom-property" else f"advanced-direct-{scenario}-source"
                    write_evidence(name, source)

                later_review = republish_linked_form(
                    authoring, BASE, app_id, menu, 0, f"/data/{note}", f"advanced-selection-{scenario}",
                    capture_source=capture,
                )
            reopened = ops.builder_save(authoring, app_id, menu, 0)
            parsed = etree.fromstring(reopened.stored_source.encode())
            if not native_update:
                editor_type = parsed.xpath(
                    "//*[local-name()='record_area']/@v:case_type",
                    namespaces={"v": "http://commcarehq.org/xforms/vellum"},
                )
                assert editor_type == [case_type], reopened.stored_source
                target = "/data/nova_operations/record_area/case/@case_id"
                assert parsed.xpath("//*[local-name()='bind'][@nodeset=$target]/@calculate", target=target) == [case_id], reopened.stored_source
            built = compare.build(unit, app_id, unit.record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / phase)) as opened:
                assert opened["admitted"], opened["problems"]
                walked = core_runner.session(opened["app"], restore=etree.tostring(restore))
            matched = [run for run in walked["runs"]
                       if (step := form_step(run)) and step.get("xmlns") == original.xmlns]
            [entry] = [entry for entry in etree.fromstring(built.files["suite.xml"]).findall("entry")
                       if entry.findtext("form") == original.xmlns]
            datums = [datum.get("id") for datum in entry.findall("session/datum")]
            assert datum in datums, datums
            if shadowed:
                assert f"{datum}_None" in datums, datums
            summary = [{"end": run["end"], "processing": form_step(run).get("processing"),
                        "caseIds": [case.get("case_id") for case in etree.fromstring(
                            form_step(run)["submission"].encode(),
                        ).findall(f".//{CASE}case")] if "submission" in form_step(run) else []}
                       for run in matched]
            write_evidence(f"advanced-selection-{scenario}-walk-{phase}", {"datums": datums, "walk": matched})
            assert matched and all(run["end"] == "submitted" for run in matched), summary
            body, _ = unmarked_submission(matched[0])
            seeded = operations.process_case_blocks(unit, _submission(*seeded_cases))
            assert seeded.refusal is None
            applied = operations.process_case_blocks(
                unit, body, cases=[entry.case for entry in seeded.touched.values()],
            )
            assert applied.refusal is None
            selected = applied.touched[selected_id].case
            if native:
                assert selected.type == ("district" if native_update else destination)
                if native_update:
                    assert selected.case_json["native_area"] == "Cedar district"
                    assert selected.closed is native_close
                    if absent:
                        assert selected.case_json["native_note"] == "Prior note"
                        submitted = etree.fromstring(body if isinstance(body, bytes) else body.encode())
                        assert not submitted.xpath(".//*[local-name()='update']/*[local-name()='native_note']")
                else:
                    # The author placed the retype before the native index.
                    submitted = etree.fromstring(body if isinstance(body, bytes) else body.encode())
                    changed = submitted.xpath(
                        ".//*[local-name()='case'][@case_id=$id][*[local-name()='update']/*[local-name()='case_type']]",
                        id=selected_id,
                    )
                    linked = submitted.xpath(".//*[local-name()='case'][*[local-name()='index']/*[local-name()='observed']]")
                    assert len(changed) == len(linked) == 1
                    assert list(submitted.iter()).index(changed[0]) < list(submitted.iter()).index(linked[0])
                [observation] = [entry.case for case_id, entry in applied.touched.items()
                                 if case_id != MEMBER and entry.case.type == "member"]
                [link] = observation.indices
                link_target = inherited_case if shadowed else selected_id
                assert (link.identifier, link.referenced_id, link.referenced_type) == (
                    "observed", link_target, linked_type,
                )
                if shadowed:
                    assert inherited_case not in applied.touched
                assert observation.name == "Cedar district"
            elif close:
                assert selected.type == "district"
                assert selected.closed
                assert not applied.touched[HOUSEHOLD].case.closed
                assert not applied.touched[MEMBER].case.closed
            elif retype:
                assert selected.type == destination
                assert selected.name == ("Unrelated district" if automatic else "Selected household")
            else:
                assert selected.type == ("district" if automatic else "household")
                assert selected.case_json["recorded_area"] == "Cedar district"
            assert "recorded_area" not in applied.touched[MEMBER].case.case_json
            write_evidence(f"advanced-selection-{scenario}-{phase}", {
                "submission": body.decode() if isinstance(body, bytes) else body,
                "household": selected.case_json, "householdType": selected.type,
            })
        later_review()


def test_advanced_repeat_indexes_to_an_open_id_before_its_root_create(
    hq, core_runner, editor_driver, tmp_path,
):
    from corehq.apps.app_manager.models import (
        AdvancedOpenCaseAction, CaseIndex, ConditionalCaseUpdate, FormActionCondition,
    )

    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.matrix.bases import _pages
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    def with_members(name):
        form = XFormBuilder(name)
        form.new_question("visited_on", "Visited on", "date")
        form.new_question("age_seen", "Age on record", "int")
        form.new_question("notes", "Notes", "string")
        group = form.new_group("members", "New members", data_type="repeatGroup")
        group.new_question("member_name", "New member name", "string")
        return form.tostring(xml_declaration=True).decode()

    with hq_check(BASE.configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        ops.upload_form_source(author, app_id, 1, 0, with_members, "one member name per row")
        reopened = ops.builder_save(author, app_id, 1, 0)
        assert not reopened.question_errors(), reopened.question_errors()

        def open_household_and_members(app):
            form = app.get_module(1).get_form(0)
            form.actions.open_cases = [
                AdvancedOpenCaseAction(
                    case_tag="open_new_household", case_type="household",
                    open_condition=FormActionCondition(type="always"),
                    name_update=ConditionalCaseUpdate(question_path="/data/notes"),
                ),
                AdvancedOpenCaseAction(
                    case_tag="open_new_member", case_type="member",
                    repeat_context="/data/members",
                    open_condition=FormActionCondition(type="always"),
                    name_update=ConditionalCaseUpdate(question_path="/data/members/member_name"),
                    case_indices=[CaseIndex(tag="open_new_household", reference_id="parent", relationship="child")],
                ),
            ]

        _pages.change_app_model(author, app_id, "Open one household and its repeated members", open_household_and_members)
        visit = operations.held_app(unit, app_id).get_module(1).get_form(0)
        visit.validate_form()
        saved = pages.fresh_section_save(editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, visit.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for record in _seed():
            restore.append(etree.fromstring(record.encode()))
        seeded = operations.process_case_blocks(unit, _submission(*_seed()))
        assert seeded.refusal is None

        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    author, BASE, app_id, 1, 0, "/data/notes", "advanced-repeated-members-before-household",
                    capture_source=lambda saved: write_evidence("advanced-repeated-members-before-household-source", saved),
                )
            ops.builder_save(author, app_id, 1, 0)
            build = compare.build(unit, app_id, unit.record)
            assert not build.errors, build.errors
            with admitted(core_runner, arrange(build.files, tmp_path / phase)) as opened:
                assert opened["admitted"], opened["problems"]
                answers = load_answer_table()
                answers["repeats"]["add"] = 2
                answers["novaKinds"]["new-household-name"] = ["Maple household"]
                answers["novaKinds"]["new-member-name"] = ["Maple member"]
                walked = core_runner.session(
                    opened["app"], restore=etree.tostring(restore), answer_table=answers,
                    question_kinds={"/data/notes": "new-household-name", "/data/members/member_name": "new-member-name"},
                )
            matching = [run for run in walked["runs"] if (step := form_step(run)) and step.get("xmlns") == visit.xmlns]
            write_evidence(f"advanced-repeated-members-before-household-walk-{phase}", {"walk": matching})
            [run] = [run for run in matching if run["end"] == "submitted"]
            body, _ = unmarked_submission(run)
            submitted = etree.fromstring(body if isinstance(body, bytes) else body.encode())
            blocks = [block for block in submitted.iter(f"{CASE}case") if block.find(f"{CASE}create") is not None]
            assert [block.findtext(f"{CASE}create/{CASE}case_type") for block in blocks] == [
                "member", "member", "household",
            ]
            household_id = blocks[-1].get("case_id")
            member_ids = [block.get("case_id") for block in blocks[:2]]
            assert household_id and all(member_ids) and len(set([household_id, *member_ids])) == 3
            assert [block.findtext(f"{CASE}index/{CASE}parent") for block in blocks[:2]] == [household_id] * 2
            applied = operations.process_case_blocks(unit, body, cases=[item.case for item in seeded.touched.values()])
            assert applied.refusal is None
            assert applied.touched[household_id].case.name == "Maple household"
            for member_id in member_ids:
                member = applied.touched[member_id].case
                assert member.name == "Maple member"
                [link] = member.indices
                assert (link.identifier, link.referenced_type, link.referenced_id) == ("parent", "household", household_id)
        later_review()
