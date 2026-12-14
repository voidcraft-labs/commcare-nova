"""Case properties keep each writer’s submitted value across a Nova round trip."""

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step, person_cases
from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, registry, retain
from proof.matrix.author import READER
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission


CASE = "{http://commcarehq.org/case/transaction/v2}"
PERSON = "mixed-time-and-text"
CLOCK = "06:15:18.125"
NOTE = "Before sunrise"
PROPERTY = "arrival"


def _save_in_vellum(root, _form, calculation, *, before="clock", property_name=PROPERTY):
    """The Save to Case row writes its calculation through an untyped bind."""
    from proof.matrix.variants.questions import MENU_CASE, _block

    xf = "http://www.w3.org/2002/xforms"
    html = "http://www.w3.org/1999/xhtml"
    vellum = "http://commcarehq.org/xforms/vellum"
    model = root.find(f"{{{html}}}head/{{{xf}}}model")
    data = model.find(f"{{{xf}}}instance")[0]
    namespace = etree.QName(data).namespace
    block, binds = _block(
        f"record_{property_name}", "person", f"<update><{property_name}/></update>", MENU_CASE,
        [(f"update/{property_name}", f'calculate="{calculation}"')],
    )
    holder = etree.fromstring(
        f'<nova_operations xmlns="{namespace}" xmlns:vellum="{vellum}">{block}</nova_operations>'.encode()
    )
    data.insert(list(data).index(data.find(f"{{{namespace}}}{before}")), holder)
    model.insert(1, etree.Element(f"{{{xf}}}instance", id="commcaresession", src="jr://instance/session"))
    parsed = etree.fromstring(f'<binds xmlns="{xf}">{binds}</binds>'.encode())
    for bind in list(parsed):
        model.append(bind)
    etree.SubElement(root.find(f"{{{html}}}body"), f"{{{xf}}}group", ref="/data/nova_operations")


