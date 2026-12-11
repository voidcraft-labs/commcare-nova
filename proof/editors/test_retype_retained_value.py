"""Observe saved property values through Vellum, Formplayer, and the HQ case receiver."""

import base64
import json
from pathlib import Path
from dataclasses import replace

import pytest
from lxml import etree

from proof.editors import vellum
from proof.editors.conftest import corpus_document, write_evidence
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_lookup_tags import _opened, _questions
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.matrix import registry
from proof.observe import casedata, publish

CASE = "{http://commcarehq.org/case/transaction/v2}"
MODEL = "{http://www.w3.org/2002/xforms}"
STAMP = "2025-12-01T08:00:00.000Z"
NEIGHBORS = (
    casedata.CaseRecord("held-blue", "patient", "Unparsed text", casedata.USER_ID, STAMP, STAMP, None, (("kept", "blue"),)),
    casedata.CaseRecord("held-number", "patient", "Numeric text", casedata.USER_ID, STAMP, STAMP, None, (("kept", "007"),)),
    casedata.CaseRecord("held-date", "patient", "Date text", casedata.USER_ID, STAMP, STAMP, None, (("kept", "2025-12-01"),)),
)
DATABASE = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), NEIGHBORS)


def _operations(source):
    root = etree.fromstring(source.encode())
    return {
        bind.get("nodeset"): bind.get("calculate")
        for bind in root.iter(f"{MODEL}bind")
        if (bind.get("nodeset") or "").startswith("/data/nova_operations/")
        and bind.get("nodeset").endswith(("update/kept", "update/case_type", "again/case/@case_id"))
    }


def _changes(instance):
    changes = {}
    for label in ("mk", "again"):
        block, = instance.xpath(
            "//*[local-name()='nova_operations']/*[local-name()=$label]/*[local-name()='case']",
            label=label,
        )
        changes[label] = {
            "id": block.get("case_id"),
            "type": block.findtext(f"{CASE}update/{CASE}case_type") or block.findtext(f"{CASE}create/{CASE}case_type"),
            "kept": [node.text or "" for node in block.findall(f"{CASE}update/{CASE}kept")],
        }
    case_id = changes["mk"]["id"]
    assert case_id and case_id == changes["again"]["id"]
    assert case_id not in {row.case_id for row in NEIGHBORS}
    return changes


def _submitted(unit, document, app_id, runner, *, full_name, visit_date, age=None, colour=None, weight=None, visit_time=None, must_answer_date=False, database=DATABASE):
    from corehq.form_processor.models import CommCareCase

    with formplayer.serve(
        unit, document, app_id, runner=runner, label="retype-fresh-case", database=database,
    ) as served, served.run("retype-fresh-case"):
        web = apps.web(runner, served)
        screen = _opened(web)
        assert screen_kind(screen) == "form", screen
        question_map = {question.get("binding"): question for question in _questions(screen["tree"])}
        answers = {question_map["/data/full_name"]["ix"]: full_name}
        if age is not None:
            answers[question_map["/data/age"]["ix"]] = str(age)
        if colour is not None:
            question = question_map["/data/colour"]
            # Formplayer numbers select answers from one, in its displayed order.
            choices = question["choices"]
            answers[question["ix"]] = str([label.lower() for label in choices].index(colour) + 1)
        if visit_time is not None:
            answers[question_map["/data/visit_time"]["ix"]] = visit_time
        if weight is not None:
            answers[question_map["/data/weight"]["ix"]] = str(weight)
        date_question = question_map.get("/data/visit_date")
        if visit_date is not None or must_answer_date:
            assert date_question is not None, question_map
        if visit_date is not None:
            answers[date_question["ix"]] = visit_date
        session = screen["session_id"]
        if must_answer_date:
            text = web.answer(session, question_map["/data/full_name"]["ix"], full_name)
            assert text["status"] == "accepted", text
            date = web.answer(session, date_question["ix"], visit_date)
            assert date["status"] == ("accepted" if visit_date is not None else "validation-error"), date
        reply = web.submit(session, answers, prevalidated=not must_answer_date or visit_date is not None)
        if must_answer_date and visit_date is None:
            return {
                "status": reply.get("status"),
                "required": date_question.get("required"),
                "submissions": len(served.hq.submissions),
                "answerRefusal": date,
            }
        assert reply.get("status") == "success", reply
        submission, = served.hq.submissions
        changes = _changes(etree.fromstring(submission.instance))
        case_id = changes["mk"]["id"]
        final = CommCareCase.objects.get_case(case_id, unit.domain)
        neighbors = {
            row.case_id: {"type": case.type, "properties": case.case_json}
            for row in NEIGHBORS
            if (case := CommCareCase.objects.get_case(row.case_id, unit.domain))
        }
        return {
            "changes": changes,
            "final": {"type": final.type, "properties": final.case_json},
            "neighbors": neighbors,
        }


