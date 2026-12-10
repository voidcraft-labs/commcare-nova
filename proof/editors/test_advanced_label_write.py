"""The Advanced Case Management editor keeps a passive label as an ordinary field write."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_advanced import BASE
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

CASE = "http://commcarehq.org/case/transaction/v2"
HOUSEHOLD = "label-witness-household"
MEMBER = "label-witness-member"
OTHER = "label-witness-other"
TEXT = "Notes from the worker"
QUESTION = "/data/seen_label"
LABEL_GROUP = "/data/visit_details"
GROUPED_QUESTION = f"{LABEL_GROUP}/seen_label"


def _seed(seen="before"):
    return [
        _case(HOUSEHOLD, _create("household", "Witness household") +
              "<update><village>From the selected household</village></update>"),
        _case(MEMBER, _create("member", "Witness member") +
              f'<index><parent case_type="household">{HOUSEHOLD}</parent></index>'
              f"<update><seen>{seen}</seen><notes>From the selected member</notes></update>"),
        _case(OTHER, _create("member", "Unrelated member") + "<update><seen>unrelated</seen></update>"),
    ]


def _restore(seen="before"):
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    for block in _seed(seen):
        restore.append(etree.fromstring(block.encode()))
    return etree.tostring(restore)


def _authored_label(unit, driver, variant="load_writes_a_label", *, grouped=None, interactive=False):
    authoring = Authoring(
        state=unit, documents={}, base=BASE.id, driver=driver, operation=unit.operation,
    )
    app_id = BASE.build(authoring)
    for menu, form in BASE.vellum:
        ops.builder_save(authoring, app_id, menu, form)
    question = QUESTION if grouped is None else GROUPED_QUESTION
    if grouped is None:
        registry.named_change(variant)(authoring, app_id)
    else:
        saved = ops.builder_save(authoring, app_id, 1, 0, edit={
            "way": "add-questions", "questions": [
                {"type": "FieldList" if grouped else "Group", "id": "visit_details", "label": "Visit details"},
                {"type": "Trigger", "id": "seen_label", "label": "Reviewed visit details",
                 "parent": "#form/visit_details",
                 **({"properties": {"appearance": ""}} if interactive else {})},
            ],
        })
        assert saved.saved and not saved.question_errors(), (saved.save_refusal, saved.question_errors())
        ops.set_json(authoring, app_id, "/modules/1/forms/0/actions/load_update_cases/1/case_properties/seen", {
            "doc_type": "ConditionalCaseUpdate", "question_path": question, "update_mode": "always",
        })

    def held_form():
        return operations.held_app(unit, app_id).get_module(1).get_form(0)

    form = held_form()
    page = pages.ADVANCED_CASE_MANAGEMENT
    saved = pages.fresh_section_save(driver, unit, page, app_id, form.unique_id)
    assert saved.save is not None and not saved.refused, (saved.alerts, saved.unsent, saved.response)
    form = held_form()
    load = form.actions.load_update_cases[1]
    assert load.case_tag == "load_member1"
    assert load.case_properties["seen"].question_path == question
    assert load.case_properties["seen"].update_mode == "always"
    assert load.case_properties["notes"].question_path == "/data/notes"
    return authoring, app_id, form


def _received(state, submission, relevant=True, closes=False, answer="OK", before="before", only_changed=False):
    root = etree.fromstring(submission)
    label = root.find(".//{*}seen_label")
    assert (label.text if label is not None else None) == (answer if relevant else None)
    assert root.findtext("{*}notes") == TEXT
    member = root.find(f".//{{{CASE}}}case[@case_id='{MEMBER}']")
    assert member is not None
    assert (member.find(f"{{{CASE}}}close") is not None) is closes
    update = member.find(f"{{{CASE}}}update")
    assert update.findtext(f"{{{CASE}}}notes") == TEXT
    writes = relevant and not (only_changed and before == answer)
    assert update.findtext(f"{{{CASE}}}seen") == (answer if writes else None)
    raw = operations.process_case_blocks(state, _submission(*_seed(before)))
    assert raw.refusal is None
    applied = operations.process_case_blocks(state, submission, cases=[case.case for case in raw.touched.values()])
    assert applied.refusal is None
    assert applied.touched[MEMBER].case.closed is closes
    assert applied.touched[MEMBER].case.case_json["seen"] == (answer if writes else before)
    assert applied.touched[MEMBER].case.case_json["notes"] == TEXT
    assert OTHER not in applied.touched


@pytest.mark.parametrize(("variant", "closes", "answer"), [
    ("load_writes_a_label", False, "OK"),
    ("load_writes_a_label_and_closes", True, "OK"),
    ("load_writes_a_preloaded_label", False, "From the selected member"),
    ("load_writes_a_label_preloaded_from_an_earlier_case", False, "From the selected household"),
    ("load_writes_a_label_preloaded_from_two_cases", False, "From the selected member"),
    ("load_writes_a_label_preloaded_from_two_cases_and_closes", True, "From the selected member"),
], ids=["update", "update-and-close", "preloaded", "preloaded-from-household", "preloaded-from-both", "preloaded-from-both-and-close"])
def test_advanced_editor_label_write_keeps_the_submitted_answer_and_case(
    hq, core_runner, editor_driver, tmp_path, variant, closes, answer
):
    with hq_check(BASE.configuration) as (unit, _):
        authoring, app_id, form = _authored_label(unit, editor_driver, variant)
        preloaded = "preloaded" in variant
        if variant == "load_writes_a_preloaded_label" or "preloaded_from_two_cases" in variant:
            assert form.actions.load_update_cases[1].preload[QUESTION] == "notes"
        if variant == "load_writes_a_label_preloaded_from_an_earlier_case" or "preloaded_from_two_cases" in variant:
            assert form.actions.load_update_cases[0].preload[QUESTION] == "village"

        def read(relevant):
            built = compare.build(unit, app_id, unit.record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-1/forms-0.xml"])
            (bind,) = xml.xpath("//*[local-name()='bind'][@calculate=$path]", path=QUESTION)
            assert bind.get("relevant") == f"count({QUESTION}) > 0"
            assert bind.get("nodeset").endswith("/case/update/seen")
            with admitted(core_runner, arrange(built.files, tmp_path / f"label-{relevant}")) as admission:
                assert admission["admitted"], admission["problems"]
                table = load_answer_table()
                table["novaKinds"]["label-control"] = [] if preloaded else ["OK"]
                table["novaKinds"]["adjacent-text"] = [TEXT]
                trace = core_runner.session(
                    admission["app"], restore=_restore(), answer_table=table,
                    question_kinds={QUESTION: "label-control", "/data/notes": "adjacent-text"},
                )
            (run,) = (
                one for one in trace["runs"] if (step := form_step(one)) and step.get("xmlns") == form.xmlns
            )
            assert run["end"] == "submitted", run.get("refusal")
            payload, _ = unmarked_submission(run)
            _received(unit, payload, relevant, closes, answer)

        read(True)
        if preloaded:
            return

        def hide(root, _form):
            (bind,) = root.xpath("//*[local-name()='bind'][@nodeset=$path]", path=QUESTION)
            bind.set("relevant", "false()")

        ops.set_form_source(authoring, app_id, 1, 0, hide, what="hide the label source")
        read(False)


@pytest.mark.parametrize("variant", ["load_writes_a_label", "load_writes_a_preloaded_label"], ids=["plain", "preloaded"])
@pytest.mark.reader("android")
def test_android_confirms_a_passive_label_before_the_advanced_member_update(hq, editor_driver, variant):
    from proof.android import observe
    from proof.formplayer import hq as forms_hq
    from proof.observe import casedata
    from proof.observe.record import Blobs

    with hq_check(BASE.configuration) as (unit, _):
        _, app_id, _ = _authored_label(unit, editor_driver, variant)
        database = casedata.database_of_restore(_restore())
        with forms_hq.serve(unit, None, app_id, database=database) as release:
            blobs, sent, stored = Blobs(), [], []
            result = observe.app(
                release, blobs, label="advanced-passive-label", archive=observe.release_archive(release),
                commands=["m1-f0"], questions={QUESTION: [], "/data/notes": [TEXT]},
                views=True, sent=sent, stored=stored,
            )
            walk = blobs.get_json(result["answer"])["walks"]["m1-f0"]
            assert len(sent) == 1, walk
            _received(unit, sent[0])
            (kept,) = stored
            assert "raised" not in kept, kept
            assert MEMBER in kept["cases"] and OTHER not in kept["cases"], kept


@pytest.mark.parametrize("variant", ["load_writes_a_label", "load_writes_a_preloaded_label"], ids=["plain", "preloaded"])
@pytest.mark.reader("webapps")
def test_web_apps_confirms_a_passive_label_before_the_advanced_member_update(
    hq, formplayer_runner, editor_driver, variant,
):
    from dataclasses import replace

    from proof.formplayer import hq as forms_hq
    from proof.observe import casedata
    from proof.webapps import steps
    from proof.webapps.hq import WEB_APPS_PRIVILEGE
    from proof.webapps.session import Session
    from proof.matrix.bases import _pages

    configuration = replace(BASE.configuration, privileges=BASE.configuration.privileges | {WEB_APPS_PRIVILEGE})
    with hq_check(configuration) as (unit, _):
        authoring, app_id, _ = _authored_label(unit, editor_driver, variant)
        _pages.turn_web_apps_on(authoring, app_id)
        database = casedata.database_of_restore(_restore())
        with forms_hq.serve(unit, None, app_id, runner=formplayer_runner, database=database) as release:
            session = Session(release, editor_driver)
            run = session.run([
                *steps.open_app("Member visits"), *steps.choose("Member visits"),
                *steps.click(f"#menu-region [id='row-{HOUSEHOLD}']"),
                *steps.select_case(MEMBER), *steps.choose("Untitled Form"),
                steps.SCREEN, *steps.answer("2", TEXT), *steps.submit_and_land(),
            ])
            assert not run.page_errors, run.page_errors
            submission, = session.hq.submissions
            _received(unit, submission.instance)


MEMBER_NOTES = {1: "notes"}
HOUSEHOLD_VILLAGE = {0: "village"}
BOTH_LOADS = {0: "village", 1: "notes"}

# Each preloaded message: the variant, the property each load (by position) preloads it from, and the starting
# value Android submits where the worker leaves the message as it is (the last load's in selection order). Web Apps
# submits OK for each.
PRELOADED_MESSAGES = [
    pytest.param("load_writes_a_preloaded_confirmation", MEMBER_NOTES, "From the selected member",
                 id="confirmation"),
    pytest.param("load_writes_a_preloaded_banner", MEMBER_NOTES, "From the selected member", id="banner"),
    pytest.param("load_writes_a_confirmation_preloaded_from_an_earlier_case", HOUSEHOLD_VILLAGE,
                 "From the selected household", id="confirmation-from-household"),
    pytest.param("load_writes_a_banner_preloaded_from_an_earlier_case", HOUSEHOLD_VILLAGE,
                 "From the selected household", id="banner-from-household"),
    pytest.param("load_writes_a_confirmation_preloaded_from_two_cases", BOTH_LOADS, "From the selected member",
                 id="confirmation-from-both"),
    pytest.param("load_writes_a_banner_preloaded_from_two_cases", BOTH_LOADS, "From the selected member",
                 id="banner-from-both"),
]


def _preloaded_message_kept(unit, submission, name, expected):
    """The answer a walk submitted for the preloaded message, required to be ``expected`` and held to the selected
    member's update and to HQ's case processing of it, and kept as evidence under ``name``."""
    root = etree.fromstring(submission)
    answer = root.findtext(".//{*}seen_label")
    write_evidence(f"{name}-answer", {"answer": answer, "expected": expected})
    assert answer == expected, (answer, expected)
    member = root.find(f".//{{{CASE}}}case[@case_id='{MEMBER}']")
    assert member is not None, submission
    update = member.find(f"{{{CASE}}}update")
    assert update.findtext(f"{{{CASE}}}notes") == TEXT
    assert update.findtext(f"{{{CASE}}}seen") == answer
    seeded = operations.process_case_blocks(unit, _submission(*_seed()))
    assert seeded.refusal is None
    applied = operations.process_case_blocks(unit, submission, cases=[case.case for case in seeded.touched.values()])
    assert applied.refusal is None, applied.refusal
    assert applied.touched[MEMBER].case.case_json["seen"] == expected
    assert applied.touched[MEMBER].case.case_json["notes"] == TEXT
    assert OTHER not in applied.touched
    write_evidence(name, {
        "answer": answer,
        "submitted": submission if isinstance(submission, str) else submission.decode(),
    })
    return answer


def _preloads(form):
    return {
        position: load.preload[QUESTION]
        for position, load in enumerate(form.actions.load_update_cases) if QUESTION in load.preload
    }


def _preloaded_message_app(unit, editor_driver, variant, preloads):
    authoring, app_id, form = _authored_label(unit, editor_driver, variant)
    assert _preloads(form) == preloads
    return authoring, app_id, form


def _held_preloaded_message(unit, app_id, original, preloads):
    form = operations.held_app(unit, app_id).get_module(1).get_form(0)
    assert (form.unique_id, form.xmlns) == (original.unique_id, original.xmlns)
    assert _preloads(form) == preloads
    assert form.actions.load_update_cases[1].case_properties["seen"].question_path == QUESTION


@pytest.mark.parametrize(("variant", "preloads", "starting"), PRELOADED_MESSAGES)
@pytest.mark.reader("android")
def test_android_keeps_a_preloaded_message_write_through_nova_republish(
    hq, editor_driver, variant, preloads, starting,
):
    """A confirmation or a banner the selected member's load saves back, which the member's load, the earlier
    household's load or both start from a stored property: Android's walk of the app made in HQ and of Nova's
    republish of it each submit the starting value (the last load's in selection order) and the same case change."""
    from proof.android import observe
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer import hq as forms_hq
    from proof.observe import casedata
    from proof.observe.record import Blobs

    with hq_check(BASE.configuration) as (unit, _):
        authoring, app_id, original = _preloaded_message_app(unit, editor_driver, variant, preloads)
        database = casedata.database_of_restore(_restore())
        answers, later_review = {}, None
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    authoring, BASE, app_id, 1, 0, QUESTION, f"preloaded-message-android-{variant}",
                )
            _held_preloaded_message(unit, app_id, original, preloads)
            with forms_hq.serve(unit, None, app_id, database=database) as release:
                blobs, sent, stored = Blobs(), [], []
                result = observe.app(
                    release, blobs, label=f"advanced-preloaded-message-{variant}-{phase}",
                    archive=observe.release_archive(release), commands=["m1-f0"],
                    questions={QUESTION: [], "/data/notes": [TEXT]}, views=True, sent=sent, stored=stored,
                )
                walk = blobs.get_json(result["answer"])["walks"]["m1-f0"]
                write_evidence(f"advanced-preloaded-message-android-{variant}-{phase}-walk", {
                    "walk": walk, "stored": stored,
                })
                [submission] = sent
                [kept] = stored
                assert "raised" not in kept, kept
                assert MEMBER in kept["cases"] and OTHER not in kept["cases"], kept
                answers[phase] = _preloaded_message_kept(
                    unit, submission, f"advanced-preloaded-message-android-{variant}-{phase}", starting,
                )
        assert answers == {"source": starting, "published": starting}, answers
        later_review()