@pytest.mark.parametrize(
    "left_kind,right_kind,left_answer,left_saved,right_answer,right_saved",
    [
        ("time", "string", CLOCK, CLOCK, NOTE, NOTE),
        ("dateTime", "string", "2025-04-06T06:24:47.125Z", "2025-04-06", NOTE, NOTE),
        ("dateTime", "time", "2025-04-06T06:24:47.125Z", "2025-04-06", CLOCK, CLOCK),
        ("time", "string", CLOCK, CLOCK, "2025-04-06T00:24:47.125+05:30", "2025-04-05T18:54:47.125000Z"),
        ("select", "string", "2 1", "evening morning", NOTE, NOTE),
        ("select", "time", "2 1", "evening morning", CLOCK, CLOCK),
        ("decimal", "date", "-0.125", "-0.125", "2025-04-06", "2025-04-06"),
        ("geopoint", "int", "1.5 -2.75 0.0 4.25", "1.5 -2.75 0.0 4.25", "-1", "-1"),
        ("instant", "select", "2025-04-06T06:24:47.125Z", "2025-04-06T06:24:47.125000Z",
         "2 1", "evening morning"),
        ("instant", "string", "2025-04-06T06:24:47.125Z", "2025-04-06T06:24:47.125000Z", NOTE, NOTE),
        ("instant", "int", "2025-04-06T06:24:47.125Z", "2025-04-06T06:24:47.125000Z", "21", "21"),
        ("instant", "dateTime", "2025-04-06T06:24:47.125Z", "2025-04-06T06:24:47.125000Z",
         "2025-04-06T06:24:47.125Z", "2025-04-06"),
        ("save-to-case-day", "string", "2025-04-06T06:24:47.125Z", "2025-04-06", NOTE, NOTE),
        ("conditional-save", "string", "number", "6.25", NOTE, NOTE),
        ("conditional-save", "string", "day", "2025-04-06", NOTE, NOTE),
        ("conditional-values", "string", "0", "6.25", NOTE, NOTE),
        ("conditional-values", "string", "", "2025-04-06", NOTE, NOTE),
        ("select-datetime-parts", "string", "1 2", "2025-04-05T18:54:47.125000Z", NOTE, NOTE),
    ],
    ids=[
        "time-and-text", "day-and-text", "day-and-time", "time-and-offset-text",
        "multiple-choices-and-text", "multiple-choices-and-time", "decimal-and-day", "location-and-whole-number",
        "instant-and-multiple-choices", "instant-and-text", "instant-and-whole-number", "instant-and-day",
        "save-to-case-day-and-text",
        "conditional-save-number", "conditional-save-day",
        "conditional-truth-of-text-zero", "conditional-truth-of-computed-number",
        "multiple-choice-codes-form-received-datetime",
    ],
)
def test_mixed_clock_answers_keep_the_shared_case_value_after_a_nova_edit(
    hq, core_runner, editor_driver, tmp_path, request, left_kind, right_kind, left_answer, left_saved, right_answer, right_saved,
):
    from corehq import privileges
    from proof.matrix.bases.hq_case_management import SIBLING, _sibling_added, _source

    base = registry.base("hq-case-management")
    saved_in_vellum = left_kind in {"save-to-case-day", "conditional-save", "conditional-values"}
    configuration = Configuration(privileges={"VELLUM_SAVE_TO_CASE"}) if saved_in_vellum else Configuration()

    with hq_check(configuration) as (unit, record):
        author = Authoring(unit, {}, "mixed-time-and-text", operation=unit.operation, driver=editor_driver)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Arrival records")
        _pages.new_case_module(author, app_id, name="People", case_type="person")
        _pages.new_form(author, app_id, 0, case_action="update")
        keeps_instant = left_kind == "instant"
        left_id = "seen_at" if keeps_instant else "clock"
        control_kind = (
            "dateTime" if keeps_instant or left_kind == "save-to-case-day" else
            "string" if left_kind in {"conditional-save", "conditional-values"} else
            "select" if left_kind == "select-datetime-parts" else left_kind
        )
        left = (left_id, "Arrival time", control_kind)
        if left_kind == "select":
            left += ({"morning": "Morning", "evening": "Evening"},)
        if left_kind == "select-datetime-parts":
            left += ({"2025-04-06": "The day", "00:24:47.125+05:30": "The clock"},)
        left_path = f"/data/{SIBLING if keeps_instant else left_id}"
        right = ("note", "Arrival note", right_kind)
        if right_kind == "select":
            right += ({"morning": "Morning", "evening": "Evening"},)
        for index, source, settings in [
            (0, _source(("name", "Name", "string")), {"name_path": "/data/name"}),
            (1, _source(left), {} if saved_in_vellum else {"updates": {PROPERTY: left_path}}),
            (2, _source(right), {"updates": {PROPERTY: "/data/note"}}),
        ]:
            ops.upload_form_source(author, app_id, 0, index, source, f"arrival-{index}")
            if index == 1 and keeps_instant:
                ops.set_form_source(author, app_id, 0, index, _sibling_added, what="full-instant", label="save")
            if index == 1 and saved_in_vellum:
                calculation = {
                    "save-to-case-day": "/data/clock",
                    "conditional-save": "cond(/data/clock = 'number', 6.25, /data/clock = 'day', date('2025-04-06'), '007')",
                    # Nonempty text is true even when it spells zero. A
                    # tiny number is false and a nonzero number is true.
                    "conditional-values": "cond(/data/clock, 6.25, 0.000000000001, 'tiny', 0.5 - 0.25, date('2025-04-06'), '007')",
                }[left_kind]
                ops.set_form_source(
                    author, app_id, 0, index, lambda root, form: _save_in_vellum(root, form, calculation),
                    what="arrival-update", label="save",
                )
            saved = ops.builder_save(author, app_id, 0, index)
            if index == 1 and saved_in_vellum:
                assert 'vellum:role="SaveToCase"' in saved.stored_source
                assert "/data/nova_operations/record_arrival/case/@case_id" in saved.stored_source
            _pages.save_case_actions(author, app_id, 0, index, **settings)

        def identities():
            module = operations.held_app(unit, app_id).get_module(0)
            return module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms]

        original = identities()

        def assert_case_writes(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            table = load_answer_table()
            table["novaKinds"]["arrival-clock"] = [left_answer]
            table["novaKinds"]["arrival-note"] = [right_answer]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                trace = core_runner.session(
                    admission["app"],
                    restore=person_cases(TEMPLATE_RESTORE.read_bytes(), [PERSON]),
                    answer_table=table,
                    question_kinds={f"/data/{left_id}": "arrival-clock", "/data/note": "arrival-note"},
                )
            result = []
            left_submitted = left_answer if keeps_instant and stage == "hq-source" else left_saved
            if left_kind == "select-datetime-parts":
                left_submitted = "2025-04-06 00:24:47.125+05:30"
            right_submitted = right_saved if right_kind in {"dateTime", "select"} else right_answer
            for (_, namespace), answer, server_value in zip(
                original[1][1:], (left_submitted, right_submitted), (left_saved, right_saved), strict=True,
            ):
                [walk] = [
                    run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == namespace
                ]
                if walk["end"] != "submitted":
                    write_evidence(f"mixed-clock-{request.node.callspec.id}-{stage}-worker-stop", {
                        "walk": walk,
                        "forms": {path: xml.decode() if isinstance(xml, bytes) else xml
                                  for path, xml in built.files.items() if path.endswith(("forms-1.xml", "suite.xml"))},
                    })
                assert walk["end"] == "submitted", form_step(walk).get("processing", walk)
                submission, _ = unmarked_submission(walk)
                root = etree.fromstring(submission)
                values = [
                    node.text for case in root.findall(f".//{CASE}case[@case_id='{PERSON}']")
                    for node in case.findall(f"{CASE}update/{CASE}{PROPERTY}")
                ]
                assert values == [answer], etree.tostring(root, encoding="unicode")
                initial = operations.process_case_blocks(unit, _submission(_case(PERSON, _create("person", "Person"))))
                assert initial.refusal is None, initial.refusal
                saved = operations.process_case_blocks(
                    unit, submission, cases=[value.case for value in initial.touched.values()],
                )
                assert saved.refusal is None, saved.refusal
                assert saved.touched[PERSON].case.case_json[PROPERTY] == server_value
                result.append({"submitted": answer, "stored": server_value})
            return result

        before = assert_case_writes("hq-source")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("seed-round-trip-reader"):
                credential = operations.seed_api_user(unit, READER, edit_locations=True)

        def read_source():
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                captured = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(captured, data, media, base, claims="full")

        source = read_source()
        write_evidence(f"mixed-clock-case-writes-{request.node.callspec.id}-hq-source", source)
        reading = {
            "id": f"mixed-clock-{request.node.callspec.id}",
            "mode": "first-read",
            "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        [read] = retain.run_bundle([reading])
        assert read["kind"] == "read", read.get("findings")
        doc = read["held"][0]["found"]
        [arrival] = [prop for case in doc["caseTypes"] for prop in case["properties"] if prop["name"] == PROPERTY]
        assert arrival.get("data_type", "text") == "text", arrival
        if keeps_instant:
            assert "date-and-time-saved-as-hq-stores-it" in read["firstPublish"], read["firstPublish"]
        [note] = [uuid for uuid, field in doc["fields"].items() if field["id"] == "note"]
        updated = "Describe the arrival"
        [published] = retain.run_bundle([{
            **reading,
            "id": "time-and-text-after-nova-edit",
            "emitApplication": {"appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateField", "uuid": note,
                "targetKind": {"time": "time", "dateTime": "datetime", "int": "int", "date": "date",
                               "select": "multi_select"}.get(right_kind, "text"),
                "patch": {"label": {"parts": [{"kind": "text", "text": updated}]}},
            }]},
        }])
        assert published["kind"] == "read", published.get("findings")
        application = published["application"]
        with author.step("arrival-nova-upload"):
            reply = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert reply.status == 200 and reply.response["success"], reply
        assert identities() == original
        for form_index, (form_id, _) in enumerate(original[1][1:], start=1):
            opened = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form_id)
            assert opened.save and opened.save.status == 200 and not opened.refused, opened
            saved = ops.builder_save(author, app_id, 0, form_index)
            if form_index == 2:
                assert updated in saved.stored_source, saved.stored_source
        assert identities() == original
        after = assert_case_writes("same-app-reopened")
        assert [value["stored"] for value in after] == [value["stored"] for value in before]
        if not keeps_instant:
            assert after == before
        [republished] = retain.run_bundle([{**reading, "id": "arrival-published", "input": read_source()}])
        assert republished["kind"] == "read", republished.get("findings")
        baseline = {
            key: value for key, value in republished["held"][0]["found"].items()
            if key not in {"fieldParent", "refIndex"}
        }
        later_label = "Explain when the visit happened"
        ops.builder_save(author, app_id, 0, 2, edit={
            "path": "/data/note", "label": later_label, "way": "builder-model",
        })
        [changed] = retain.run_bundle([{
            **reading, "id": "arrival-hq-edit", "input": read_source(),
            "expected": baseline, "reviewChanges": True,
        }])
        assert changed["kind"] == "read", changed.get("findings")
        review = changed["review"]
        assert review["kind"] == "changes", review
        [reviewed] = [field for field in review["target"]["fields"].values() if field["id"] == "note"]
        assert reviewed["label"]["parts"] == [{"kind": "text", "text": later_label}], reviewed
        write_evidence(f"mixed-clock-case-writes-{request.node.callspec.id}-effects", {
            "values": before, "sameApplication": True, "reviewedLabel": later_label,
        })