def _prepare(unit, document, direction, editor_driver, *, change_source=None):
    with unit.operation("retype:authored-base", direction.encode()):
        app_id, refusal, _ = publish.create_authored(unit, document)
        assert refusal is None
    authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
    change = {
        "date-to-text": "save_to_case_date_as_text",
        "text-to-number": "save_to_case_retype_keeps_numeric_text",
        "text-to-date-with-guard": "save_to_case_retype_converts_with_a_conditional_write",
        "choice-to-decimal": "save_to_case_choice_to_decimal",
        "text-to-choice": "save_to_case_text_to_choice",
        "choice-to-text": "save_to_case_choice_to_text",
    }.get(direction, "save_to_case_retype_converts")
    registry.named_change(change)(authoring, app_id)
    if change_source:
        from proof.matrix import ops
        ops.set_form_source(authoring, app_id, 0, 0, change_source, what="copy-from-restored-case")
    form = operations.held_app(unit, app_id).modules[0].forms[0]
    before = _operations(form.source)
    edit = (
        {"way": "builder-model", "path": "/data/visit_date", "property": "requiredAttr", "value": True}
        if direction == "required-date" else None
    )
    saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id, edit=edit)
    after = _operations(saved.stored_source) if saved.stored_source else {}
    receipt = {"before": before, "after": after, "loaded": saved.loaded, "saved": saved.saved,
               "loadError": saved.load_error, "saveRefusal": saved.save_refusal, "formErrors": saved.form_errors}
    write_evidence(f"save-to-case-retype-{direction}", receipt)
    assert saved.loaded and saved.saved and not saved.page_errors, receipt
    assert before == after, receipt
    if direction == "required-date":
        root = etree.fromstring(saved.stored_source.encode())
        (date_bind,) = root.xpath("//*[local-name()='bind' and @nodeset='/data/visit_date']")
        assert date_bind.get("required") == "true()"
    return app_id, receipt


@pytest.mark.parametrize("direction", ["text-to-date", "date-to-text", "required-date"])
def test_vellum_and_signed_worker_retype_a_fresh_case_with_an_explicit_overwrite(
    hq, editor_driver, formplayer_runner, direction,
):
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, direction, editor_driver)
        if direction == "required-date":
            receipt["missing"] = _submitted(
                unit, document, app_id, formplayer_runner, full_name="blue",
                visit_date=None, must_answer_date=True,
            )
            write_evidence(f"save-to-case-retype-{direction}", receipt)
            assert receipt["missing"]["required"] == 1, receipt
            assert receipt["missing"]["status"] != "success" and receipt["missing"]["submissions"] == 0, receipt

        scenarios = {"dated": ("blue", "2025-12-01")}
        if direction == "text-to-date":
            scenarios |= {"blank-date": ("blue", None), "date-text-to-date": ("2025-11-14", "2025-12-01")}
        for name, (full_name, visit_date) in scenarios.items():
            # Each submission starts from the same existing rows. Native
            # Formplayer generates the case ID and HQ commits the case blocks.
            receipt[name] = _submitted(
                unit, document, app_id, formplayer_runner, full_name=full_name,
                visit_date=visit_date, must_answer_date=direction == "required-date",
            )
        write_evidence(f"save-to-case-retype-{direction}", receipt)

    for name, (full_name, visit_date) in scenarios.items():
        result = receipt[name]
        assert result["changes"]["mk"]["type"] == "patient"
        assert result["changes"]["again"]["type"] == "visit"
        first, final = (full_name, visit_date or "") if direction != "date-to-text" else (visit_date, full_name)
        assert result["changes"]["mk"]["kept"] == [first]
        assert result["changes"]["again"]["kept"] == [final]
        assert result["final"] == {"type": "visit", "properties": {"kept": final}}
        assert result["neighbors"] == {
            row.case_id: {"type": row.case_type, "properties": dict(row.properties)} for row in NEIGHBORS
        }