@pytest.mark.parametrize(("variant", "preloads", "starting"), PRELOADED_MESSAGES)
@pytest.mark.reader("webapps")
def test_web_apps_keeps_a_preloaded_message_write_through_nova_republish(
    hq, formplayer_runner, editor_driver, variant, preloads, starting,
):
    """The same confirmation or banner walked in Web Apps: Formplayer's walk of the app made in HQ and of Nova's
    republish of it each submit OK in place of the starting value, and the same case change."""
    from dataclasses import replace

    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer import hq as forms_hq
    from proof.matrix.bases import _pages
    from proof.observe import casedata
    from proof.webapps import steps
    from proof.webapps.hq import WEB_APPS_PRIVILEGE
    from proof.webapps.session import Session

    configuration = replace(BASE.configuration, privileges=BASE.configuration.privileges | {WEB_APPS_PRIVILEGE})
    with hq_check(configuration) as (unit, _):
        authoring, app_id, original = _preloaded_message_app(unit, editor_driver, variant, preloads)
        _pages.turn_web_apps_on(authoring, app_id)
        database = casedata.database_of_restore(_restore())
        answers, later_review = {}, None
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    authoring, BASE, app_id, 1, 0, QUESTION, f"preloaded-message-web-apps-{variant}",
                )
                assert operations.held_app(unit, app_id).cloudcare_enabled
            _held_preloaded_message(unit, app_id, original, preloads)
            with forms_hq.serve(unit, None, app_id, runner=formplayer_runner, database=database) as release:
                session = Session(release, editor_driver)
                run = session.run([
                    *steps.open_app("Member visits"), *steps.choose("Member visits"),
                    *steps.click(f"#menu-region [id='row-{HOUSEHOLD}']"),
                    *steps.select_case(MEMBER), *steps.choose("Untitled Form"),
                    steps.SCREEN, *steps.answer("2", TEXT), *steps.submit_and_land(),
                ])
                assert not run.page_errors, run.page_errors
                write_evidence(f"advanced-preloaded-message-web-apps-{variant}-{phase}-screens", run.screens)
                submission, = session.hq.submissions
                answers[phase] = _preloaded_message_kept(
                    unit, submission.instance, f"advanced-preloaded-message-web-apps-{variant}-{phase}", "OK",
                )
        assert answers == {"source": "OK", "published": "OK"}, answers
        later_review()


