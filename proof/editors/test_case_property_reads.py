"""A selected case's literal property names survive HQ saves and two Nova publishes.

The preloads are Basic form actions. The calculations are independent reads of the restored case.
Changing two reads to another existing key must leave the case, its other reads and the list filter alone.
The signed Web Apps worker also reads a key the oldest supported Android lexer cannot read.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.client import load_answer_table
from proof.core.test_session import form_step, screens
from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists, new_app
from proof.matrix.registry import Declaration
from proof.observe import casedata
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

BASE = replace(new_app.BASE, configuration=Configuration(privileges={"CLOUDCARE"}))
WEB = replace(BASE, declaration=Declaration("web-apps"))
NAME = "Member visits"
MENU = "Members"
SELECTED = "selected-member"
ORIGINAL = "aΩprobe"
OTHER = "aΩrenamed"
MISSING = "aΩmissing"
GEORGIAN = "aაprobe"
GEORGIAN_VALUE = "Georgian value"
STAMP = "2025-12-01T08:00:00.000Z"
NOTE = "Reviewed"
VALUES = {
    ORIGINAL: "original value", OTHER: "other value", "aOprobe": "Latin O",
    "Ωprobe": "x", "_probe": "underscored", "first.name": "dotted", "first_name": "plain",
}
DATABASE = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
    casedata.CaseRecord(
        "excluded-member", "member", "A different member", casedata.USER_ID, STAMP, STAMP, None,
        (("Ωprobe", "no"), ("probe", "x"), (ORIGINAL, "wrong member"), (MISSING, "wrong record")),
    ),
    casedata.CaseRecord(
        SELECTED, "member", "Selected member", casedata.USER_ID, STAMP, STAMP, None, tuple(VALUES.items()),
    ),
))


def _source(title, web_only):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(title)
    form.new_question("note", "Review note")
    form.new_question("loaded", "On record")
    form.new_question("absent", "Missing value")
    if web_only:
        form.new_question("web_loaded", "Other recorded value")
    selected = "instance('commcaresession')/session/data/case_id"
    row = f"instance('casedb')/casedb/case[@case_id = {selected}]"
    for field, key in (
        ("calculated", ORIGINAL), ("unchanged", ORIGINAL), ("alternative", OTHER), ("missing", MISSING),
        ("greek", "Ωprobe"), ("underscore", "_probe"), ("dotted", "first.name"),
    ):
        form.new_question(field, None, None, calculate=f"{row}/{key}")
    if web_only:
        form.new_question("web_calculated", None, None, calculate=f"{row}/{GEORGIAN}")
    model = form._model
    for index, (name, source) in enumerate((("casedb", "casedb"), ("commcaresession", "session")), start=1):
        model.insert(index, etree.Element(f"{{{form.ns['x']}}}instance", id=name, src=f"jr://instance/{source}"))
    return form.tostring(xml_declaration=True).decode()


def _author(author, *, web_only=False):
    from corehq.apps.app_manager.models import PreloadAction

    app_id = _pages.new_app(author)
    _pages.rename_app(author, app_id, NAME)
    _pages.turn_web_apps_on(author, app_id)
    _pages.new_case_module(author, app_id, name=MENU, case_type="member")
    _pages.delete_form(author, app_id, 0, 0)
    ops.upload_form_source(author, app_id, 0, 0, lambda title: _source(title, web_only), "member-read")
    _pages.save_case_actions(author, app_id, 0, 0, updates={"review_note": "/data/note"})
    columns = [_pages.column("name", "Name")]
    case_lists.save_list(author, app_id, 0, columns=columns, sort_elements=[], filter="Ωprobe = 'x'")
    _pages.save_case_detail(author, app_id, 0, columns=columns)

    # The Basic tab keeps an existing preload but offers no Add control (hq_case_management.py).
    def preload(app):
        loads = {"/data/loaded": ORIGINAL, "/data/absent": MISSING}
        if web_only:
            loads["/data/web_loaded"] = GEORGIAN
        app.get_module(0).get_form(0).actions.case_preload = PreloadAction(preload=loads)

    _pages.change_app_model(author, app_id, "load the properties on the selected case", preload)
    saved = ops.builder_save(author, app_id, 0, 0)
    assert saved.loaded and saved.saved and not saved.page_errors, saved
    return app_id


def test_hq_checks_the_same_case_child_differently_in_a_preload_and_a_form_condition(hq, editor_driver):
    """IndexedFormBaseValidator.check_case_properties and FormBaseValidator.validate_for_build use distinct rules."""
    from corehq.apps.app_manager.xpath_validator import validate_xpath

    with hq_check(BASE.configuration) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = _author(author)
        for key in ("probe", "Ωprobe"):
            # The exact form condition of the hq-case-management matrix example, paired with its ASCII control.
            condition = f"count(instance('casedb')/casedb/case[@case_type = 'member'][{key} = 'x']) > 0"
            result = validate_xpath(condition, allow_case_hashtags=True)
            ops.set_json(author, app_id, "/modules/0/forms/0/form_filter", condition)
            errors = compare.build(state, app_id, record).errors
            write_evidence(f"case-read-condition-{key}", {"condition": condition, "validator": result, "errors": errors})
            assert result.is_valid == (key == "probe"), result
            assert [error["type"] for error in errors] == ([] if key == "probe" else ["form filter has xpath error"])

        ops.set_json(author, app_id, "/modules/0/forms/0/form_filter", None)
        for key in (ORIGINAL, "Ωprobe", "_probe", "first.name"):
            ops.set_json(author, app_id, "/modules/0/forms/0/actions/case_preload/preload/~1data~1loaded", key)
            errors = compare.build(state, app_id, record).errors
            assert [(error["type"], error.get("word")) for error in errors] == (
                [] if key == ORIGINAL else [("update_case word illegal", key)]
            ), errors


def _check_reads(doc, key, base):
    assert doc["appSettings"].get("runsOnlyOn") == base.declaration.runs_only_on
    [form] = doc["forms"].values()
    fields = {field["id"]: field for field in doc["fields"].values()}
    loads = {"loaded": key, "absent": MISSING}
    if base.declaration == WEB.declaration:
        loads["web_loaded"] = GEORGIAN
        assert fields["web_calculated"]["calculate"]["term"] == {
            "kind": "form-case", "caseType": "member", "property": GEORGIAN,
        }
    assert len(form["openingAssignments"]) == len(loads)
    assert {doc["fields"][row["field"]]["id"]: row["property"] for row in form["openingAssignments"]} == loads
    for row in form["openingAssignments"]:
        assert row["source"] == {"kind": "own"} and not row.get("via")
    for field, prop in (
        ("calculated", key), ("unchanged", ORIGINAL), ("alternative", OTHER), ("missing", MISSING),
        ("greek", "Ωprobe"), ("underscore", "_probe"), ("dotted", "first.name"),
    ):
        assert fields[field]["calculate"]["term"] == {"kind": "form-case", "caseType": "member", "property": prop}


def _retarget(doc, base):
    _check_reads(doc, ORIGINAL, base)
    [form] = doc["forms"].values()
    [load] = [row for row in form["openingAssignments"] if row["property"] == ORIGINAL]
    [field] = [item for item in doc["fields"].values() if item["id"] == "calculated"]
    return [
        {
            "kind": "updateForm", "uuid": form["uuid"], "patch": {},
            "entryChange": {
                "operation": "edit-assignment", "uuid": load["uuid"],
                "value": {"field": load["field"], "source": load["source"], "property": OTHER},
            },
        },
        {
            "kind": "updateField", "uuid": field["uuid"], "targetKind": "hidden",
            "patch": {"calculate": {"kind": "term", "term": {
                "kind": "form-case", "caseType": "member", "property": OTHER,
            }}},
        },
    ]


def _check_web_review(source):
    # The same HQ answers must offer only Web Apps. The source already enables it,
    # and reading an existing property must not change who owns the case.
    review, both = retain.run_bundle([
        {"id": "web-case-reads", "mode": "first-read", "input": source,
         "holds": [{"key": "app", "pointer": "", "value": None}]},
        {"id": "both-case-reads", "mode": "first-read",
         "input": {**source, "declaration": Declaration(None).as_json()}},
    ])
    assert review["kind"] == "read", review.get("findings")
    assert review["declaration"] == WEB.declaration.as_json()
    assert both["kind"] == "declaration-not-offered" and both["offered"] == [review["declaration"]], both
    # Each read has its own restriction even though either one rules out Android.
    assert {
        "expressions-and-data/web-apps-case-property-read", "forms-and-case-writes/web-apps-case-preload",
    } <= set(retain.claimed(review))
    changes = review["firstPublish"]
    write_evidence("case-reads-webapps-review", {"offered": both["offered"], "firstPublish": changes})
    # HQ's Case Management page saves a null operator for unconditional actions.
    assert {"forms-and-settings-rewritten", "case-settings-respelled"} <= set(changes)
    assert not {"web-apps-turned-on", "web-apps-turned-off", "owner-rule-given-to-worker"}.intersection(changes)
    _check_reads(review["held"][0]["found"], ORIGINAL, WEB)


def _journey(author, worker, observe, *, base=BASE):
    web_only = base.declaration == WEB.declaration
    app_id = _author(author, web_only=web_only)
    state = author.state
    module = operations.held_app(state, app_id).get_module(0)
    form = module.get_form(0)

    def capture(source, stage, first_publish):
        write_evidence(f"{stage}-reader-source", source)
        if web_only and first_publish:
            _check_web_review(source)

    for phase, key in (("hq", ORIGINAL), ("published", ORIGINAL), ("retargeted", OTHER)):
        name = f"case-reads-{worker}-{phase}"
        if phase != "hq":
            label = "Review the visit" if phase == "published" else "Review the other value"
            review = republish_linked_form(
                author, base, app_id, 0, 0, "/data/note", name,
                first_edit=(label, {"label": {"parts": [{"kind": "text", "text": label}]}}),
                reader_username=f"{name}@example.com",
                extra_mutations=(lambda doc: _retarget(doc, base)) if phase == "retargeted" else None,
                capture_source=lambda source, stage=name, first=phase == "published": capture(source, stage, first),
            )
        for page, target in ((pages.CASE_MANAGEMENT, form.unique_id), (pages.CASE_LIST, module.unique_id)):
            saved = pages.fresh_section_save(author.driver, state, page, app_id, target)
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.unsent, saved.alerts)
            assert not saved.run["pageErrors"], saved.run["pageErrors"]
        held = operations.held_app(state, app_id).get_form(form.unique_id)
        assert held.xmlns == form.xmlns
        loads = {"/data/loaded": key, "/data/absent": MISSING}
        if web_only:
            loads["/data/web_loaded"] = GEORGIAN
        assert held.actions.case_preload.preload == loads
        raw = observe(app_id, name, VALUES[key])
        write_evidence(f"{name}-submission", raw.decode())
        data = etree.fromstring(raw)
        assert etree.QName(data).namespace == form.xmlns
        case, = data.iter(f"{{{compare.CASE_XMLNS}}}case")
        assert case.get("case_id") == SELECTED
        [update] = case.findall(f"{{{compare.CASE_XMLNS}}}update")
        assert [(etree.QName(child).localname, child.text) for child in update] == [("review_note", NOTE)]
        expected = {
            "loaded": VALUES[key], "calculated": VALUES[key], "unchanged": "original value", "alternative": "other value",
            "absent": "", "missing": "", "greek": "x", "underscore": "underscored", "dotted": "dotted", "note": NOTE,
        }
        if web_only:
            expected.update(web_loaded=GEORGIAN_VALUE, web_calculated=GEORGIAN_VALUE)
        assert {field: data.findtext(f"{{*}}{field}") for field in expected} == expected, raw
        if phase != "hq":
            _check_reads(review(), key, base)


def test_core_reads_the_selected_member_after_editor_saves_and_republishing(hq, editor_driver, core_runner, tmp_path):
    with hq_check(BASE.configuration) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        table = load_answer_table()
        table["novaKinds"].update({"keep-preload": [], "review-note": [NOTE]})

        def observe(app_id, name, _loaded):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / name)) as app:
                assert app["admitted"], app["problems"]
                trace = core_runner.session(
                    app["app"], restore=casedata.restore(DATABASE, state.domain), answer_table=table,
                    question_kinds={
                        "/data/note": "review-note", "/data/loaded": "keep-preload", "/data/absent": "keep-preload",
                    },
                )
            write_evidence(f"{name}-core", trace)
            [run] = [run for run in trace["runs"] if form_step(run)]
            assert run["end"] == "submitted", run
            [listed] = screens(run, "case-list")
            assert [row["caseId"] for row in listed["rows"]] == [SELECTED]
            raw, _ = unmarked_submission(run)
            received = operations.process_case_blocks(state, raw, cases=casedata.hq_cases(DATABASE, state.domain))
            assert received.refusal is None and set(received.touched) == {SELECTED}, received
            assert received.touched[SELECTED].case.case_json == {**VALUES, "review_note": NOTE}
            return raw

        _journey(author, "core", observe)


@pytest.mark.reader("webapps")
def test_signed_web_apps_reads_the_selected_member_after_republishing(hq, editor_driver, formplayer_runner):
    from corehq.form_processor.models import CommCareCase

    from proof.formplayer.hq import serve
    from proof.webapps import steps
    from proof.webapps.session import Session

    with hq_check(WEB.configuration) as (state, _):
        author = Authoring(state, {}, WEB.id, editor_driver, state.operation)
        excluded, selected = DATABASE.cases
        values = {**VALUES, GEORGIAN: GEORGIAN_VALUE, "aaprobe": "Latin a"}
        excluded = replace(excluded, properties=(*excluded.properties, (GEORGIAN, "wrong member")))
        database = replace(DATABASE, cases=(excluded, replace(selected, properties=tuple(values.items()))))

        def observe(app_id, name, loaded):
            with serve(
                state, None, app_id, runner=formplayer_runner, database=database, label=name, platforms={"web-apps"},
            ) as release:
                session = Session(release, editor_driver)
                with release.run(name):
                    run = session._run([
                        *steps.open_app(NAME), *steps.choose(MENU), steps.SCREEN,
                        *steps.select_case(SELECTED), *steps.choose("Followup Form"), steps.SCREEN,
                        *steps.answer("0", NOTE), *steps.submit_and_land(),
                    ], release.acting, deadline=60)
                    write_evidence(f"{name}-screens", run.screens)
                    assert not run.page_errors and not run.dialogs, run
                    listed, opened = run.screens
                    assert [row["id"] for row in listed["list"]["rows"]] == [f"row-{SELECTED}"]
                    _, present, absent, web = opened["form"]["questions"]
                    assert (present["answer"], absent["answer"], web["answer"]) == (loaded, "", values[GEORGIAN])
                    [submitted] = session.hq.submissions
                    saved = CommCareCase.objects.get_case(SELECTED, state.domain)
                    assert saved.owner_id == release.worker.user_id == database.user_id
                    assert saved.case_json == {**values, "review_note": NOTE}
                    other = CommCareCase.objects.get_case(excluded.case_id, state.domain)
                    assert other.owner_id == excluded.owner_id and other.case_json == dict(excluded.properties)
                    return submitted.instance

        _journey(author, "webapps", observe, base=WEB)


@pytest.mark.reader("android")
def test_installed_android_reads_the_selected_member_after_republishing(hq, editor_driver):
    from proof.android import observe as android
    from proof.android.test_case_lists import _first_list, _texts
    from proof.android.test_form_reads import _app, _completed_walk, _shown
    from proof.formplayer.hq import serve

    with hq_check(BASE.configuration) as (state, _):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def observe(app_id, name, loaded):
            with serve(state, None, app_id, database=DATABASE, label=name) as release:
                stored = []
                answer, sent = _app(
                    release, android.release_archive(release), name, commands=["m0-f0"], views=True, stored=stored,
                    questions={"/data/note": [NOTE], "/data/loaded": [], "/data/absent": []},
                )
            write_evidence(f"{name}-device", {"answer": answer, "stored": stored})
            form = _completed_walk(answer, "m0-f0")
            listed = _first_list(answer["walks"]["m0-f0"])
            assert [_texts(row)[0] for row in listed["rows"]] == ["Selected member"]
            assert loaded in _shown(form, "/data/loaded[1]")
            [receipt] = stored
            assert "raised" not in receipt and receipt["form"]["normal"] and set(receipt["cases"]) == {SELECTED}, receipt
            assert receipt["cases"][SELECTED]["properties"] == {**VALUES, "review_note": NOTE}
            [raw] = sent
            return raw

        _journey(author, "android", observe)