def test_retyped_numeric_property_keeps_its_spelling_until_the_worker_replaces_it(
    hq, editor_driver, formplayer_runner,
):
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, "text-to-number", editor_driver)
        form = operations.held_app(unit, app_id).modules[0].forms[0]
        reopened = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert reopened.loaded and reopened.saved and not reopened.page_errors
        root = etree.fromstring(reopened.stored_source.encode())
        writer, = root.xpath("//*[local-name()='bind' and @nodeset='/data/nova_operations/again/case/update/kept']")
        assert writer.get("calculate") == "/data/age"
        assert writer.get("relevant") == "/data/age > 18"
        for original, age in [("007", 18), ("blue", 7), ("blue", 19)]:
            observed = _submitted(unit, document, app_id, formplayer_runner,
                                  full_name=original, visit_date=None, age=age)
            receipt[f"{original}-{age}"] = observed
            assert observed["changes"]["mk"]["kept"] == [original]
            assert observed["changes"]["again"]["kept"] == ([str(age)] if age > 18 else [])
            assert observed["final"] == {"type": "visit", "properties": {"kept": str(age) if age > 18 else original}}
            assert observed["neighbors"] == {
                row.case_id: {"type": row.case_type, "properties": dict(row.properties)} for row in NEIGHBORS
            }
        write_evidence("retype-numeric-property-conditional-write", receipt)


def test_retype_keeps_text_until_a_conditional_date_is_submitted(
    hq, editor_driver, formplayer_runner,
):
    from corehq import privileges
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.author import READER

    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, "text-to-date-with-guard", editor_driver)
        before = operations.held_app(unit, app_id).modules[0]
        menu_id, form_id, xmlns = before.unique_id, before.forms[0].unique_id, before.forms[0].xmlns
        author = Authoring(unit, {document.id: document}, base=document.id, operation=unit.operation)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("retype-date:api"):
                credential = operations.seed_api_user(unit, READER)
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, data, media, registry.base(document.id), claims="full")
            [read] = retain.run_bundle([{
                "id": "retain-text-on-date-property",
                "mode": "first-read",
                "input": source,
                "emitApplication": {"appId": app_id, "domain": unit.domain},
            }])
            assert read["kind"] == "read", read.get("findings")
            application = read["application"]
            with author.step("retype-date:publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
        reopened = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id)
        assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
        after = operations.held_app(unit, app_id).modules[0]
        assert (after.unique_id, after.forms[0].unique_id, after.forms[0].xmlns) == (menu_id, form_id, xmlns)
        receipt["published"] = {"app": app_id, "menu": menu_id, "form": form_id, "xmlns": xmlns}
        for original, age, date in [
            ("blue", 18, "2025-12-01"),
            ("2025-10-31", 17, "2025-12-01"),
            ("blue", 19, "2025-12-01"),
            ("blue", 20, None),
        ]:
            run = _submitted(unit, document, app_id, formplayer_runner,
                             full_name=original, visit_date=date, age=age)
            receipt[f"{original}-{age}"] = run
            write_evidence("retype-date-property-conditional-write", receipt)
            assert run["changes"]["mk"]["kept"] == [original]
            assert run["changes"]["again"]["kept"] == ([date or ""] if age > 18 else [])
            assert run["final"] == {
                "type": "visit",
                "properties": {"kept": (date or "") if age > 18 else original},
            }
            assert run["neighbors"] == {
                row.case_id: {"type": row.case_type, "properties": dict(row.properties)} for row in NEIGHBORS
            }