@pytest.mark.reader("android")
def test_android_republishes_an_advanced_floating_banner_write_and_close(hq, editor_driver):
    from proof.android import observe
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer import hq as forms_hq
    from proof.observe import casedata
    from proof.observe.record import Blobs

    with hq_check(BASE.configuration) as (unit, _):
        authoring, app_id, original = _authored_label(unit, editor_driver, "load_writes_a_banner_and_closes")
        database = casedata.database_of_restore(_restore())
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(authoring, BASE, app_id, 1, 0, "/data/notes", "banner-close")
            form = operations.held_app(unit, app_id).get_module(1).get_form(0)
            assert form.unique_id == original.unique_id and form.xmlns == original.xmlns
            saved = pages.fresh_section_save(editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
            assert saved.save is not None and not saved.refused, (saved.alerts, saved.unsent, saved.response)
            with forms_hq.serve(unit, None, app_id, database=database) as release:
                blobs, sent, stored = Blobs(), [], []
                result = observe.app(
                    release, blobs, label=f"advanced-banner-close-{phase}", archive=observe.release_archive(release),
                    commands=["m1-f0"], questions={QUESTION: [], "/data/notes": [TEXT]},
                    views=True, sent=sent, stored=stored,
                )
                walk = blobs.get_json(result["answer"])["walks"]["m1-f0"]
                write_evidence(f"advanced-banner-close-{phase}", {"walk": walk, "stored": stored})
                [submission] = sent
                root = etree.fromstring(submission)
                assert root.findtext("{*}seen_label") == ""
                selected = root.find(f".//{{{CASE}}}case[@case_id='{MEMBER}']")
                assert selected is not None
                assert selected.find(f"{{{CASE}}}close") is not None
                assert selected.findtext(f"{{{CASE}}}update/{{{CASE}}}seen") == ""
                assert selected.findtext(f"{{{CASE}}}update/{{{CASE}}}notes") == TEXT
                [kept] = stored
                assert "raised" not in kept, kept
                assert MEMBER in kept["cases"] and OTHER not in kept["cases"], kept
                seeded = operations.process_case_blocks(unit, _submission(*_seed()))
                assert seeded.refusal is None
                applied = operations.process_case_blocks(unit, submission, cases=[case.case for case in seeded.touched.values()])
                assert applied.refusal is None
                assert applied.touched[MEMBER].case.closed
                assert applied.touched[MEMBER].case.case_json["seen"] == ""
                assert applied.touched[MEMBER].case.case_json["notes"] == TEXT
                assert OTHER not in applied.touched
        later_review()


@pytest.mark.reader("webapps")
def test_web_apps_keeps_the_opening_value_without_android_companion_results(
    hq, formplayer_runner, editor_driver,
):
    import json
    from dataclasses import replace
    from pathlib import Path

    from corehq.form_processor.models import CommCareCase

    from proof.formplayer import hq as forms_hq
    from proof.hq.conftest import nova_shaped_upload
    from proof.observe import casedata
    from proof.webapps import steps
    from proof.webapps.hq import WEB_APPS_PRIVILEGE
    from proof.webapps.session import Session

    capture = Path(__file__).parents[1] / "hq-reads/worker-choice-journeys/companion-result-with-opening-value.json"
    source = json.loads(json.loads(capture.read_text())["source"]["body"])
    configuration = replace(
        BASE.configuration, flags=BASE.configuration.flags | {"CASE_LIST_LOOKUP"},
        privileges=BASE.configuration.privileges | {WEB_APPS_PRIVILEGE},
    )
    with hq_check(configuration) as (unit, _):
        with unit.operation("web-apps-computed-companion-source", b"opening-value"):
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, source["name"])])
            app = operations.held_app(unit, app_id)
            app.cloudcare_enabled = True
            app.save()
        menu = operations.held_app(unit, app_id).get_module(0)
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused
        database = casedata.database_of_restore(_restore())
        with forms_hq.serve(unit, None, app_id, runner=formplayer_runner, database=database) as release:
            session = Session(release, editor_driver)
            with release.run("mixed-session-value-in-web-apps"):
                run = session._run([
                    *steps.open_app("Member visits"), *steps.choose("Member visits"),
                    *steps.click(f"#menu-region [id='row-{HOUSEHOLD}']", within=steps.WITHIN_MS),
                    *steps.select_case(MEMBER), *steps.choose("Untitled Form"),
                    *steps.arrive(form=True), steps.SCREEN, *steps.answer("2", TEXT), *steps.submit_and_land(),
                ], release.acting, deadline=75)
                assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
                [submission] = session.hq.submissions
                held = etree.fromstring(submission.instance)
                [observed] = held.xpath("/*/*[local-name()='observed']/text()")
                assert observed == "1:Clinic A:", submission.instance
                applied = CommCareCase.objects.get_case(MEMBER, unit.domain)
                assert applied.case_json["notes"] == TEXT
                write_evidence("web-apps-mixed-session-value", {
                    "screen": run.screens[0], "observed": observed, "written": applied.case_json["notes"],
                })


def _label_app_reader(unit, authoring, app_id, journey):
    from corehq import privileges
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix.author import READER
    from proof.matrix.retain import app_reads, project_data_reads, reading_input, run_bundle

    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, READER)

    def read_app(stage, **options):
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = app_reads(authoring, app_id, credential)
            project_data, media = project_data_reads(authoring, app_id, credential)
        source = reading_input(answers, project_data, media, BASE, claims="full")
        if stage == "source" or (stage == "later-HQ-edit" and journey.startswith("open-message-")):
            write_evidence(f"advanced-label-{journey}-{stage}", source)
        [read] = run_bundle([{
            "id": f"advanced-label-{journey}-{stage}",
            "mode": "first-read",
            "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
            **options,
        }])
        assert read["kind"] == "read", read.get("findings")
        raw = read["held"][0]["found"]
        return {key: value for key, value in raw.items() if key not in {"fieldParent", "refIndex"}}, read

    return read_app