def test_one_hidden_writer_keeps_each_of_its_native_case_value_shapes(hq, core_runner, editor_driver, tmp_path):
    """A single changing calculation can have several native result types."""
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq.seams import build_seams
    from proof.matrix.bases.hq_case_management import _source

    config = Configuration()
    base = registry.base("hq-case-management")
    cases = [
        ("number", "-0.125"),
        ("day", "2025-04-06"),
        ("text", "007"),
    ]
    with hq_check(config) as (unit, record):
        author = Authoring(unit, {}, "hidden-arrival-writer", operation=unit.operation, driver=editor_driver)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Arrival records")
        _pages.new_case_module(author, app_id, name="People", case_type="person")
        ops.upload_form_source(author, app_id, 0, 0, _source(("name", "Name", "string")), "name")
        registration = ops.builder_save(author, app_id, 0, 0)
        assert registration.loaded and registration.saved and not registration.form_errors, registration
        _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/name")
        ops.upload_form_source(author, app_id, 0, 1, _source(("value_kind", "Arrival method", "string")), "arrival-value-kind")

        def hidden(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance'][1]/*")
            namespace = etree.QName(data).namespace
            xf = etree.QName(model).namespace
            etree.SubElement(data, f"{{{namespace}}}arrival")
            etree.SubElement(model, f"{{{xf}}}bind", {
                "nodeset": "/data/arrival",
                "calculate": "if(/data/value_kind = 'number', -0.125, if(/data/value_kind = 'day', date('2025-04-06'), '007'))",
            })

        ops.set_form_source(author, app_id, 0, 1, hidden, what="one mixed hidden writer")
        visit = ops.builder_save(author, app_id, 0, 1)
        assert visit.loaded and visit.saved and not visit.form_errors, visit
        _pages.save_case_actions(author, app_id, 0, 1, updates={PROPERTY: "/data/arrival"})
        form = operations.held_app(unit, app_id).get_module(0).get_form(1)

        def observe(stage):
            with build_seams():
                app = operations.held_app(unit, app_id)
                assert not (errors := app.validate_app()), [
                    (entry.get("type"), str(entry.get("message"))) for entry in errors
                ]
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            outcomes = {}
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as installation:
                assert installation["admitted"], installation["problems"]
                for answer, expected in cases:
                    table = load_answer_table()
                    table["novaKinds"]["arrival-source"] = [answer]
                    trace = core_runner.session(
                        installation["app"],
                        restore=person_cases(TEMPLATE_RESTORE.read_bytes(), [PERSON]),
                        answer_table=table,
                        question_kinds={"/data/value_kind": "arrival-source"},
                    )
                    [walk] = [
                        run for run in trace["runs"]
                        if (step := form_step(run)) and step.get("xmlns") == form.xmlns
                    ]
                    assert walk["end"] == "submitted", walk
                    instance, _ = unmarked_submission(walk)
                    root = etree.fromstring(instance)
                    assert root.findtext(f".//{CASE}case[@case_id='{PERSON}']/{CASE}update/{CASE}{PROPERTY}") == expected
                    seed = operations.process_case_blocks(unit, _submission(_case(PERSON, _create("person", "Person"))))
                    assert seed.refusal is None, seed.refusal
                    saved = operations.process_case_blocks(unit, instance, cases=[seed.touched[PERSON].case])
                    assert saved.refusal is None, saved.refusal
                    assert saved.touched[PERSON].case.case_json[PROPERTY] == expected
                    outcomes[answer] = expected
            write_evidence(f"one-hidden-arrival-writer-{stage}", outcomes)

        observe("hq-source")
        review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/value_kind", "one-mixed-hidden-writer",
            capture_source=lambda source: write_evidence("one-hidden-arrival-writer-source", source),
        )
        observe("published")
        review()