def test_untyped_case_update_from_a_clock_preserves_presence_and_time_spelling(
    hq, editor_driver, formplayer_runner,
):
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    def from_clock(root, _form):
        [writer] = root.xpath("//*[local-name()='bind' and @nodeset='/data/nova_operations/again/case/update/kept']")
        writer.set("calculate", "/data/visit_time")
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, "text-to-number", editor_driver, change_source=from_clock)
        for name, age, clock, leaf in (("skipped", 18, None, []), ("blank", 19, None, [""]),
                                       ("morning", 21, "10:00:00", ["10:00:00.000"]),
                                       ("afternoon", 21, "14:30:00", ["14:30:00.000"])):
            observed = _submitted(unit, document, app_id, formplayer_runner, full_name="previous",
                                  visit_date=None, age=age, visit_time=clock)
            receipt[name] = observed
            write_evidence("saved-time-text-and-presence", receipt)
            assert observed["changes"]["again"]["kept"] == leaf
            assert observed["final"] == {"type": "visit", "properties": {"kept": leaf[0] if leaf else "previous"}}


@pytest.mark.parametrize(("expression", "answer", "expected"), [
    ("/data/age + number(/data/full_name)", "Alice", ""),
    ("/data/age + number(/data/full_name)", "3.5", "24.5"),
    ("/data/visit_date", "retained", ""),
])
def test_active_calculated_update_with_a_missing_or_nonnumeric_operand(
    hq, editor_driver, formplayer_runner, expression, answer, expected,
):
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    def calculation(root, _form):
        [writer] = root.xpath("//*[local-name()='bind' and @nodeset='/data/nova_operations/again/case/update/kept']")
        writer.set("calculate", expression)
        if expression == "/data/visit_date":
            [source] = root.xpath("//*[local-name()='bind' and @nodeset='/data/visit_date']")
            source.set("relevant", "false()")
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, "text-to-number", editor_driver, change_source=calculation)
        observed = _submitted(unit, document, app_id, formplayer_runner, full_name=answer,
                              visit_date=None, age=21)
        receipt["observed"] = observed
        write_evidence("active-update-operand", receipt)
        assert observed["changes"]["again"]["kept"] == [expected]
        assert observed["final"] == {"type": "visit", "properties": {"kept": expected}}


@pytest.mark.parametrize(("choice", "republish"), [("if", False), ("if", True), ("cond", True),
                                                          ("edited-cond", True), ("hidden-cond", False), ("edited-hidden-cond", True),
                                                          ("computed-key", False), ("computed-key", True)],
                         ids=["original-if", "republished-if", "republished-cond", "edited-cond", "hidden-cond", "edited-hidden-cond", "original-computed-key", "republished-computed-key"])