@pytest.mark.parametrize("effect", [
    "earlier-load", "open-name-and-property", "earlier-load-after-preload", "open-name-after-preload",
    "grouped-earlier-load", "grouped-open-name-and-property",
    "grouped-earlier-load-after-facet-preloads", "grouped-open-after-facet-preloads",
])
def test_advanced_editor_keeps_a_label_across_case_action_placements(
    hq, core_runner, editor_driver, tmp_path, effect,
):
    from corehq.apps.app_manager.models import (
        AdvancedOpenCaseAction, CaseIndex, ConditionalCaseUpdate, FormActionCondition,
    )
    from proof.matrix.bases import _pages

    with hq_check(BASE.configuration) as (unit, _):
        grouped = effect.startswith("grouped-")
        earlier = effect.removeprefix("grouped-").startswith("earlier-load")
        question = GROUPED_QUESTION if grouped else QUESTION
        facets = effect.endswith("-after-facet-preloads")
        preloaded = effect.endswith("-after-preload") or facets
        variant = "load_writes_a_preloaded_label" if preloaded else "load_writes_a_label"
        expected = "Witness member" if facets else "From the selected member" if preloaded else "OK"
        authoring, app_id, form = _authored_label(
            unit, editor_driver, variant, grouped=facets if grouped else None,
        )

        def add_action(app):
            actions = app.get_module(1).get_form(0).actions
            if facets:
                actions.load_update_cases[0].preload[question] = "owner_id"
                actions.load_update_cases[1].preload[question] = "name"
            if earlier:
                actions.load_update_cases[0].case_properties["label_copy"] = ConditionalCaseUpdate(
                    question_path=question, update_mode="always",
                )
            else:
                actions.open_cases.append(AdvancedOpenCaseAction(
                    case_type="member", case_tag="open_member2",
                    name_update=ConditionalCaseUpdate(question_path=question, update_mode="always"),
                    case_properties={"label_copy": ConditionalCaseUpdate(question_path=question, update_mode="always")},
                    case_indices=[CaseIndex(tag="load_household0", reference_id="parent", relationship="child")],
                    open_condition=FormActionCondition(type="always"),
                    repeat_context="",
                ))

        _pages.change_app_model(authoring, app_id, f"label-placement:{effect}", add_action)
        saved = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert saved.save is not None and not saved.refused, (saved.alerts, saved.unsent, saved.response)
        actions = operations.held_app(unit, app_id).get_module(1).get_form(0).actions
        if facets:
            assert actions.load_update_cases[0].preload[question] == "owner_id"
            assert actions.load_update_cases[1].preload[question] == "name"
        if earlier:
            assert actions.load_update_cases[0].case_properties["label_copy"].question_path == question
        else:
            assert len(actions.open_cases) == 1
            assert actions.open_cases[0].name_update.question_path == question
            assert actions.open_cases[0].case_properties["label_copy"].question_path == question

        read_app = _label_app_reader(unit, authoring, app_id, effect)
        source_doc, _ = read_app("source")
        [label] = [uuid for uuid, field in source_doc["fields"].items()
                   if field["kind"] == "label" and field["id"] == "seen_label"]
        edited_label = "Did the worker record the visit?"
        _, read = read_app("nova-edit", emitApplication={
            "appId": app_id,
            "domain": unit.domain,
            "mutations": [{
                "kind": "updateField", "uuid": label, "targetKind": "label",
                "patch": {"label": {"parts": [{"kind": "text", "text": edited_label}]}},
            }],
        })
        application = read["application"]
        original_app = operations.held_app(unit, app_id)
        identities = [(menu.unique_id, [(item.unique_id, item.xmlns) for item in menu.forms])
                      for menu in original_app.modules]
        with unit.operation(f"publish-advanced-label-{effect}", effect.encode()):
            result = operations.apply_upload(
                unit, nova_shaped_upload(application, application["name"], app_id=app_id),
            )
        assert result.status == 200 and result.response["success"], result
        updated_app = operations.held_app(unit, app_id)
        assert [(menu.unique_id, [(item.unique_id, item.xmlns) for item in menu.forms])
                for menu in updated_app.modules] == identities
        reopened = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert reopened.save is not None and not reopened.refused, (reopened.alerts, reopened.unsent, reopened.response)

        assert edited_label in operations.held_app(unit, app_id).get_module(1).get_form(0).source

        built = compare.build(unit, app_id, unit.record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path / effect)) as admission:
            assert admission["admitted"], admission["problems"]
            table = load_answer_table()
            table["novaKinds"]["label-control"] = [] if preloaded else ["OK"]
            table["novaKinds"]["adjacent-text"] = [TEXT]
            trace = core_runner.session(
                admission["app"], restore=_restore(), answer_table=table,
                question_kinds={question: "label-control", "/data/notes": "adjacent-text"},
            )
        (run,) = (one for one in trace["runs"] if (step := form_step(one)) and step.get("xmlns") == form.xmlns)
        assert run["end"] == "submitted", run.get("refusal")
        payload, _ = unmarked_submission(run)
        _received(unit, payload, answer=expected)
        raw = operations.process_case_blocks(unit, _submission(*_seed()))
        assert raw.refusal is None
        applied = operations.process_case_blocks(unit, payload, cases=[entry.case for entry in raw.touched.values()])
        assert applied.refusal is None
        if earlier:
            case = applied.touched[HOUSEHOLD].case
            assert case.case_json["village"] == "From the selected household"
        else:
            [case] = [
                entry.case for case_id, entry in applied.touched.items()
                if case_id not in (HOUSEHOLD, MEMBER, OTHER)
            ]
            assert case.name == expected and case.type == "member"
            assert len(case.indices) == 1 and case.indices[0].referenced_id == HOUSEHOLD
        assert case.case_json["label_copy"] == expected
        from proof.editors import vellum

        published, _ = read_app("published")
        hq_label = "Visit recorded in the field"
        later = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id, edit={
            "way": "builder-model", "path": question, "label": hq_label,
        })
        assert later.loaded and later.saved and not later.page_errors, later
        assert hq_label in later.stored_source
        _, changed = read_app("later-HQ-edit", expected=published, reviewChanges=True)
        assert changed["review"]["kind"] == "changes", changed["review"]
        [reviewed_label] = [field for field in changed["review"]["target"]["fields"].values()
                            if field["id"] == "seen_label"]
        assert reviewed_label["label"] == {"parts": [{"kind": "text", "text": hq_label}]}
        write_evidence("advanced-label-placement", {"effect": effect, "targetType": case.type, "copy": expected})




@pytest.mark.parametrize(
    ("variant", "grouped", "preloaded"),
    [
        pytest.param("load_writes_an_interactive_label", None, False, id="confirmed-root"),
        pytest.param("load_writes_an_interactive_label", True, False, id="confirmed-field-list"),
        pytest.param("load_writes_an_interactive_label", False, True, id="preloaded-confirmation-in-group"),
        pytest.param("load_writes_a_banner", None, True, id="preloaded-banner"),
    ],
)
def test_advanced_open_can_name_a_case_from_an_interactive_or_preloaded_message(
    hq, core_runner, editor_driver, tmp_path, variant, grouped, preloaded,
):
    """The selected case's opening assignments and the worker's message answer can name a new case."""
    from corehq.apps.app_manager.models import (
        AdvancedOpenCaseAction, CaseIndex, ConditionalCaseUpdate, FormActionCondition,
    )
    from proof.matrix.bases import _pages

    with hq_check(BASE.configuration) as (unit, record):
        author, app_id, form = _authored_label(
            unit, editor_driver, variant, grouped=grouped,
            interactive=variant == "load_writes_an_interactive_label",
        )
        question = QUESTION if grouped is None else GROUPED_QUESTION

        def configure(app):
            actions = app.get_form(form.unique_id).actions
            if preloaded:
                actions.load_update_cases[0].preload[question] = "village"
                actions.load_update_cases[1].preload[question] = "notes"
            actions.open_cases.append(AdvancedOpenCaseAction(
                case_type="member", case_tag="open_member2",
                name_update=ConditionalCaseUpdate(question_path=question, update_mode="always"),
                case_properties={"label_copy": ConditionalCaseUpdate(question_path=question, update_mode="always")},
                case_indices=[CaseIndex(tag="load_household0", reference_id="parent", relationship="child")],
                open_condition=FormActionCondition(type="always"),
                repeat_context="",
            ))

        _pages.change_app_model(author, app_id, "open a case with the message value", configure)
        saved = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert saved.save and saved.save.status == 200 and not saved.refused
        [opened] = operations.held_app(unit, app_id).get_form(form.unique_id).actions.open_cases
        assert opened.name_update.question_path == opened.case_properties["label_copy"].question_path == question

        def worker(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            data = load_answer_table()
            scenarios = [([], "From the selected member")] if preloaded else [(["OK"], "OK")]
            if preloaded and variant != "load_writes_a_banner":
                scenarios.append((["OK"], "OK"))
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as install:
                assert install["admitted"], install["problems"]
                for choices, expected in scenarios:
                    data["novaKinds"]["label-control"] = choices
                    data["novaKinds"]["adjacent-text"] = [TEXT]
                    trace = core_runner.session(
                        install["app"], restore=_restore(), answer_table=data,
                        question_kinds={question: "label-control", "/data/notes": "adjacent-text"},
                    )
                    [run] = [one for one in trace["runs"] if (step := form_step(one)) and step.get("xmlns") == form.xmlns]
                    assert run["end"] == "submitted", run.get("refusal")
                    payload, _ = unmarked_submission(run)
                    _received(unit, payload, answer=expected)
                    seeded = operations.process_case_blocks(unit, _submission(*_seed()))
                    assert seeded.refusal is None
                    applied = operations.process_case_blocks(
                        unit, payload, cases=[entry.case for entry in seeded.touched.values()],
                    )
                    assert applied.refusal is None, applied.refusal
                    [case] = [entry.case for case_id, entry in applied.touched.items()
                              if case_id not in (HOUSEHOLD, MEMBER, OTHER)]
                    assert (case.type, case.name, case.case_json["label_copy"]) == ("member", expected, expected)
                    assert [index.referenced_id for index in case.indices] == [HOUSEHOLD]
                    write_evidence(f"{stage}-{'checked' if choices else 'opening'}", {
                        "variant": variant, "grouped": grouped, "preloaded": preloaded,
                        "name": case.name, "value": case.case_json["label_copy"], "submitted": payload.decode(),
                    })

        worker("hq-authored")
        read_app = _label_app_reader(unit, author, app_id, f"open-message-{variant}-{grouped}")
        adopted, source_read = read_app("source")
        assert "case-names-checked" in source_read["firstPublish"], source_read["firstPublish"]
        [label] = [key for key, field in adopted["fields"].items() if field["id"] == "seen_label"]
        [operation] = [
            operation for one in adopted["forms"].values()
            for operation in one.get("caseOperations", [])
            if operation["action"] == "create" and any(
                write["property"] == "label_copy" for write in operation.get("writes", [])
            )
        ]
        assert operation["name"]["term"]["uuid"] == label
        [copy] = [write for write in operation["writes"] if write["property"] == "label_copy"]
        assert copy["value"]["term"]["uuid"] == label

        edit = "Please review the name on this record"
        _, edited = read_app("nova-edit", emitApplication={
            "appId": app_id, "domain": unit.domain,
            "mutations": [{
                "kind": "updateField", "uuid": label, "targetKind": "label",
                "patch": {"label": {"parts": [{"kind": "text", "text": edit}]}},
            }],
        })
        original = operations.held_app(unit, app_id)

        def identities(app):
            return [(menu.unique_id, [(item.unique_id, item.xmlns) for item in menu.forms])
                    for menu in app.modules]

        application = edited["application"]
        write_evidence(f"advanced-label-open-message-{variant}-{grouped}-published-app", application)
        with author.step("upload-open-case-from-message"):
            pushed = operations.apply_upload(
                unit, nova_shaped_upload(application, application["name"], app_id=app_id),
            )
        assert pushed.status == 200 and pushed.response["success"], pushed
        reopened = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
        published_app = operations.held_app(unit, app_id)
        assert identities(published_app) == identities(original)
        [kept] = published_app.get_form(form.unique_id).actions.open_cases
        assert (kept.case_tag, kept.repeat_context) == (opened.case_tag, opened.repeat_context)
        assert kept.case_properties["label_copy"].question_path == question
        source = ops.builder_save(author, app_id, 1, 0).stored_source
        assert edit in source
        # The original Step 7 first-publish change applies to the case name
        # alone. Its generated trim must read the exact original message path.
        name_path = kept.name_update.question_path
        assert name_path == question.rsplit("/", 1)[0] + "/nova_trimmed_seen_label"
        [binding] = etree.fromstring(source.encode()).xpath(
            "//*[local-name()='bind' and @nodeset=$target]", target=name_path,
        )
        assert binding.get("calculate").startswith(f"replace({question}, ")
        assert binding.get("relevant") == f"count({question}) > 0"
        worker("nova-published")

        from proof.editors import vellum

        published, _ = read_app("published")
        later_label = "Review the name with the worker"
        later = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id, edit={
            "way": "builder-model", "path": question, "label": later_label,
        })
        assert later.loaded and later.saved and not later.page_errors
        _, reviewed = read_app("later-HQ-edit", expected=published, reviewChanges=True)
        assert reviewed["review"]["kind"] == "changes", reviewed["review"]
        assert reviewed["review"]["target"]["fields"][label]["label"] == {
            "parts": [{"kind": "text", "text": later_label}],
        }


