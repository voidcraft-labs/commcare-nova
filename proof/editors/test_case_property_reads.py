"""A selected case's literal property names survive HQ saves and two Nova publishes.

The preloads are Basic form actions. The calculations are independent reads of the restored case.
Changing two reads to another existing key must leave the case, its other reads and the list filter alone.
The signed Web Apps worker also reads a key the oldest supported Android lexer cannot read.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.checks.manifest_value_classes import _worker_name_acceptance
from proof.checks.xpath_tree import same
from proof.core.client import load_answer_table
from proof.core.test_session import form_step, screens
from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, retain
from proof.matrix.author import READER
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
MEMBER_FILTER = "Ωprobe = 'x' and __proto__ = 'exact value'"
ORIGINAL = "aΩprobe"
OTHER = "aΩrenamed"
MISSING = "aΩmissing"
GEORGIAN = "aაprobe"
GEORGIAN_VALUE = "Georgian value"
STAMP = "2025-12-01T08:00:00.000Z"
NOTE = "Reviewed"
LITERAL_CHILDREN = ("name", "owner_id", "status", "userid")
OPTIONAL_ATTRIBUTES = {"external_id": "lookup-1", "state": "active", "category": "adult"}
VALUES = {
    ORIGINAL: "original value", OTHER: "other value", "aOprobe": "Latin O",
    "Ωprobe": "x", "_probe": "underscored", "first.name": "dotted", "first_name": "plain",
    "__proto__": "exact value", "__Proto__": "mixed value", "constructor": "own value",
    "travel_zone": "south",
}
DATABASE = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
    casedata.CaseRecord(
        "excluded-member", "member", "A different member", casedata.USER_ID, STAMP, STAMP, "lookup-1",
        (("Ωprobe", "no"), ("probe", "x"), (ORIGINAL, "wrong member"), (MISSING, "wrong record"),
         ("travel_zone", "north"), ("current_status", "active"), ("patient_type", "adult"),
         ("__proto__", "exact value")),
    ),
    casedata.CaseRecord(
        "near-match", "member", "Another member", casedata.USER_ID, STAMP, STAMP, None,
        (("Ωprobe", "x"), ("__proto__", "different"), ("__Proto__", "exact value")),
    ),
    casedata.CaseRecord(
        SELECTED, "member", "Selected member", casedata.USER_ID, STAMP, STAMP, None, tuple(VALUES.items()),
    ),
    casedata.CaseRecord(
        "another-record", "outreach", "Outside the menu", casedata.USER_ID, STAMP, STAMP, None,
        (("travel_zone", "north"), ("state", "active"), ("category", "adult"),
         ("current_status", "other"), ("patient_type", "other")),
    ),
))


def _source(title, web_only):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(title)
    form.new_question("note", "Review note")
    form.new_question("loaded", "On record")
    form.new_question("absent", "Missing value")
    for child in LITERAL_CHILDREN:
        form.new_question(f"literal_{child}", None, None)
    if web_only:
        form.new_question("web_loaded", "Other recorded value")
    selected = "instance('commcaresession')/session/data/case_id"
    row = f"instance('casedb')/casedb/case[@case_id = {selected}]"
    other = "instance('casedb')/casedb/case[@case_id = 'another-record']"
    form.new_question("loaded_children", None, None, calculate=f"count({other}/*)")
    form.new_question("enough_children", None, None, calculate=f"count({other}[count(*) > 10])")
    for zone in ("north", "west"):
        form.new_question(
            f"count_{zone}", None, None,
            calculate=f"count(instance('casedb')/casedb/case[travel_zone = '{zone}'])",
        )
    for name, value in OPTIONAL_ATTRIBUTES.items():
        form.new_question(
            f"matches_{name}", None, None,
            calculate=f"count(instance('casedb')/casedb/case[@{name} = '{value}'])",
        )
        form.new_question(
            f"present_{name}", None, None,
            calculate=f"count(instance('casedb')/casedb/case/@{name})",
        )
    for field, key in (
        ("calculated", ORIGINAL), ("unchanged", ORIGINAL), ("alternative", OTHER), ("missing", MISSING),
        ("greek", "Ωprobe"), ("underscore", "_probe"), ("dotted", "first.name"),
        ("exact", "__proto__"), ("mixed", "__Proto__"), ("own_value", "constructor"),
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
    case_lists.save_list(author, app_id, 0, columns=columns, sort_elements=[], filter=MEMBER_FILTER)
    _pages.save_case_detail(author, app_id, 0, columns=columns)

    # The Basic tab keeps an existing preload but offers no Add control (hq_case_management.py).
    def preload(app):
        loads = {"/data/loaded": ORIGINAL, "/data/absent": MISSING}
        # Python's end-of-string anchor admits one final newline. HQ keeps
        # the original spelling in JSON but its name and owner aliases no
        # longer match, so the generated XPath reads those actual children.
        loads.update({f"/data/literal_{child}": child + "\n" for child in LITERAL_CHILDREN})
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
        for key in (ORIGINAL, "Ωprobe", "_probe", "first.name", "__proto__"):
            ops.set_json(author, app_id, "/modules/0/forms/0/actions/case_preload/preload/~1data~1loaded", key)
            errors = compare.build(state, app_id, record).errors
            assert [(error["type"], error.get("word")) for error in errors] == (
                [] if key == ORIGINAL else [("update_case word illegal", key)]
            ), errors


def _check_reads(doc, key, base):
    assert doc["appSettings"].get("runsOnlyOn") == base.declaration.runs_only_on
    [form] = doc["forms"].values()
    fields = {field["id"]: field for field in doc["fields"].values()}
    children = {"kind": "choice-row-node", "detail": "children"}
    loaded = fields["loaded_children"]["calculate"]
    assert loaded["kind"] == "count" and loaded["via"]["kind"] == "project"
    assert loaded["via"]["of"]["source"] == "casedb" and loaded["via"]["value"] == children
    enough = fields["enough_children"]["calculate"]
    assert enough["kind"] == "count" and enough["via"]["source"] == "casedb"
    key_test, limit = enough["via"]["where"]
    assert [key_test] == loaded["via"]["of"]["where"]
    assert key_test["right"]["term"]["value"] == "another-record"
    assert limit["kind"] == "gt" and limit["right"]["term"]["value"] == 10
    assert limit["left"] == {"kind": "count", "via": {"kind": "term", "term": children}}
    for zone in ("north", "west"):
        count = fields[f"count_{zone}"]["calculate"]
        assert count["kind"] == "count" and count["via"]["source"] == "casedb"
        [condition] = count["via"]["where"]
        assert condition["left"]["term"] == {"kind": "restored-property", "name": "travel_zone"}
        assert condition["right"]["term"]["value"] == zone
    for name, value in OPTIONAL_ATTRIBUTES.items():
        attribute = {"kind": "restored-property", "name": name, "attribute": True}
        count = fields[f"matches_{name}"]["calculate"]
        assert count["kind"] == "count" and count["via"]["source"] == "casedb"
        [condition] = count["via"]["where"]
        assert condition["left"]["term"] == attribute and condition["right"]["term"]["value"] == value
        present = fields[f"present_{name}"]["calculate"]
        assert present["kind"] == "count" and present["via"]["kind"] == "project"
        assert present["via"]["of"]["source"] == "casedb" and present["via"]["value"] == attribute
    declared = {prop["name"] for owner in doc["caseTypes"] for prop in owner["properties"]}
    assert declared.isdisjoint({"travel_zone", "state", "current_status", "category", "patient_type"}), declared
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
    for child in LITERAL_CHILDREN:
        default = fields[f"literal_{child}"]["default_value"]
        assert default["kind"] == "project"
        assert default["value"] == {"kind": "restored-property", "name": child}
        [equal] = default["of"]["where"]
        assert equal["left"]["term"] == {"kind": "prop", "caseType": "member", "property": "case_id"}
        assert equal["right"]["term"] == {"kind": "form-case", "caseType": "member", "property": "case_id"}
    for field, prop in (
        ("calculated", key), ("unchanged", ORIGINAL), ("alternative", OTHER), ("missing", MISSING),
        ("greek", "Ωprobe"), ("underscore", "_probe"), ("dotted", "first.name"),
        ("exact", "__proto__"), ("mixed", "__Proto__"), ("own_value", "constructor"),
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


def _check_platform_claims(read, key, web_only):
    # These restrictions have no schema key to join. Judge the two sets of
    # steps separately, including when every step works on both platforms.
    loads = {key, MISSING}
    expressions = {key, ORIGINAL, OTHER, MISSING, "Ωprobe", "_probe", "first.name"}
    expressions.update(("__proto__", "__Proto__", "constructor"))
    expressions.add("travel_zone")
    if web_only:
        loads.add(GEORGIAN)
        expressions.add(GEORGIAN)
    claims = set(retain.claimed(read))
    for entry, names in (
        ("forms-and-case-writes/web-apps-case-preload", loads),
        ("expressions-and-data/web-apps-case-property-read", expressions),
    ):
        web, android = zip(*(_worker_name_acceptance(name) for name in names), strict=True)
        assert all(web) and (not all(android)) == web_only, names
        assert (entry in claims) == web_only, (entry, names)


def _check_web_review(review, both):
    # The same HQ answers must offer only Web Apps.
    assert both["kind"] == "declaration-not-offered" and both["offered"] == [review["declaration"]], both
    write_evidence("case-reads-webapps-review", {"offered": both["offered"], "firstPublish": review["firstPublish"]})


def _journey(author, worker, observe, *, base=BASE):
    from corehq import privileges

    web_only = base.declaration == WEB.declaration
    app_id = _author(author, web_only=web_only)
    state = author.state
    module = operations.held_app(state, app_id).get_module(0)
    form = module.get_form(0)

    target = {"appId": app_id, "domain": state.domain, "keepDocument": True}
    with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        with author.step("case-property-reader"):
            credential = operations.seed_api_user(state, READER, edit_locations=True)

    def read(phase, key, document=None, *, edit=False):
        name = f"case-reads-{worker}-{phase}"
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, project, media, base, claims="full")
        if document is not None:
            # An independent import must work, but its new IDs must never drive the original app's next edit.
            source["appId"] = name
        write_evidence(f"{name}-reader-source", source)
        requests = [{
            "id": name, "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }]
        if document is None:
            requests[0]["emitApplication"] = target
            if web_only:
                requests.append({
                    "id": f"{name}-both", "mode": "first-read",
                    "input": {**source, "declaration": Declaration(None).as_json()},
                })
        else:
            doc = document["doc"]
            requests.append({
                "id": f"{name}-matched", "mode": "read-back", "expected": doc, "canon": True,
                "input": {**source, "appId": doc["appId"], "identity": "match", "document": document},
            })
            if edit:
                requests[-1]["emitApplication"] = {**target, "mutations": _retarget(doc, base)}
        fresh, *others = retain.run_bundle(requests)
        assert fresh["kind"] == "read", fresh.get("findings")
        assert fresh["declaration"] == base.declaration.as_json()
        _check_platform_claims(fresh, key, web_only)
        imported = fresh["held"][0]["found"]
        assert imported["appId"] == source["appId"]
        _check_reads(imported, key, base)
        if document is None:
            if web_only:
                _check_web_review(fresh, *others)
            changes = fresh["firstPublish"]
            write_evidence(f"{name}-first-publish", fresh["firstPublishPlaces"])
            # HQ saves a null operator for unconditional actions. The app already enables Web Apps.
            assert {"forms-and-settings-rewritten", "case-settings-respelled"} <= set(changes)
            assert not {"web-apps-turned-on", "web-apps-turned-off", "owner-rule-given-to-worker"}.intersection(changes)
            assert fresh["document"]["doc"] == {k: v for k, v in imported.items() if k != "fieldParent"}
            return fresh
        assert imported["appId"] != doc["appId"] and imported["moduleOrder"] != doc["moduleOrder"]
        [matched] = others
        assert matched["kind"] == "read" and matched["differences"] == [], matched
        _check_platform_claims(matched, key, web_only)
        if edit:
            kept = matched["document"]
            assert kept["identity"] == document["identity"]
            assert kept["doc"]["appId"] == doc["appId"] and kept["doc"]["moduleOrder"] == doc["moduleOrder"]
            _check_reads(kept["doc"], OTHER, base)
        return matched

    def save_sections():
        for page, section_id in ((pages.CASE_MANAGEMENT, form.unique_id), (pages.CASE_LIST, module.unique_id)):
            saved = pages.fresh_section_save(author.driver, state, page, app_id, section_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.unsent, saved.alerts)
            assert not saved.run["pageErrors"], saved.run["pageErrors"]

    def check_worker(phase, key):
        name = f"case-reads-{worker}-{phase}"
        [menu] = operations.held_app(state, app_id).modules
        [held] = menu.forms
        condition = menu.case_details.short.filter
        # The tree comparator only tokenizes ASCII names. Check the exact key
        # before comparing the operators, literals and worker-visible spelling.
        assert condition.count("Ωprobe") == 1 and "greek_probe" not in condition, condition
        assert same(condition.replace("Ωprobe", "greek_probe"), MEMBER_FILTER.replace("Ωprobe", "greek_probe")), condition
        assert (menu.unique_id, held.unique_id, held.xmlns) == (module.unique_id, form.unique_id, form.xmlns)
        loads = {"/data/loaded": key, "/data/absent": MISSING}
        if phase == "hq":
            loads.update({f"/data/literal_{child}": child + "\n" for child in LITERAL_CHILDREN})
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
            "exact": "exact value", "mixed": "mixed value", "own_value": "own value",
            "literal_name": "", "literal_owner_id": "", "literal_status": "", "literal_userid": DATABASE.user_id,
            # The first member hidden by the filter and a case of another type
            # both appear in the restore, but the selected case is south.
            "count_north": "2", "count_west": "0",
            # Name, two dates, userid, index and attachment, plus the
            # outreach case's five stored properties. Attributes do not count.
            "loaded_children": "11", "enough_children": "1",
            # The first member has only the legacy spellings. The outreach
            # case has conflicting legacy values, and the selected case
            # supplies none of these attributes, even as empty strings.
            "matches_external_id": "1", "present_external_id": "1",
            "matches_state": "2", "present_state": "2",
            "matches_category": "2", "present_category": "2",
        }
        if web_only:
            expected.update(web_loaded=GEORGIAN_VALUE, web_calculated=GEORGIAN_VALUE)
        assert {field: data.findtext(f"{{*}}{field}") for field in expected} == expected, raw

    def publish(phase, key, application):
        with author.step(f"upload-{phase}"):
            sent = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"] and sent.response["app_id"] == app_id, sent
        check_worker(f"{phase}-uploaded", key)
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and saved.stored_source and not saved.page_errors, saved
        save_sections()
        check_worker(phase, key)

    save_sections()
    check_worker("hq", ORIGINAL)
    first = read("hq", ORIGINAL)
    publish("published", ORIGINAL, first["application"])
    edited = read("published", ORIGINAL, first["document"], edit=True)
    publish("retargeted", OTHER, edited["application"])
    read("retargeted", OTHER, edited["document"])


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
        excluded, near_match, selected, outreach = DATABASE.cases
        values = {**VALUES, GEORGIAN: GEORGIAN_VALUE, "aaprobe": "Latin a"}
        excluded = replace(excluded, properties=(*excluded.properties, (GEORGIAN, "wrong member")))
        database = replace(DATABASE, cases=(
            excluded, near_match, replace(selected, properties=tuple(values.items())), outreach,
        ))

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