def test_case_update_copies_the_selected_numeric_case_leaf_or_saves_a_new_whole_number(
    hq, editor_driver, formplayer_runner, choice, republish,
):
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    # Existing visit cases carry exactly the strings observed on the HQ restore after retyping.
    restored = tuple(replace(record, case_type="visit") for record in NEIGHBORS)
    database = replace(DATABASE, cases=restored)
    def copy(root, _form):
        [writer] = root.xpath("//*[local-name()='bind' and @nodeset='/data/nova_operations/again/case/update/kept']")
        key = "concat('held-', /data/full_name)" if choice == "computed-key" else "/data/full_name"
        lookup = f"instance('casedb')/casedb/case[@case_id = {key}]/kept"
        calculation = (f"if(/data/age > 20, /data/age, {lookup})" if choice == "if" else
                       f"cond(/data/age > 20, /data/age, /data/age = 19, {lookup}, 12)")
        if choice in ("hidden-cond", "edited-hidden-cond"):
            hidden, = root.xpath("//*[local-name()='bind' and @nodeset='/data/double_age']")
            # Vellum edits its hashtag spelling of an existing calculate. A
            # source upload that changes only the runtime XPath reopens with
            # the previous editor value and restores it on Save.
            hidden.set("calculate", calculation)
            shadow = next(key for key in hidden.attrib if key.endswith("}calculate"))
            hidden.set(shadow, calculation.replace("/data/", "#form/"))
            calculation = "/data/double_age"
        writer.set("calculate", calculation)
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, "text-to-number", editor_driver, change_source=copy)
        if choice in ("hidden-cond", "edited-hidden-cond"):
            source = operations.held_app(unit, app_id).modules[0].forms[0].source
            saved, = etree.fromstring(source.encode()).xpath("//*[local-name()='bind' and @nodeset='/data/double_age']")
            assert saved.get("calculate").startswith("cond(") and "]/kept" in saved.get("calculate")
        from corehq import privileges
        from proof.hq import redis as hq_redis
        from proof.hq.conftest import nova_shaped_upload
        from proof.hq.seams import also_granted, api_rate_limits
        from proof.matrix.author import READER
        from proof.matrix.registry import BASES
        from proof.matrix.retain import app_reads, project_data_reads, reading_input, run_bundle

        author = Authoring(unit, {document.id: document}, base=document.id, operation=unit.operation)
        base = next(base for base in BASES if base.id == document.id)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, READER)
            answers = app_reads(author, app_id, credential)
            project_data, media = project_data_reads(author, app_id, credential)
            source_input = reading_input(answers, project_data, media, base, claims="full")
            write_evidence(f"copy-case-source-{choice}", source_input)
            if republish:
                [incoming] = run_bundle([{
                    "id": f"copy-case-{choice}", "mode": "first-read", "input": source_input,
                    "emitApplication": {"appId": app_id, "domain": unit.domain},
                }])
                assert incoming["kind"] == "read", incoming.get("findings")
                application = incoming["application"]
                held = operations.held_app(unit, app_id)
                menu_id, form_id = held.modules[0].unique_id, held.modules[0].forms[0].unique_id
                xmlns = held.modules[0].forms[0].xmlns
                if choice in ("edited-cond", "edited-hidden-cond"):
                    # Use the exact multipart app file checked by the production signed Preview journey.
                    directory = Path(__file__).resolve().parents[1] / "hq-reads" / "worker-choice-journeys"
                    fixture = "copy-restored-case-hidden" if choice == "edited-hidden-cond" else "copy-restored-case"
                    capture = json.loads((directory / f"{fixture}.json").read_text())
                    assert json.loads(capture["application"]["body"])["id"] == app_id
                    application = json.loads((directory / f"{fixture}-update.json").read_text())
                with unit.operation("publish-case-copy", choice.encode()):
                    result = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
                assert result.status == 200 and result.response["success"], result
                held = operations.held_app(unit, app_id)
                assert (held.modules[0].unique_id, held.modules[0].forms[0].unique_id, held.modules[0].forms[0].xmlns) == (menu_id, form_id, xmlns)
                reopened = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id)
                assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
                if choice in ("edited-cond", "edited-hidden-cond"):
                    assert "Which restored record should supply the value?" in reopened.stored_source
                    second = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id)
                    assert second.loaded and second.saved and not second.page_errors
                    assert "Which restored record should supply the value?" in second.stored_source
                receipt["republished"] = {"id": app_id, "menu": menu_id, "form": form_id, "xmlns": xmlns,
                                          "reopened": _operations(reopened.stored_source)}


        trials = [("held-number", 19, "007"), ("held-blue", 19, "blue"), ("held-blue", 21, "21")]
        if choice != "if":
            trials.append(("held-blue", 20, "12"))
        for origin, age, expected in trials:
            observed = _submitted(unit, document, app_id, formplayer_runner, full_name=origin.removeprefix("held-") if choice == "computed-key" else origin,
                                  visit_date=None, age=age, database=database)
            receipt[f"{origin}-{age}"] = observed
            write_evidence(f"copy-restored-property-or-record-number-{choice}", receipt)
            assert observed["changes"]["again"]["kept"] == [expected]
            assert observed["final"] == {"type": "visit", "properties": {"kept": expected}}
            assert observed["neighbors"] == {
                row.case_id: {"type": row.case_type, "properties": dict(row.properties)} for row in restored
            }

        if choice in ("edited-cond", "edited-hidden-cond"):
            from proof.editors.test_service_visit_journey import _identity, _reads
            edited = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id, edit={
                "way": "builder-model", "path": "/data/age", "label": "Number recorded at the visit",
            })
            assert edited.loaded and edited.saved and not edited.page_errors
            assert "Number recorded at the visit" in edited.stored_source
            assert "Which restored record should supply the value?" in edited.stored_source
            assert _identity(unit, app_id) == (app_id, menu_id, form_id, xmlns)
            reads = _reads(unit, app_id)
            write_evidence(f"case-copy-later-hq-edit-{choice}", {
                key: reads[key] for key in ("application", "source", "currentVersion")
            })