@pytest.mark.parametrize("field_list", [False, True], ids=["group", "field-list"])
def test_vellum_grouped_label_reaches_advanced_case_update(
    hq, core_runner, editor_driver, tmp_path, field_list,
):
    label_path = GROUPED_QUESTION
    with hq_check(BASE.configuration) as (unit, _):
        _, app_id, form = _authored_label(unit, editor_driver, grouped=field_list)
        assert "Reviewed visit details" in form.source
        kept = operations.held_app(unit, app_id).get_module(1).get_form(0)
        assert kept.actions.load_update_cases[1].case_properties["seen"].question_path == label_path
        built = compare.build(unit, app_id, unit.record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path / "grouped-label")) as admission:
            assert admission["admitted"], admission["problems"]
            table = load_answer_table()
            table["novaKinds"]["label-control"] = ["OK"]
            table["novaKinds"]["adjacent-text"] = [TEXT]
            trace = core_runner.session(
                admission["app"], restore=_restore(), answer_table=table,
                question_kinds={label_path: "label-control", "/data/notes": "adjacent-text"},
            )
        (run,) = (one for one in trace["runs"] if (step := form_step(one)) and step.get("xmlns") == form.xmlns)
        assert run["end"] == "submitted", run.get("refusal")
        payload, _ = unmarked_submission(run)
        write_evidence("grouped-label-submission", payload.decode() if isinstance(payload, bytes) else payload)
        _received(unit, payload)


@pytest.mark.parametrize("label_names_case", [False, True], ids=["write", "name-and-write"])
def test_advanced_editor_writes_a_label_from_each_repeat_row(
    hq, core_runner, editor_driver, tmp_path, label_names_case,
):
    from corehq.apps.app_manager.models import (
        AdvancedOpenCaseAction, CaseIndex, ConditionalCaseUpdate, FormActionCondition,
    )
    from proof.matrix.bases import _pages

    repeat = "/data/visits"
    label = f"{repeat}/rechecked"
    name = f"{repeat}/identifier"
    name_source = label if label_names_case else name
    expected_name = "OK" if label_names_case else "Retained visit"
    with hq_check(BASE.configuration) as (unit, _):
        authoring, app_id, form = _authored_label(unit, editor_driver)
        saved = ops.builder_save(authoring, app_id, 1, 0, edit={"way": "add-questions", "questions": [
            {"type": "Int", "id": "visit_count", "label": "How many visits?", "properties": {"defaultValue": "2"}},
            {"type": "Repeat", "id": "visits", "label": "Visits", "properties": {"repeat_count": "#form/visit_count"}},
            {"type": "Text", "id": "identifier", "label": "Visit name", "parent": "#form/visits"},
            {"type": "Trigger", "id": "rechecked", "label": "Reviewed this visit", "parent": "#form/visits"},
        ]})
        assert saved.saved and not saved.question_errors(), (saved.save_refusal, saved.question_errors())

        def add_open(app):
            actions = app.get_module(1).get_form(0).actions
            actions.open_cases.append(AdvancedOpenCaseAction(
                case_type="member", case_tag="open_member2",
                name_update=ConditionalCaseUpdate(question_path=name_source, update_mode="always"),
                case_properties={
                    "label_copy": ConditionalCaseUpdate(question_path=label, update_mode="always"),
                    "root_label_copy": ConditionalCaseUpdate(question_path=QUESTION, update_mode="always"),
                },
                case_indices=[CaseIndex(tag="load_household0", reference_id="parent", relationship="child")],
                open_condition=FormActionCondition(type="always"),
                repeat_context=repeat,
            ))

        _pages.change_app_model(authoring, app_id, "write-label-from-each-repeat-row", add_open)
        saved = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert saved.save is not None and not saved.refused, (saved.alerts, saved.unsent, saved.response)
        [opened] = operations.held_app(unit, app_id).get_module(1).get_form(0).actions.open_cases
        assert opened.repeat_context == repeat
        assert opened.name_update.question_path == name_source
        assert opened.case_properties["label_copy"].question_path == label
        assert opened.case_properties["root_label_copy"].question_path == QUESTION


        read_app = _label_app_reader(unit, authoring, app_id, "repeat-label-name" if label_names_case else "repeat-label-write")
        source, _ = read_app("source")
        [label_uuid] = [key for key, value in source["fields"].items() if value["id"] == "rechecked"]
        _, publication = read_app("nova-edit", emitApplication={
            "appId": app_id, "domain": unit.domain,
            "mutations": [{
                "kind": "updateField", "uuid": label_uuid, "targetKind": "label",
                "patch": {"label": {"parts": [{"kind": "text", "text": "Review each repeated visit"}]}},
            }],
        })
        original = operations.held_app(unit, app_id)
        identities = [(menu.unique_id, [(item.unique_id, item.xmlns) for item in menu.forms])
                      for menu in original.modules]
        application = publication["application"]
        with unit.operation("publish-repeated-advanced-label", b"repeated label"):
            response = operations.apply_upload(
                unit, nova_shaped_upload(application, application["name"], app_id=app_id),
            )
        assert response.status == 200 and response.response["success"], response
        published = operations.held_app(unit, app_id)
        assert [(menu.unique_id, [(item.unique_id, item.xmlns) for item in menu.forms])
                for menu in published.modules] == identities
        reopened = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert reopened.save and not reopened.refused, (reopened.alerts, reopened.unsent, reopened.response)
        assert "Review each repeated visit" in operations.held_app(unit, app_id).get_module(1).get_form(0).source

        built = compare.build(unit, app_id, unit.record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path / "repeated-passive-label")) as admission:
            assert admission["admitted"], admission["problems"]
            table = load_answer_table()
            table["novaKinds"]["label-control"] = ["OK"]
            table["novaKinds"]["adjacent-text"] = [TEXT]
            table["novaKinds"]["visit-name"] = ["Retained visit"]
            table["novaKinds"]["visit-count"] = ["2"]
            trace = core_runner.session(
                admission["app"], restore=_restore(), answer_table=table,
                question_kinds={
                    QUESTION: "label-control", label: "label-control",
                    "/data/notes": "adjacent-text", name: "visit-name",
                    "/data/visit_count": "visit-count",
                },
            )
        (run,) = (one for one in trace["runs"] if (step := form_step(one)) and step.get("xmlns") == form.xmlns)
        assert run["end"] == "submitted", run.get("refusal")
        payload, _ = unmarked_submission(run)
        _received(unit, payload)
        root = etree.fromstring(payload)
        rows = root.findall("{*}visits")
        assert len(rows) == 2
        raw = operations.process_case_blocks(unit, _submission(*_seed()))
        assert raw.refusal is None
        applied = operations.process_case_blocks(unit, payload, cases=[entry.case for entry in raw.touched.values()])
        assert applied.refusal is None
        ids = []
        for row in rows:
            assert row.findtext("{*}rechecked") == "OK"
            block = row.find(f"{{{CASE}}}case")
            assert block is not None
            case_id = block.get("case_id")
            ids.append(case_id)
            created = applied.touched[case_id].case
            assert created.name == expected_name
            assert created.case_json["label_copy"] == created.case_json["root_label_copy"] == "OK"
            assert len(created.indices) == 1 and created.indices[0].referenced_id == HOUSEHOLD
        assert len(set(ids)) == 2
        assert OTHER not in applied.touched
        write_evidence("repeated-advanced-label-effects", {"repeat": repeat, "records": len(ids)})