def test_a_linked_calendar_day_and_direct_text_share_the_property(
    hq, core_runner, editor_driver, tmp_path,
):
    from proof.editors.test_first_advanced_parent_write import (
        HOUSEHOLD, MEMBER, OTHER, republish_linked_form, worker_record,
    )
    from proof.matrix.bases.hq_case_management import BASE, _source

    day = "2025-04-05"
    instant = f"{day}T23:24:47.125Z"
    member_question = "/data/status_note"
    household_question = "/data/visit_note"
    rows = [
        _case(HOUSEHOLD, _create("household", "Selected household")),
        _case(MEMBER, _create("member", "Selected member") +
              f'<index><parent case_type="household">{HOUSEHOLD}</parent></index>'),
        _case(OTHER, _create("household", "Unrelated household")),
        worker_record(),
    ]
    with hq_check(BASE.configuration) as (unit, record):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        ops.upload_form_source(
            author, app_id, 1, 0, _source(("status_note", "Visited at", "dateTime")), "linked-day-question",
        )
        _pages.save_case_actions(author, app_id, 1, 0, updates={f"parent/{PROPERTY}": member_question})
        _pages.save_case_actions(author, app_id, 0, 1, updates={PROPERTY: household_question})
        for menu, form in ((1, 0), (0, 1)):
            ops.builder_save(author, app_id, menu, form)
            form_id = operations.held_app(unit, app_id).get_module(menu).get_form(form).unique_id
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved

        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for block in rows:
            restore.append(etree.fromstring(block.encode()))

        def observe(stage):
            app = operations.held_app(unit, app_id)
            witness = [
                (app.get_module(1).get_form(0).xmlns, instant, day),
                (app.get_module(0).get_form(1).xmlns, "007", "007"),
            ]
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            table = load_answer_table()
            table["novaKinds"]["linked-day-answer"] = [instant]
            table["novaKinds"]["direct-note-answer"] = ["007"]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                trace = core_runner.session(
                    opened["app"], restore=etree.tostring(restore), answer_table=table,
                    question_kinds={member_question: "linked-day-answer", household_question: "direct-note-answer"},
                    clock=instant,
                )
            observed = []
            initial = operations.process_case_blocks(unit, _submission(*rows))
            assert initial.refusal is None, initial.refusal
            cases = {case_id: entry.case for case_id, entry in initial.touched.items()}
            for namespace, entered, expected in witness:
                selected = [
                    run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == namespace
                ]
                assert selected, {
                    "expected": namespace,
                    "runs": [(run.get("command"), run["end"], form_step(run)) for run in trace["runs"]],
                }
                for walk in selected:
                    assert walk["end"] == "submitted", form_step(walk).get("processing", walk)
                path = f"{CASE}update/{CASE}{PROPERTY}"
                updates = []
                for walk in selected:
                    instance, _ = unmarked_submission(walk)
                    root = etree.fromstring(instance)
                    values = {
                        block.get("case_id"): block.findtext(path)
                        for block in root.findall(f".//{CASE}case")
                        if block.find(path) is not None
                    }
                    if HOUSEHOLD in values:
                        assert values == {HOUSEHOLD: expected}, values
                        updates.append(instance)
                    else:
                        # The Core walk can open the ordinary form for the
                        # unrelated household. The linked form has one route.
                        assert entered == "007" and values == {OTHER: expected}, values
                assert updates, (entered, selected)
                instance = updates[0]
                stored = operations.process_case_blocks(unit, instance, cases=cases.values())
                assert stored.refusal is None, stored.refusal
                assert stored.touched[HOUSEHOLD].case.case_json[PROPERTY] == expected
                assert OTHER not in stored.touched
                assert PROPERTY not in cases[MEMBER].case_json and PROPERTY not in cases[OTHER].case_json
                cases.update({key: value.case for key, value in stored.touched.items()})
                observed.append({"input": entered, "saved": expected, "case": HOUSEHOLD})
            write_evidence(f"mixed-linked-writers-{stage}", observed)

        observe("hq-source")
        review = republish_linked_form(
            author, BASE, app_id, 1, 0, member_question, "mixed-linked-writers",
            capture_source=lambda source: write_evidence("mixed-linked-writers-reader-source", source),
        )
        observe("same-app-reopened")
        review()