@pytest.mark.parametrize("direction", ["text-to-choice", "choice-to-text"])
def test_retype_between_text_and_one_choice_keeps_the_original_until_the_next_write(
    hq, editor_driver, formplayer_runner, direction,
):
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, direction, editor_driver)
        start, replacement = ("Other clinic", "blue") if direction == "text-to-choice" else ("blue", "Other clinic")
        for age in (18, 19):
            observed = _submitted(unit, document, app_id, formplayer_runner, full_name="Other clinic",
                                  visit_date=None, age=age, colour="blue")
            receipt[str(age)] = observed
            assert observed["changes"]["mk"]["kept"] == [start]
            assert observed["changes"]["again"]["kept"] == ([replacement] if age > 18 else [])
            assert observed["final"] == {"type": "visit", "properties": {"kept": replacement if age > 18 else start}}
            assert observed["neighbors"] == {
                row.case_id: {"type": row.case_type, "properties": dict(row.properties)} for row in NEIGHBORS
            }
        write_evidence(direction, receipt)


def test_choice_code_retained_by_decimal_retype_and_replaced_by_decimal_question(
    hq, editor_driver, formplayer_runner,
):
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, "choice-to-decimal", editor_driver)
        for age, weight, expected in [
            (18, 7, "blue"), (19, 7, "7"), (19, 0, "0"), (19, 2.5, "2.5"),
            (19, "1.0000000005", "1"), (19, "2147483648", "2147483648"),
            (19, "10000000.5", "1.00000005E7"),
        ]:
            observed = _submitted(unit, document, app_id, formplayer_runner, full_name="Patient",
                                  visit_date=None, age=age, colour="blue", weight=weight)
            receipt[f"{age}-{weight}"] = observed
            write_evidence("choice-to-decimal-retype", receipt)
            assert observed["changes"]["mk"]["kept"] == ["blue"]
            assert observed["changes"]["again"]["kept"] == ([expected] if age > 18 else [])
            assert observed["final"] == {"type": "visit", "properties": {"kept": expected}}
            assert observed["neighbors"] == {
                row.case_id: {"type": row.case_type, "properties": dict(row.properties)} for row in NEIGHBORS
            }