@pytest.mark.parametrize("placement", ["own-load", "earlier-load", "open"])
def test_advanced_editor_build_and_case_processing_keep_portable_unicode_write_keys(
    hq, core_runner, editor_driver, tmp_path, placement,
):
    """Advanced Case Management's property editor differs from Vellum's Basic mapping validator."""
    from corehq.apps.app_manager.models import (
        AdvancedOpenCaseAction, CaseIndex, ConditionalCaseUpdate, FormActionCondition,
    )
    from proof.matrix.bases import _pages

    label_property = "aЖ١"
    note_property = "aéΩ"
    previous = "prénom"
    previous_label = "Reviewed before"
    expected_label = previous_label if placement == "earlier-load" else "OK"

    def write(path):
        return ConditionalCaseUpdate(question_path=path, update_mode="always")

    with hq_check(BASE.configuration) as (unit, record):
        authoring, app_id, original_form = _authored_label(unit, editor_driver)

        def configure(app):
            actions = app.get_module(1).get_form(0).actions
            if placement == "open":
                actions.open_cases.append(AdvancedOpenCaseAction(
                    case_type="member", case_tag="open_member2", name_update=write("/data/notes"),
                    case_properties={label_property: write(QUESTION)},
                    case_indices=[CaseIndex(tag="load_household0", reference_id="parent", relationship="child")],
                    open_condition=FormActionCondition(type="always"), repeat_context="",
                ))
            else:
                load = actions.load_update_cases[int(placement == "own-load")]
                load.case_properties[label_property] = write(QUESTION)
                load.case_properties[note_property] = write("/data/notes")
                if placement == "earlier-load":
                    load.preload[QUESTION] = previous

        _pages.change_app_model(authoring, app_id, f"unicode case keys in {placement}", configure)
        for _ in range(2):
            saved = pages.fresh_section_save(
                editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, original_form.unique_id,
            )
            assert saved.save is not None and saved.save.status == 200 and not saved.refused, (
                saved.alerts, saved.unsent, saved.response,
            )
            saved = ops.builder_save(authoring, app_id, 1, 0)
            assert not saved.question_errors(), saved.question_errors()
        form = operations.held_app(unit, app_id).get_module(1).get_form(0)
        if placement == "open":
            properties = form.actions.open_cases[0].case_properties
        else:
            properties = form.actions.load_update_cases[int(placement == "own-load")].case_properties
            assert properties[note_property].question_path == "/data/notes"
        assert properties[label_property].question_path == QUESTION
        assert (form.unique_id, form.xmlns) == (original_form.unique_id, original_form.xmlns)
        read_app = _label_app_reader(unit, authoring, app_id, f"unicode-properties-{placement}")
        held, _ = read_app("source")
        [label] = [key for key, field in held["fields"].items() if field["id"] == "seen_label"]
        assert any(write["property"] == label_property
                   for field_form in held["forms"].values()
                   for action in field_form.get("caseOperations", [])
                   for write in action.get("writes", []))
        edit = "Reviewed the current visit"

        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules]

        before = identities()
        _, edited = read_app("nova-edit", emitApplication={
            "appId": app_id, "domain": unit.domain,
            "mutations": [{
                "kind": "updateField", "uuid": label, "targetKind": "label",
                "patch": {"label": {"parts": [{"kind": "text", "text": edit}]}},
            }],
        })
        application = edited["application"]
        with authoring.step("unicode-property-nova-upload"):
            pushed = operations.apply_upload(
                unit, nova_shaped_upload(application, application["name"], app_id=app_id),
            )
        assert pushed.status == 200 and pushed.response["success"], pushed
        saved = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, original_form.unique_id,
        )
        assert saved.save is not None and saved.save.status == 200 and not saved.refused
        reopened = ops.builder_save(authoring, app_id, 1, 0)
        assert not reopened.question_errors() and edit in reopened.stored_source
        assert identities() == before

        built = compare.build(unit, app_id, record)
        assert not built.errors, built.errors
        table = load_answer_table()
        table["novaKinds"]["label-control"] = [] if placement == "earlier-load" else ["OK"]
        table["novaKinds"]["adjacent-text"] = [TEXT]
        restored = etree.fromstring(_restore())
        if placement == "earlier-load":
            household = restored.find(f".//{{{CASE}}}case[@case_id='{HOUSEHOLD}']")
            etree.SubElement(household.find(f"{{{CASE}}}update"), f"{{{CASE}}}{previous}").text = previous_label
        with admitted(core_runner, arrange(built.files, tmp_path)) as install:
            assert install["admitted"], install["problems"]
            trace = core_runner.session(
                install["app"], restore=etree.tostring(restored, encoding="utf-8"), answer_table=table,
                question_kinds={QUESTION: "label-control", "/data/notes": "adjacent-text"},
            )
        [run] = [one for one in trace["runs"]
                 if (step := form_step(one)) and step.get("xmlns") == form.xmlns]
        assert run["end"] == "submitted", run.get("refusal")
        submitted, _ = unmarked_submission(run)
        if placement == "open":
            document = etree.fromstring(submitted)
            [changed] = [block.get("case_id") for block in document.iter(f"{{{CASE}}}case")
                         if block.find(f"{{{CASE}}}create") is not None]
        else:
            changed = MEMBER if placement == "own-load" else HOUSEHOLD
        original = operations.process_case_blocks(unit, _submission(*_seed()))
        assert original.refusal is None
        consumed = operations.process_case_blocks(
            unit, submitted, cases=[one.case for one in original.touched.values()],
        )
        assert consumed.refusal is None, consumed.refusal
        chosen = consumed.touched[changed].case
        assert chosen.case_json[label_property] == expected_label
        assert OTHER not in consumed.touched
        if placement != "open":
            assert chosen.case_json[note_property] == TEXT
        from proof.editors import vellum

        published, _ = read_app("published")
        later_label = "Reviewed in the field"
        later = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id, edit={
            "way": "builder-model", "path": QUESTION, "label": later_label,
        })
        assert later.loaded and later.saved and not later.page_errors
        _, changed = read_app("later-HQ-edit", expected=published, reviewChanges=True)
        assert changed["review"]["kind"] == "changes", changed["review"]
        [reviewed] = [field for field in changed["review"]["target"]["fields"].values()
                      if field["id"] == "seen_label"]
        assert reviewed["label"] == {"parts": [{"kind": "text", "text": later_label}]}
        write_evidence(f"advanced-case-property-unicode-{placement}", {
            "chosen": changed, "savedCaseData": chosen.case_json, "submission": submitted.decode(),
        })