@pytest.mark.parametrize("writer", ["case-management", "conditional-save-to-case", "conditional-and-basic"])
def test_later_hq_writer_can_join_a_previously_declared_case_property(
    hq, core_runner, editor_driver, tmp_path, writer,
):
    """HQ changes either a Hidden Value or the answer beside a Save to Case calculation."""
    from corehq import privileges
    from proof.matrix.bases.hq_case_management import _source

    base = registry.base("hq-case-management")
    hidden_conditional = writer == "conditional-save-to-case"
    change_answer = writer == "conditional-and-basic"
    property_name = "result" if change_answer else PROPERTY
    save_to_case = hidden_conditional or change_answer
    configuration = Configuration(privileges={"VELLUM_SAVE_TO_CASE"}) if save_to_case else Configuration()
    with hq_check(configuration) as (unit, record):
        author = Authoring(unit, {}, base.id, operation=unit.operation, driver=editor_driver)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Visit counts")
        _pages.new_case_module(author, app_id, name="People", case_type="person")
        _pages.new_form(author, app_id, 0, case_action="update")
        if change_answer:
            followups = (("flag", "Was the visit counted?", "string"), ("count", "Visit count", "string"))
            direct, calculated = 2, 1
            samples = [("yes", None, "7"), ("no", None, "blue")]
            evidence = "conditional-and-basic-result"
        else:
            followups = (("visits", "Visit count", "int"), ("note", "Why this count?", "string"))
            direct, calculated = 1, 2
            samples = [("missed", "not applicable", "not applicable")]
            evidence = f"mixed-numeric-and-hidden-text-{writer}"
            if hidden_conditional:
                samples.extend([("counted", "7", "7"), ("override", "not applicable", "9")])
        questions = (("name", "Name", "string"), *followups)
        answer_id, condition_id = questions[direct][0], questions[calculated][0]
        for number, spec in enumerate(questions):
            ops.upload_form_source(author, app_id, 0, number, _source(spec), f"count-{number}")
        _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/name")

        def conditional_result(root, form):
            _save_in_vellum(root, form, "if(/data/flag = 'yes', 7, 'blue')", before="flag", property_name="result")

        def initial_count(root, form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance'][1]/*")
            etree.SubElement(data, f"{{{etree.QName(data).namespace}}}recorded")
            etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind", {
                "nodeset": "/data/recorded", "calculate": "7",
            })
            if hidden_conditional:
                _save_in_vellum(root, form, "if(/data/note != 'override', /data/recorded, 9)", before="note")

        if change_answer:
            ops.set_form_source(author, app_id, 0, 1, conditional_result, what="conditional result")
            _pages.save_case_actions(author, app_id, 0, 1)
            _pages.save_case_actions(author, app_id, 0, 2, updates={"result": "/data/count"})
        else:
            _pages.save_case_actions(author, app_id, 0, 1, updates={PROPERTY: "/data/visits"})
            ops.set_form_source(author, app_id, 0, 2, initial_count, what="initial hidden count")
            if not hidden_conditional:
                _pages.save_case_actions(author, app_id, 0, 2, updates={PROPERTY: "/data/recorded"})
        for position in range(3):
            saved = ops.builder_save(author, app_id, 0, position)
            assert saved.loaded and saved.saved and not saved.form_errors, saved

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("mixed-writer-review-reader"):
                credential = operations.seed_api_user(unit, "mixed-writer-review-reader@example.com", edit_locations=True)

        def read_source():
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(answers, project, media, base, claims="full")

        def identities():
            menu = operations.held_app(unit, app_id).get_module(0)
            return menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]

        original = identities()
        captured = read_source()
        [read] = retain.run_bundle([{
            "id": "visit-count-source", "mode": "first-read", "input": captured,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert read["kind"] == "read", read
        source = read["held"][0]["found"]
        [catalog] = [case_type for case_type in source["caseTypes"] if case_type["name"] == "person"]
        [property_definition] = [prop for prop in catalog["properties"] if prop["name"] == property_name]
        declaration = {**property_definition, "data_type": "text" if change_answer else "int"}
        [question] = [field for field in source["fields"].values() if field["id"] == questions[2][0]]
        assert question["kind"] == "text"
        label = "How many visits were recorded?" if change_answer else "Explain the recorded visit count"
        label_parts = {"parts": [{"kind": "text", "text": label}]}
        destination = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
        [publish] = retain.run_bundle([{
            "id": "declare-the-count", "mode": "first-read", "input": captured,
            "emitApplication": {**destination, "mutations": [
                {"kind": "setCaseProperty", "caseType": "person", "property": declaration},
                {"kind": "updateField", "uuid": question["uuid"], "targetKind": "text", "patch": {"label": label_parts}},
            ]},
        }])
        assert publish["kind"] == "read", publish
        application = publish["application"]

        def save_count_form(edit=None):
            if change_answer and edit is None:
                for form_id, _ in original[1][1:]:
                    opened = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id, form_id)
                    assert opened.save and opened.save.status == 200 and not opened.refused, opened
                first = ops.builder_save(author, app_id, 0, 1)
                assert first.loaded and first.saved and not first.form_errors, first
                assert 'vellum:role="SaveToCase"' in first.stored_source
                assert "/data/nova_operations/record_result/case/update/result" in first.stored_source
            saved = ops.builder_save(author, app_id, 0, 2, edit=edit)
            assert saved.loaded and saved.saved and not saved.form_errors, saved
            assert label in saved.stored_source
            source = etree.fromstring(saved.stored_source.encode())
            if change_answer:
                [count] = source.findall(".//{*}bind[@nodeset='/data/count']")
                return count.get("type")
            binds = {bind.get("nodeset"): bind.get("calculate") for bind in source.findall(".//{*}bind")}
            if hidden_conditional:
                assert 'vellum:role="SaveToCase"' in saved.stored_source
                case = "/data/nova_operations/record_arrival/case"
                assert binds[f"{case}/@case_id"]
                assert "/data/recorded" in binds[f"{case}/update/{PROPERTY}"]
            return binds["/data/recorded"]

        tracked = publish["document"]
        baseline = tracked["doc"]
        assert baseline["fields"][question["uuid"]]["label"] == label_parts
        [catalog] = [case_type for case_type in baseline["caseTypes"] if case_type["name"] == "person"]
        assert declaration in catalog["properties"]
        menu_uuid = baseline["moduleOrder"][0]

        def review_input(document, source):
            return {**source, "appId": document["doc"]["appId"], "identity": "match", "document": document}

        def observe(stage, *, before_edit=False):
            # Before the HQ edit, the direct text question can still take
            # "pending", or the original Hidden Value always calculates 7.
            entered = "pending" if before_edit and change_answer else "25"
            expected_samples = [("missed", "7", "7")] if before_edit and not change_answer else samples
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            table = load_answer_table()
            table["novaKinds"]["visit-count-answer"] = [entered]

            def one_run(trace, index):
                [run] = [walk for walk in trace["runs"] if (step := form_step(walk))
                         and step.get("xmlns") == original[1][index][1]]
                return run

            runs = []
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as installed:
                assert installed["admitted"], installed["problems"]
                script = None
                for answer, hidden_value, saved_value in expected_samples:
                    table["novaKinds"]["visit-note"] = [answer]
                    trace = core_runner.session(
                        installed["app"], restore=person_cases(TEMPLATE_RESTORE.read_bytes(), [PERSON]),
                        answer_table=table, script=script,
                        question_kinds={f"/data/{answer_id}": "visit-count-answer", f"/data/{condition_id}": "visit-note"},
                    )
                    if script is None:
                        runs.append((one_run(trace, direct), answer_id, entered, None, entered))
                    calculation_run = one_run(trace, calculated)
                    runs.append((calculation_run, condition_id, answer, hidden_value, saved_value))
                    script = [calculation_run["script"]]
            outcomes = {}
            for walk, field, answer, hidden_value, expected_value in runs:
                assert walk["end"] == "submitted", walk
                instance, tokens = unmarked_submission(walk)
                root = etree.fromstring(instance)
                assert root.findtext(f"{{*}}{field}") == answer
                if hidden_value is not None:
                    assert root.findtext("{*}recorded") == hidden_value
                writes = root.findall(f".//{CASE}case[@case_id='{PERSON}']/{CASE}update/{CASE}{property_name}")
                assert [write.text for write in writes] == [expected_value]
                snapshot = etree.fromstring(form_step(walk)["caseDb"].encode())
                device = snapshot.findtext(f"case[@case_id='{PERSON}']/{property_name}")
                assert tokens.get(device, device) == expected_value
                seed = operations.process_case_blocks(unit, _submission(_case(PERSON, _create("person", "Person"))))
                assert seed.refusal is None
                stored = operations.process_case_blocks(unit, instance, cases=[seed.touched[PERSON].case])
                assert stored.refusal is None, stored.refusal
                assert stored.touched[PERSON].case.case_json[property_name] == expected_value, stored
                outcomes[answer_id if field == answer_id else answer] = {
                    "input": answer,
                    "recorded": hidden_value,
                    "submitted": writes[0].text,
                    "device": tokens.get(device, device),
                    "hq": stored.touched[PERSON].case.case_json[property_name],
                }
            write_evidence(f"{evidence}-{stage}", outcomes)

        observe("hq-source", before_edit=True)
        with author.step("publish-declared-text" if change_answer else "publish-declared-number"):
            sent = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"], sent
        assert identities() == original
        observe("first-publish-uploaded", before_edit=True)
        assert save_count_form() == ("xsd:string" if change_answer else "7")
        assert identities() == original
        [unchanged] = retain.run_bundle([{
            "id": "count-after-first-publish", "mode": "read-back", "input": review_input(tracked, read_source()),
            "expected": baseline, "canon": True,
        }])
        assert unchanged["kind"] == "read" and unchanged["differences"] == [], unchanged
        observe("first-publish-reopened", before_edit=True)
        if change_answer:
            assert save_count_form({"way": "question-type", "path": "/data/count", "value": "Int"}) == "xsd:int"
        else:
            calculation = "if(/data/note = 'counted', 7, 'not applicable')" if hidden_conditional else "'not applicable'"
            changed = save_count_form({
                "way": "builder-model", "path": "/data/recorded", "property": "calculateAttr", "value": calculation,
            })
            assert "not applicable" in changed
        assert identities() == original
        observe("later-HQ-edit")
        [compared] = retain.run_bundle([{
            "id": "review-the-new-writer", "mode": "read-back", "input": review_input(tracked, read_source()),
            "expected": baseline, "reviewChanges": "commit",
        }])
        assert compared["kind"] == "read" and compared["review"]["kind"] == "changes", compared
        review = compared["review"]
        target = review["target"]
        [joined] = [prop for case_type in target["caseTypes"] if case_type["name"] == "person"
                    for prop in case_type["properties"] if prop["name"] == property_name]
        # A Whole Number answer cannot save to an explicit text property.
        # Both questions share text through the types of their submitted answers.
        assert "data_type" not in joined, joined
        assert joined["label"] == declaration["label"]
        if change_answer:
            assert target["formOrder"][menu_uuid] == baseline["formOrder"][menu_uuid]
            assert target["fields"][question["uuid"]]["kind"] == "int"
            basic_form = baseline["formOrder"][menu_uuid][direct]
            [basic] = target["forms"][basic_form]["caseOperations"]
            assert basic["action"] == "own" and basic["placement"] == {"kind": "basic", "slot": "own"}
            assert [write["property"] for write in basic["writes"]] == ["result"]
            assert basic["writes"] == baseline["forms"][basic_form]["caseOperations"][0]["writes"]
        if hidden_conditional:
            [hidden] = [field for field in target["fields"].values() if field["id"] == "recorded"]
            assert hidden["calculate"]["kind"] == "if"
        if save_to_case:
            form_uuid = baseline["formOrder"][menu_uuid][calculated]
            [before] = [op for op in baseline["forms"][form_uuid]["caseOperations"] if op.get("writes")]
            [after] = [op for op in target["forms"][form_uuid]["caseOperations"] if op.get("writes")]
            assert after["action"] == "update" and after["target"]["kind"] == "session"
            assert after["placement"]["kind"] == "save-to-case"
            assert after["writes"][0]["value"]["kind"] == "if"
            assert after["uuid"] == before["uuid"] and after["writes"] == before["writes"]
        with author.step("publish-the-reviewed-writer"):
            approved = review["application"]
            sent = operations.apply_upload(unit, nova_shaped_upload(approved, approved["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"], sent

        def reopen(stage, document, **options):
            assert identities() == original
            observe(f"{stage}-uploaded")
            saved_bind = save_count_form()
            if change_answer:
                assert saved_bind == "xsd:int"
            else:
                assert "not applicable" in saved_bind
            assert identities() == original
            fresh = read_source()
            reread, reopened = retain.run_bundle([{
                "id": f"{stage}-fresh", "mode": "first-read", "input": fresh,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }, {
                "id": stage, "mode": "read-back",
                "input": review_input(document, fresh),
                "expected": document["doc"], "canon": True, **options,
            }])
            assert reread["kind"] == "read", reread
            [field] = [field for field in reread["held"][0]["found"]["fields"].values()
                       if field["id"] == questions[2][0]]
            expected = document["doc"]["fields"][question["uuid"]]
            assert (field["kind"], field["label"]) == (expected["kind"], expected["label"])
            assert reopened["kind"] == "read" and reopened["differences"] == [], reopened
            observe(stage)
            return reopened

        # Keep the committed review and its original question UUID as the edit base.
        next_label = "Visits completed" if change_answer else "Visit notes"
        new_label = {"parts": [{"kind": "text", "text": next_label}]}
        reviewed = {**tracked, "doc": target}
        edited = reopen("review-published-and-reopened", reviewed, emitApplication={**destination, "mutations": [{
            "kind": "updateField", "uuid": question["uuid"],
            "targetKind": target["fields"][question["uuid"]]["kind"], "patch": {"label": new_label},
        }]})
        assert edited["document"]["doc"]["fields"][question["uuid"]]["label"] == new_label
        assert edited["document"]["identity"] == tracked["identity"]
        with author.step("publish-new-label"):
            changed = edited["application"]
            sent = operations.apply_upload(unit, nova_shaped_upload(changed, changed["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"], sent
        label = next_label
        reopen("later-label-republished", edited["document"])


def test_a_datetime_day_beside_a_date_question_keeps_both_writers_through_nova_republish(
    hq, core_runner, editor_driver, tmp_path,
):
    """``hq-case-management/datetime-day-beside-a-date-question``: the household's follow-up saves a date question
    ``visit_date`` to ``visit_day`` and its third follow-up saves the date and time ``seen_at`` straight to the same
    property. HQ builds the app made in its editors and Nova's republish of it, each with both question paths and the
    case leaf untyped, and Core's walk of each saves the date question's day and the date and time's day."""
    from proof.editors.test_first_advanced_parent_write import republish_linked_form, worker_record
    from proof.matrix.bases.hq_case_management import BASE

    household = "day-beside-a-date-household"
    entered_day = "2025-04-04"
    instant = "2025-04-05T23:24:47.125Z"
    seen_day = instant.split("T", 1)[0]
    # The first follow-up also writes and loads the worker's own record.
    rows = [_case(household, _create("household", "Selected household")), worker_record()]
    with hq_check(BASE.configuration) as (unit, record):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        for menu, form in BASE.vellum:
            ops.builder_save(author, app_id, menu, form)
        registry.named_change("datetime_day_beside_a_date_question")(author, app_id)
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for block in rows:
            restore.append(etree.fromstring(block.encode()))

        def held_paths():
            households = operations.held_app(unit, app_id).get_module(0)
            return [
                households.get_form(position).actions.update_case.update["visit_day"].question_path
                for position in (1, 3)
            ]

        def observe(stage):
            assert held_paths() == ["/data/visit_date", "/data/seen_at"]
            app = operations.held_app(unit, app_id)
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            for position, question in ((1, "/data/visit_date"), (3, "/data/seen_at")):
                xml = etree.fromstring(built.files[f"modules-0/forms-{position}.xml"])
                [leaf] = [
                    bind for bind in xml.xpath("//*[local-name()='bind']")
                    if (bind.get("nodeset") or "").endswith("/case/update/visit_day")
                ]
                assert leaf.get("calculate") == question and leaf.get("type") is None, dict(leaf.attrib)
            table = load_answer_table()
            table["novaKinds"]["visit-date"] = [entered_day]
            table["novaKinds"]["seen-at"] = [instant]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                trace = core_runner.session(
                    opened["app"], restore=etree.tostring(restore), answer_table=table,
                    question_kinds={"/data/visit_date": "visit-date", "/data/seen_at": "seen-at"}, clock=instant,
                )
            initial = operations.process_case_blocks(unit, _submission(*rows))
            assert initial.refusal is None, initial.refusal
            observed = {}
            for position, expected in ((1, entered_day), (3, seen_day)):
                namespace = app.get_module(0).get_form(position).xmlns
                [walk] = [
                    run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == namespace
                ]
                assert walk["end"] == "submitted", form_step(walk).get("processing", walk)
                instance, _ = unmarked_submission(walk)
                root = etree.fromstring(instance)
                written = root.findtext(f".//{CASE}case[@case_id='{household}']/{CASE}update/{CASE}visit_day")
                observed[position] = written
                assert written == expected, (position, written)
                stored = operations.process_case_blocks(
                    unit, instance, cases=[entry.case for entry in initial.touched.values()],
                )
                assert stored.refusal is None, stored.refusal
                assert stored.touched[household].case.case_json["visit_day"] == expected
            write_evidence(f"datetime-day-beside-a-date-{stage}", observed)

        observe("hq-source")
        review = republish_linked_form(
            author, BASE, app_id, 0, 3, "/data/seen_at", "datetime-day-beside-a-date",
            capture_source=lambda source: write_evidence("datetime-day-beside-a-date-source", source),
        )
        observe("published")
        review()