@pytest.mark.reader("android")
def test_signed_android_requires_the_date_and_overwrites_the_fresh_case(hq, editor_driver, monkeypatch):
    from corehq.form_processor.models import CommCareCase

    from proof.android import observe
    from proof.android.hq import DevicePeer
    from proof.observe.record import Blobs

    day, command = "2025-12-01", "m0-f0"
    date_path = "/data/visit_date"
    document = corpus_document("hq-questions")
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    expected_neighbors = {row.case_id: (row.case_type, dict(row.properties)["kept"]) for row in NEIGHBORS}
    hq_neighbors = {}
    original_stored = DevicePeer._stored

    def stored_with_properties(peer, submissions):
        receipts = original_stored(peer, submissions)
        for receipt in receipts:
            for case_id, case in receipt.get("cases", {}).items():
                case["properties"] = CommCareCase.objects.get_case(case_id, peer.served.domain).case_json
            for case_id in expected_neighbors:
                neighbor = CommCareCase.objects.get_case(case_id, peer.served.domain)
                hq_neighbors[case_id] = (neighbor.type, neighbor.case_json["kept"])
        return receipts

    monkeypatch.setattr(DevicePeer, "_stored", stored_with_properties)
    with hq_check(configuration) as (unit, _):
        app_id, receipt = _prepare(unit, document, "required-date", editor_driver)
        with formplayer.serve(unit, document, app_id, database=DATABASE, platforms={"android"}) as served:
            archive = observe.release_archive(served)
            for label, answer in (("untouched-picker", []), ("selected-date", [f"calendar:{day}"])):
                blobs, sent, stored = Blobs(), [], []
                result = observe.app(
                    served, blobs, label=f"retype-{label}", archive=archive, delivered=True,
                    commands=[command], questions={"/data/full_name": ["blue"], date_path: answer},
                    sent=sent, stored=stored, installation_languages=("en",), controls=True,
                )
                walk = blobs.get_json(result["answer"])["walks"][command]
                receipt[label] = {"walk": walk, "sent": len(sent), "stored": stored, "hqNeighbors": hq_neighbors}
                write_evidence("save-to-case-retype-required-date-android", receipt)
                form, = [step["form"] for step in walk["steps"] if step.get("screen") == "FormEntryActivity"]
                date_question, = [
                    question for screen in form["screens"] for question in screen["questions"]
                    if question["reference"] == f"{date_path}[1]"
                ]
                # The ordinary picker opens on the device's day before the
                # instance holds an answer. Next commits that visible value.
                assert date_question["required"] and date_question["answer"] is None, date_question
                assert date_question["widget"] == "DateWidget", date_question
                shown_day = date_question["control"]["civilDay"]
                assert shown_day and shown_day != day, date_question
                expected_day = day if answer else shown_day

                assert form["saved"]["finishing"] is True, form
                submission, = sent
                kept, = stored
                assert kept["form"]["normal"], kept
                instance = etree.fromstring(submission)
                assert instance.findtext("{*}visit_date") == expected_day
                changes = _changes(instance)
                assert _changes(etree.fromstring(kept["form"]["xml"].encode())) == changes
                assert [(change["type"], change["kept"]) for change in changes.values()] == [
                    ("patient", ["blue"]), ("visit", [expected_day]),
                ], changes
                final, = [row for row in form["saved"]["cases"] if row["id"].startswith("@device-case:")]
                assert final["type"] == "visit" and final["properties"]["kept"] == expected_day, final
                assert {
                    row["id"]: (row["type"], row["properties"]["kept"])
                    for row in form["saved"]["cases"] if row["id"] in expected_neighbors
                } == expected_neighbors
                assert hq_neighbors == expected_neighbors
                assert kept["cases"] == {
                    changes["again"]["id"]: {
                        "name": "blue", "type": "visit", "forms": [kept["instanceID"]],
                        "properties": {"kept": expected_day},
                    },
                }, kept


def test_hq_updates_the_own_case_after_retyping_that_same_identity(hq):
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase

    from proof.hq import redis as hq_redis
    from proof.hq.configuration import Configuration

    with hq_check(Configuration()) as (unit, _), hq_redis.shared(None), unit.committing():
        with unit.operation("seed case for retype and own write", b"same case"):
            submit_case_blocks([
                CaseBlock(case_id="own-patient", create=True, case_type="patient", case_name="Ada",
                          owner_id="worker", update={"notes": "original", "member": "007"}).as_text(),
                CaseBlock(case_id="another-patient", create=True, case_type="patient", case_name="Baraka",
                          owner_id="worker", update={"notes": "leave this"}).as_text(),
            ], unit.domain, user_id="worker", device_id="proof")
        with unit.operation("submit retype followed by the own case write", b"same case two blocks"):
            submit_case_blocks([
                CaseBlock(case_id="own-patient", update={"case_type": "patient_v2"}).as_text(),
                CaseBlock(case_id="own-patient", update={"notes": "patched"}).as_text(),
            ], unit.domain, user_id="worker", device_id="proof")
            changed = CommCareCase.objects.get_case("own-patient", unit.domain)
            unrelated = CommCareCase.objects.get_case("another-patient", unit.domain)
            assert (changed.case_id, changed.type, changed.name, changed.owner_id, changed.case_json) == (
                "own-patient", "patient_v2", "Ada", "worker", {"notes": "patched", "member": "007"},
            )
            assert (unrelated.type, unrelated.case_json) == ("patient", {"notes": "leave this"})
            write_evidence("type-change-before-own-case-write", {"target": changed.case_id, "type": changed.type,
                           "properties": changed.case_json, "unrelated": unrelated.case_json})