@pytest.mark.reader("webapps")
@pytest.mark.parametrize(("key", "opens"), [("aZ1", True), ("aЖ١", False)])
def test_web_apps_opens_only_the_ascii_advanced_case_write(
    hq, formplayer_runner, editor_driver, key, opens,
):
    from dataclasses import replace

    from corehq.apps.app_manager.models import ConditionalCaseUpdate
    from corehq.form_processor.models import CommCareCase

    from proof.formplayer import hq as forms_hq
    from proof.matrix.bases import _pages
    from proof.observe import casedata
    from proof.webapps import steps
    from proof.webapps.hq import WEB_APPS_PRIVILEGE
    from proof.webapps.session import Session

    configuration = replace(BASE.configuration, privileges=BASE.configuration.privileges | {WEB_APPS_PRIVILEGE})
    with hq_check(configuration) as (unit, _):
        authoring, app_id, form = _authored_label(unit, editor_driver)
        _pages.turn_web_apps_on(authoring, app_id)

        def write_property(app):
            load = app.get_module(1).get_form(0).actions.load_update_cases[1]
            load.case_properties[key] = ConditionalCaseUpdate(question_path="/data/notes", update_mode="always")

        _pages.change_app_model(authoring, app_id, "advanced case key", write_property)
        saved = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert saved.save and saved.save.status == 200 and not saved.refused
        assert key in operations.held_app(unit, app_id).get_form(form.unique_id).actions.load_update_cases[1].case_properties
        database = casedata.database_of_restore(_restore())
        with forms_hq.serve(unit, None, app_id, runner=formplayer_runner, database=database) as release:
            session = Session(release, editor_driver)
            with release.run(f"advanced-case-property-{key}"):
                run = session._run([
                    *steps.open_app("Member visits"), *steps.choose("Member visits"),
                    *steps.click(f"#menu-region [id='row-{HOUSEHOLD}']"),
                    *steps.select_case(MEMBER), *steps.choose("Untitled Form"),
                    *steps.arrive(any_screen=True), steps.SCREEN,
                    *([*steps.answer("2", TEXT), *steps.submit_and_land()] if opens else []),
                ], release.acting, deadline=90)
                assert run.page_errors == [] and run.dialogs == []
                [screen] = run.screens
                case = CommCareCase.objects.get_case(MEMBER, unit.domain)
                if opens:
                    assert screen["form"]["title"] == "Untitled Form"
                    [submission] = session.hq.submissions
                    assert etree.fromstring(submission.instance).findtext(f".//{{{CASE}}}{key}") == TEXT
                    assert case.case_json[key] == TEXT
                else:
                    assert "form" not in screen, screen
                    assert len(screen["alerts"]) == 1 and "SAXParseException" in screen["alerts"][0]
                    assert not session.hq.submissions
                    assert key not in case.case_json


@pytest.mark.parametrize(("path", "has_later_selection", "indexed", "automatic", "interactive", "label_through_link"), [
    ("parent/last_visit", False, False, False, False, False),
    ("parent/host/last_visit", False, False, False, False, False),
    ("parent/last_visit", True, False, False, False, False),
    ("parent/host/last_visit", True, False, False, False, False),
    ("parent/last_visit", False, True, False, False, False),
    ("parent/last_visit", False, False, True, False, False),
    ("parent/host/last_visit", False, False, True, False, False),
    ("parent/last_visit", False, False, True, True, False),
    ("parent/host/last_visit", False, False, True, True, False),
    ("parent/last_visit", False, False, True, True, True),
    ("parent/host/last_visit", False, False, True, False, True),
], ids=[
    "own-parent", "own-host", "middle-parent", "middle-host", "indexed-build-refusal",
    "automatic-parent", "automatic-host", "automatic-confirmation-parent", "automatic-confirmation-host",
    "confirmation-writes-to-parent", "passive-label-writes-to-host",
])
def test_advanced_later_load_writes_through_the_selected_records_ordered_links(
    hq, core_runner, editor_driver, tmp_path, path, has_later_selection, indexed, automatic, interactive, label_through_link,
):
    """The later load's own record determines the write, even when an earlier load is also present."""
    from corehq.apps.app_manager.helpers.validators import AdvancedFormValidator
    from corehq.apps.app_manager.models import AutoSelectCase, CaseIndex, ConditionalCaseUpdate, LoadUpdateAction

    from proof.matrix.bases import _pages

    host = "clinic-holding-the-member"
    receiver = host if "/host/" in path else HOUSEHOLD
    label_property = path.rsplit("/", 1)[0] + "/seen" if label_through_link else "seen"
    label_receiver = receiver if label_through_link else MEMBER
    with hq_check(BASE.configuration) as (unit, record):
        variant = "load_writes_an_interactive_label" if interactive else "load_writes_a_label"
        authoring, app_id, form = _authored_label(unit, editor_driver, variant)

        def through_links(app):
            menu = app.get_module(1)
            loads = menu.get_form(0).actions.load_update_cases
            # The editor permits a later load with an independent selection.
            # A load configured as a child has a different build grammar.
            if not indexed:
                loads[1].case_index = CaseIndex()
            if automatic:
                loads[1].details_module = None
                loads[1].auto_select = AutoSelectCase(
                    mode="raw", value_key=f"'{MEMBER}'",
                )
            loads[1].case_properties[path] = ConditionalCaseUpdate(
                question_path="/data/notes", update_mode="always",
            )
            if label_through_link:
                loads[1].case_properties[label_property] = loads[1].case_properties.pop("seen")
            if has_later_selection:
                loads.append(LoadUpdateAction(
                    case_type="member", case_tag="load_member2", details_module=menu.unique_id,
                ))

        _pages.change_app_model(authoring, app_id, "write from later load through links", through_links)
        for _ in range(2):
            saved = pages.fresh_section_save(
                editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
            )
            assert saved.save and saved.save.status == 200 and not saved.refused, (
                saved.unsent, saved.response, saved.alerts,
            )
        current = operations.held_app(unit, app_id).get_form(form.unique_id)
        assert current.actions.load_update_cases[1].case_properties[path].question_path == "/data/notes"
        assert path not in current.actions.load_update_cases[0].case_properties
        assert current.actions.load_update_cases[1].case_properties[label_property].question_path == QUESTION
        if automatic:
            assert current.actions.load_update_cases[1].auto_select.value_key == f"'{MEMBER}'"
            assert not current.actions.load_update_cases[1].case_index.tag
        if has_later_selection:
            assert len(current.actions.load_update_cases) == 3
            assert path not in current.actions.load_update_cases[2].case_properties
        if indexed:
            errors = AdvancedFormValidator(current).check_actions()
            assert any(error.get("type") == "update_case word illegal" and error.get("word") == path
                       and error.get("case_tag") == "load_member1" for error in errors), errors
            write_evidence("advanced-write-through-indexed-load-build-refusal", errors)
            return
        def worker_writes(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors

            restore = etree.fromstring(_restore())
            unrelated = restore.find(f".//{{{CASE}}}case[@case_id='{OTHER}']")
            restore.remove(unrelated)
            household = restore.find(f".//{{{CASE}}}case[@case_id='{HOUSEHOLD}']")
            index = etree.SubElement(household, f"{{{CASE}}}index")
            etree.SubElement(index, f"{{{CASE}}}host", case_type="clinic", relationship="extension").text = host
            restore.append(etree.fromstring(_case(host, _create("clinic", "Unselected clinic")).encode()))
            table = load_answer_table()
            table["novaKinds"]["label-control"] = ["OK"]
            table["novaKinds"]["adjacent-text"] = [TEXT]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as install:
                assert install["admitted"], install["problems"]
                trace = core_runner.session(
                    install["app"], restore=etree.tostring(restore), answer_table=table,
                    question_kinds={QUESTION: "label-control", "/data/notes": "adjacent-text"},
                )
            valid = [one for one in trace["runs"]
                     if (step := form_step(one)) and step.get("xmlns") == form.xmlns]
            assert len(valid) == 1, trace
            [walk] = valid
            assert walk["end"] == "submitted", walk.get("refusal")
            submission, _ = unmarked_submission(walk)
            targets = {
                block.get("case_id"): block.findtext(f"{{{CASE}}}update/{{{CASE}}}last_visit")
                for block in etree.fromstring(submission).iter(f"{{{CASE}}}case")
                if block.find(f"{{{CASE}}}update/{{{CASE}}}last_visit") is not None
            }
            assert targets == {receiver: TEXT}, submission
            raw = operations.process_case_blocks(unit, _submission(*(
                etree.tostring(case).decode() for case in restore.iter(f"{{{CASE}}}case")
            ), etree.tostring(unrelated).decode()))
            assert raw.refusal is None, raw.refusal
            applied = operations.process_case_blocks(
                unit, submission, cases=[entry.case for entry in raw.touched.values()],
            )
            assert applied.refusal is None, applied.refusal
            assert applied.touched[receiver].case.case_json["last_visit"] == TEXT
            assert OTHER not in applied.touched
            changes = [(block.get("case_id"), block.findtext(f"{{{CASE}}}update/{{{CASE}}}seen"))
                       for block in etree.fromstring(submission).iter(f"{{{CASE}}}case")
                       if block.find(f"{{{CASE}}}update/{{{CASE}}}seen") is not None]
            assert changes == [(label_receiver, "OK")], submission
            assert applied.touched[label_receiver].case.case_json["seen"] == "OK", applied
            if label_through_link:
                assert applied.touched[MEMBER].case.case_json["seen"] == "before", applied
            write_evidence(f"advanced-write-through-{path.replace('/', '-')}-{has_later_selection}-{automatic}-{interactive}-{label_through_link}-{stage}", {
                "path": path, "receivingCase": receiver, "submitted": targets, "value": TEXT, "confirmation": changes[0],
            })

        worker_writes("hq-source")
        if has_later_selection or automatic:
            route = "automatic-confirmation" if interactive else "automatic" if automatic else "earlier-independent"
            journey = f"{route}-write-{path.replace('/', '-')}{'-linked-label' if label_through_link else ''}"
            read_app = _label_app_reader(unit, authoring, app_id, journey)
            doc, _ = read_app("source")
            [label] = [key for key, field in doc["fields"].items() if field["id"] == "seen_label"]
            assert doc["fields"][label].get("askForConfirmation", False) is interactive
            update = "Did the worker review this visit?"
            _, edited = read_app("nova-edit", emitApplication={
                "appId": app_id,
                "domain": unit.domain,
                "mutations": [{
                    "kind": "updateField", "uuid": label, "targetKind": "label",
                    "patch": {"label": {"parts": [{"kind": "text", "text": update}]}},
                }],
            })
            application = edited["application"]

            def identities():
                return [(menu.unique_id, [(other.unique_id, other.xmlns) for other in menu.forms])
                        for menu in operations.held_app(unit, app_id).modules]

            original_ids = identities()
            with authoring.step(f"{route}-load-nova-upload"):
                result = operations.apply_upload(
                    unit, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert result.status == 200 and result.response["success"], result
            reopened = pages.fresh_section_save(
                editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
            )
            assert reopened.save and reopened.save.status == 200 and not reopened.refused
            assert update in ops.builder_save(authoring, app_id, 1, 0).stored_source
            assert identities() == original_ids
            round_trip = operations.held_app(unit, app_id).get_form(form.unique_id)
            assert round_trip.actions.load_update_cases[1].case_properties[path].question_path == "/data/notes"
            assert round_trip.actions.load_update_cases[1].case_properties[label_property].question_path == QUESTION
            assert all(not ({path, label_property} & load.case_properties.keys()) for i, load in
                       enumerate(round_trip.actions.load_update_cases) if i != 1)
            if automatic:
                assert round_trip.actions.load_update_cases[1].auto_select.value_key == f"'{MEMBER}'"
            worker_writes("nova-and-reopened")
            from proof.editors import vellum

            published, _ = read_app("published")
            later_label = "Visit reviewed after the appointment"
            later = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id, edit={
                "way": "builder-model", "path": QUESTION, "label": later_label,
            })
            assert later.loaded and later.saved and not later.page_errors
            _, reviewed = read_app("later-HQ-edit", expected=published, reviewChanges=True)
            assert reviewed["review"]["kind"] == "changes", reviewed["review"]
            assert reviewed["review"]["target"]["fields"][label]["label"] == {
                "parts": [{"kind": "text", "text": later_label}],
            }


@pytest.mark.parametrize("actions, container", [
    pytest.param({"preload"}, None, id="preload"),
    pytest.param({"edited-only"}, None, id="edited-only"),
    pytest.param({"close"}, None, id="close"),
    pytest.param({"preload", "edited-only", "close"}, None, id="combined"),
    pytest.param({"preload", "edited-only", "close"}, "Group", id="combined-group"),
    pytest.param({"preload", "edited-only", "close"}, "FieldList", id="combined-field-list"),
])
def test_advanced_automatic_confirmation_keeps_the_authored_case_action(
    hq, core_runner, editor_driver, tmp_path, actions, container,
):
    """A case can be loaded by ID while the message and another answer update it."""
    from corehq.apps.app_manager.models import AutoSelectCase, CaseIndex, FormActionCondition

    from proof.matrix.bases import _pages

    edited_only = "edited-only" in actions
    closes = "close" in actions
    configuration = replace(
        BASE.configuration,
        flags=BASE.configuration.flags | ({"SAVE_ONLY_EDITED_FORM_FIELDS"} if edited_only else set()),
    )
    variant = "-".join(sorted(actions))
    question = QUESTION if container is None else GROUPED_QUESTION
    if container is not None:
        variant += f"-{container.lower()}"
    with hq_check(configuration) as (unit, record):
        author, app_id, form = _authored_label(
            unit, editor_driver, "load_writes_an_interactive_label",
            grouped=None if container is None else container == "FieldList",
            interactive=True,
        )

        def configure(app):
            current = app.get_form(form.unique_id)
            loaded = current.actions.load_update_cases[1]
            loaded.case_index = CaseIndex()
            loaded.details_module = None
            loaded.auto_select = AutoSelectCase(mode="raw", value_key=f"'{MEMBER}'")
            loaded.case_properties["seen"].question_path = question
            if "preload" in actions:
                loaded.preload[question] = "notes"
            if edited_only:
                loaded.case_properties["seen"].update_mode = "edit"
            if closes:
                loaded.close_condition = FormActionCondition(type="always")

        _pages.change_app_model(author, app_id, f"automatic-message-{variant}", configure)
        saved = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        loaded = operations.held_app(unit, app_id).get_form(form.unique_id).actions.load_update_cases[1]
        assert loaded.auto_select.value_key == f"'{MEMBER}'"
        assert loaded.case_properties["seen"].question_path == question
        if "preload" in actions:
            assert loaded.preload[question] == "notes"
        if edited_only:
            assert loaded.case_properties["seen"].update_mode == "edit"
        if closes:
            assert loaded.close_condition.type == "always"

        def worker(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            table = load_answer_table()
            table["novaKinds"]["label-control"] = ["OK"]
            table["novaKinds"]["adjacent-text"] = [TEXT]
            outcomes = {}
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as install:
                assert install["admitted"], install["problems"]
                scenarios = [("before", "OK", True)]
                if edited_only:
                    scenarios.append(("OK", "OK", True))
                if "preload" in actions:
                    scenarios.append(("before", "From the selected member", False))
                for before, answer, worker_checks in scenarios:
                    table["novaKinds"]["label-control"] = ["OK"] if worker_checks else []
                    runs = core_runner.session(
                        install["app"], restore=_restore(before), answer_table=table,
                        question_kinds={question: "label-control", "/data/notes": "adjacent-text"},
                    )
                    [walk] = [one for one in runs["runs"]
                              if (step := form_step(one)) and step.get("xmlns") == form.xmlns]
                    assert walk["end"] == "submitted", walk.get("refusal")
                    submitted, _ = unmarked_submission(walk)
                    _received(unit, submitted, answer=answer, closes=closes, before=before, only_changed=edited_only)
                    outcomes[f"prior={before}, worker checked={worker_checks}"] = submitted.decode()
            write_evidence(f"automatic-message-{variant}-{stage}", outcomes)

        worker("hq-source")
        read_app = _label_app_reader(unit, author, app_id, f"automatic-message-{variant}")
        adopted, _ = read_app("source")
        [label] = [key for key, field in adopted["fields"].items() if field["id"] == "seen_label"]
        assert adopted["fields"][label]["askForConfirmation"] is True
        [visit] = [one for one in adopted["forms"].values()
                   if any(write["property"] == "seen"
                          for op in one.get("caseOperations", []) for write in op.get("writes", []))]
        [write] = [write for op in visit["caseOperations"] for write in op.get("writes", [])
                   if write["property"] == "seen"]
        assert write.get("onlyIfChanged", False) is edited_only
        edit = "Did you complete the visit?"
        _, edited = read_app("nova-edit", emitApplication={
            "appId": app_id, "domain": unit.domain,
            "mutations": [{
                "kind": "updateField", "uuid": label, "targetKind": "label",
                "patch": {"label": {"parts": [{"kind": "text", "text": edit}]}},
            }],
        })
        application = edited["application"]

        def identities():
            return [(menu.unique_id, [(other.unique_id, other.xmlns) for other in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules]

        original_ids = identities()
        with author.step("upload-automatic-message"):
            pushed = operations.apply_upload(
                unit, nova_shaped_upload(application, application["name"], app_id=app_id),
            )
        assert pushed.status == 200 and pushed.response["success"], pushed
        reopened = pages.fresh_section_save(
            editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
        assert edit in ops.builder_save(author, app_id, 1, 0).stored_source
        assert identities() == original_ids
        worker("reopened")

        from proof.editors import vellum

        published, _ = read_app("published")
        later_label = "Did you complete the scheduled visit?"
        later = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id, edit={
            "way": "builder-model", "path": question, "label": later_label,
        })
        assert later.loaded and later.saved and not later.page_errors
        _, reviewed = read_app("later-HQ-edit", expected=published, reviewChanges=True)
        assert reviewed["review"]["kind"] == "changes", reviewed["review"]
        assert reviewed["review"]["target"]["fields"][label]["label"] == {
            "parts": [{"kind": "text", "text": later_label}],
        }