def test_hq_type_only_retype_retains_raw_values_on_existing_cases(hq, core_runner, basic_app):
    from casexml.apps.case.xml import V2
    from casexml.apps.phone.data_providers.case.utils import CaseSyncUpdate
    from casexml.apps.phone.xml import get_case_element
    from proof.core.artifacts import BASIC_APP, form_xmlns, read_archive_entry
    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase

    from proof.hq import redis as hq_redis
    from proof.hq.configuration import Configuration

    def properties(row):
        value = dict(row.properties)["kept"]
        return {"kept": value, "other": "7" if value == "007" else value, "unrelated": row.name}

    def rows(state):
        return {
            row.case_id: {"type": case.type, "properties": case.case_json}
            for row in NEIGHBORS
            if (case := CommCareCase.objects.get_case(row.case_id, state.domain))
        }

    with hq_check(Configuration()) as (unit, _):
        with hq_redis.shared(None), unit.committing():
            with unit.operation("retype:existing-seed", b"existing-values"):
                seeds = [
                    CaseBlock(
                        case_id=row.case_id, create=True, case_type=row.case_type, case_name=row.name,
                        owner_id="worker", update=properties(row),
                    ).as_text()
                    for row in NEIGHBORS
                ]
                submit_case_blocks(seeds, unit.domain, user_id="worker", device_id="proof")
                before = rows(unit)
            with unit.operation("retype:existing-submit", b"existing-values"):
                type_only = [
                    CaseBlock(case_id=case_id, update={"case_type": "visit"}).as_text()
                    for case_id in ("held-blue", "held-number")
                ]
                submit_case_blocks(type_only, unit.domain, user_id="worker", device_id="proof")
                after = rows(unit)
                # Serialize the actual submitted cases through HQ's OTA writer
                # and evaluate the resulting casedb in Core, including both
                # lexical and numeric consumers of the same retained value.
                updates = [CaseSyncUpdate(CommCareCase.objects.get_case(row.case_id, unit.domain), None)
                           for row in NEIGHBORS]
                blocks = [get_case_element(u.case, u.required_updates, V2) for u in updates]
                restore = casedata.restore(replace(DATABASE, cases=()), unit.domain, blocks)
                form = read_archive_entry(BASIC_APP, "modules-2/forms-1.xml")
                observed = {}
                for case_id in ("held-blue", "held-number"):
                    row = f"instance('casedb')/casedb/case[@case_id = '{case_id}']"
                    value = row + "/kept"
                    result = core_runner.evaluate(
                        app=basic_app, xmlns=form_xmlns(form),
                        restoreBase64=base64.b64encode(restore).decode(),
                        session={"command": "m2-f1", "data": {"case_id": case_id}},
                        expressions=[f"string({row}/@case_type)", f"string({value})",
                                     f"number({value}) = 7", f"number({value}) < 8",
                                     f"string({row}/unrelated)",
                                     f"string(if(true(), {value}, 9))", f"string(coalesce({value}, 9))",
                                     f"{value} = {row}/other", f"number({value}) = number({row}/other)"],
                    )
                    observed[case_id] = [reading["value"] for reading in result["values"]]
    write_evidence("retyped-case-expression-readings", observed)
    assert observed == {
        "held-blue": ["visit", "blue", "false", "false", "Unparsed text", "blue", "blue", "true", "false"],
        "held-number": ["visit", "007", "true", "true", "Numeric text", "007", "007", "false", "true"],
    }
    write_evidence("case-retype-existing-values", {"before": before, "after": after})
    assert before == {
        row.case_id: {"type": "patient", "properties": properties(row)}
        for row in NEIGHBORS
    }
    assert after == {
        case_id: {**case, "type": "patient" if case_id == "held-date" else "visit"}
        for case_id, case in before.items()
    }
