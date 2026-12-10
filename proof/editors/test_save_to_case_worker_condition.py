"""A root user case update is saved by Vellum and submitted only on its condition."""

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare, vellum
from proof.editors.conftest import TWO_LANGUAGE_APP, corpus_document, publish_hq_app, write_evidence
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.test_case_processing import _case, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_case_management import BASE as CASE_MANAGEMENT
from proof.matrix.bases.hq_questions import ROUNDS_QUERY
from proof.observe.build import arrange
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

CASE = "http://commcarehq.org/case/transaction/v2"
WORKER = "test_uuid"
WORKER_CASE = "worker-actual-case-id"
WRAPPER = "/data/nova_operations/nova_condition_worker"
PATH = f"{WRAPPER}/worker/case"
CONDITION = "/data/decision = 'save'"
TARGET = ("instance('casedb')/casedb/case[@case_type = 'commcare-user']"
          "[hq_user_id = instance('commcaresession')/session/context/userid]/@case_id")


def _form_source(xmlns):
    return f'''<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="http://commcarehq.org/xforms/vellum"
      xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Visit</h:title><model>
        <instance><data xmlns="{xmlns}" name="Visit" version="1" uiVersion="1">
          <decision/><nova_operations><nova_condition_worker><worker vellum:role="SaveToCase" vellum:case_type="commcare-user">
            <case xmlns="{CASE}" case_id="" date_modified="" user_id=""><update><visits/></update></case>
          </worker></nova_condition_worker></nova_operations>
        </data></instance>
        <instance src="jr://instance/casedb" id="casedb"/>
        <instance src="jr://instance/session" id="commcaresession"/>
        <bind nodeset="/data/decision" type="xsd:string"/>
        <bind nodeset="{WRAPPER}" relevant="{CONDITION}"/>
        <bind nodeset="{PATH}/@date_modified" type="xsd:dateTime" calculate="/data/meta/timeEnd"/>
        <bind nodeset="{PATH}/@user_id" calculate="/data/meta/userID"/>
        <bind nodeset="{PATH}/@case_id" calculate="{TARGET}"/>
        <bind nodeset="{PATH}/update/visits" calculate="'updated'"/>
        <itext><translation lang="en" default=""><text id="decision-label"><value>Decision</value></text></translation></itext>
      </model></h:head>
      <h:body><input ref="/data/decision"><label ref="jr:itext('decision-label')"/></input>
        <group ref="/data/nova_operations"><group ref="{WRAPPER}"/></group></h:body>
    </h:html>'''


def _initial():
    return _case(WORKER_CASE, f'''<create><case_type>commcare-user</case_type>
        <case_name>Worker</case_name><owner_id>{WORKER}</owner_id></create>
        <update><hq_user_id>{WORKER}</hq_user_id><visits>before</visits></update>''').replace('user_id="u-1"', f'user_id="{WORKER}"')


def _observe(state, core_runner, app, form, decision, worker_present, *, saved_metadata=False):
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    initial = None
    if worker_present:
        restore.append(etree.fromstring(_initial().encode()))
        known = operations.process_case_blocks(state, _submission(_initial()))
        assert known.refusal is None
        initial = known.touched[WORKER_CASE].case
    table = load_answer_table()
    table["novaKinds"]["worker-decision"] = [decision]
    trace = core_runner.session(app, restore=etree.tostring(restore), answer_table=table,
                                question_kinds={"/data/decision": "worker-decision"})
    run, = (run for run in trace["runs"]
            if (step := form_step(run)) and step.get("xmlns") == form.xmlns and run["end"] == "submitted")
    step = form_step(run)
    submitted = list(etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case"))
    device = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{WORKER_CASE}']")
    submission, _ = unmarked_submission(run)
    applied = operations.process_case_blocks(state, submission, cases=[] if initial is None else [initial])
    assert applied.refusal is None
    if decision == "save":
        case, = submitted
        assert case.get("case_id") == WORKER_CASE
        assert case.findtext(f"{{{CASE}}}update/{{{CASE}}}visits") == "updated"
        assert len(device) == 1 and device[0].findtext("visits") == "updated"
        assert applied.touched[WORKER_CASE].case.case_json["visits"] == "updated"
        if saved_metadata:
            worker = applied.touched[WORKER_CASE].case
            assert worker.case_json["status"] == device[0].findtext("status") == "verified"
            assert worker.case_json["last_modified"] == "worker-custom-date"
            assert device[0].findtext("last_modified") != "worker-custom-date"
            assert device[0].get("status") == "open" and not worker.closed

    else:
        assert not submitted
        assert not applied.touched
        if worker_present:
            assert len(device) == 1 and device[0].findtext("visits") == "before"
        else:
            assert not device


def test_native_receipt_keeps_nonfinite_calculations(hq, core_runner, editor_driver, tmp_path):
    """The numeric calculation is evaluated before the case block crosses the wire as text."""
    expressions = {
        "visits": ("'kept'", "kept"),
        "divide_positive": ("7.5 div 0", "Infinity"),
        "divide_negative": ("-7.5 div 0", "-Infinity"),
        "divide_zero": ("0 div 0", ""),
        "finite": ("7.5 div 2", "3.75"),
    }
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = etree.fromstring(_form_source(form.xmlns).encode())
        [update] = source.xpath(f"//*[local-name()='update' and namespace-uri()='{CASE}']")
        [visits] = source.xpath(f"//*[local-name()='bind' and @nodeset='{PATH}/update/visits']")
        visits.set("calculate", expressions["visits"][0])
        for key, (formula, _) in expressions.items():
            if key == "visits":
                continue
            etree.SubElement(update, f"{{{CASE}}}{key}")
            visits.addnext(etree.Element(f"{{{XFORMS}}}bind", nodeset=f"{PATH}/update/{key}", calculate=formula))
        _patched(state, app_id, form.unique_id, etree.tostring(source, encoding="unicode"), "Evaluate numeric answers")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved

        from proof.editors.test_remaining_save_to_case import _survey_run

        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        held = operations.held_app(state, app_id).get_form(form.unique_id)
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(_initial().encode()))
        with admitted(core_runner, arrange(built.files, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            run = _survey_run(core_runner, admission["app"], held, {"/data/decision": "save"},
                              restore=etree.tostring(restore))
        write_evidence("numeric-calculation-core", run)
        assert run["end"] == "submitted", run
        submission, _ = unmarked_submission(run)
        sent = etree.fromstring(submission)
        known = operations.process_case_blocks(state, _submission(_initial()))
        assert known.refusal is None
        applied = operations.process_case_blocks(state, submission, cases=[known.touched[WORKER_CASE].case])
        assert applied.refusal is None
        case = applied.touched[WORKER_CASE].case
        write_evidence("numeric-calculation-hq-record", case.case_json)
        for key, (_, expected) in expressions.items():
            assert sent.findtext(f".//{{{CASE}}}update/{{{CASE}}}{key}") == expected
            assert case.case_json[key] == expected


def test_vellum_and_native_workers_keep_one_conditional_worker_record_update(hq, core_runner, editor_driver, tmp_path):
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, _form_source(form.xmlns), "conditional worker save")
        run = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert run.loaded and run.saved, (run.load_error, run.save_refusal, run.form_errors)
        saved = etree.fromstring(run.stored_source.encode())
        binds = {bind.get("nodeset"): bind for bind in saved.iter(f"{{{XFORMS}}}bind")}
        assert binds[WRAPPER].get("relevant") == CONDITION
        assert binds[f"{PATH}/@case_id"].get("calculate") == TARGET
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            for decision, worker_present in (("keep", False), ("keep", True), ("save", True)):
                _observe(state, core_runner, admission["app"], form, decision, worker_present)


def test_worker_case_properties_keep_native_metadata_and_profile_identity(
    hq, core_runner, editor_driver, tmp_path,
):
    from dataclasses import replace

    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    with hq_check(config) as (state, record):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        source = _form_source(form.xmlns).replace(
            "<update><visits/></update>", "<update><visits/><status/><last_modified/></update>", 1,
        ).replace(
            "</model>",
            (f'<bind nodeset="{PATH}/update/status" calculate="&apos;verified&apos;"/>'
             f'<bind nodeset="{PATH}/update/last_modified" calculate="&apos;worker-custom-date&apos;"/></model>'),
            1,
        )
        _patched(state, app_id, form.unique_id, source, "save ordinary properties alongside worker record metadata")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal)

        def check(stage):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for decision in ("keep", "save"):
                    _observe(state, core_runner, admission["app"], form, decision, True, saved_metadata=True)

        check("source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/decision", "worker-case-saved-metadata",
        )
        check("reopened")
        later_review()


@pytest.mark.parametrize("facet", ["owner_id", "case_name"])
def test_worker_record_facet_guard_runs_beside_an_unconditional_case_write(
    hq, core_runner, editor_driver, tmp_path, facet,
):
    """Isolate the native facet guard from the separate write to the same worker."""
    from dataclasses import replace

    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    owner_facet = facet == "owner_id"
    before_value, next_value = (WORKER, "next-worker") if owner_facet else ("Worker", "Reviewed worker")
    journey = "worker-record-owner" if owner_facet else "worker-record-name"
    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    with hq_check(config) as (state, record):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        source = _form_source(form.xmlns).replace(
            f'<bind nodeset="{WRAPPER}" relevant="{CONDITION}"/>', "",
        ).replace(
            "<update><visits/></update>", f"<update><visits/><{facet}/></update>",
        ).replace(
            f'<bind nodeset="{PATH}/update/visits" calculate="\'updated\'"/>',
            f'<bind nodeset="{PATH}/update/visits" calculate="\'updated\'"/>'
            f'<bind nodeset="{PATH}/update/{facet}" calculate="\'{next_value}\'" relevant="{CONDITION}"/>',
        )
        source = (source.replace('<nova_operations><nova_condition_worker>', '')
                  .replace('</nova_condition_worker></nova_operations>', '')
                  .replace(f'<group ref="/data/nova_operations"><group ref="{WRAPPER}"/></group>', '')
                  .replace(PATH, "/data/worker/case"))
        _patched(state, app_id, form.unique_id, source, f"guard the {facet} of the worker record")

        def observe(stage):
            saved = ops.builder_save(author, app_id, 0, 0)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            tree = etree.fromstring(saved.stored_source.encode())
            [facet_bind] = tree.xpath(
                "//*[local-name()='bind'][@nodeset=$path]", path=f"/data/worker/case/update/{facet}",
            )
            assert facet_bind.get("relevant") == CONDITION
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                return run_both_answers(admission)

        def run_both_answers(admission):
            assert admission["admitted"], admission["problems"]
            results = {}
            for decision, expected in (("keep", before_value), ("save", next_value)):
                restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                restore.append(etree.fromstring(_initial().encode()))
                seed = operations.process_case_blocks(state, _submission(_initial()))
                assert seed.refusal is None
                table = load_answer_table()
                table["novaKinds"]["worker-decision"] = [decision]
                trace = core_runner.session(admission["app"], restore=etree.tostring(restore), answer_table=table,
                                            question_kinds={"/data/decision": "worker-decision"})
                run, = (run for run in trace["runs"]
                        if (step := form_step(run)) and step.get("xmlns") == form.xmlns and run["end"] == "submitted")
                step = form_step(run)
                instance = etree.fromstring(step["submission"].encode())
                [transaction] = instance.iter(f"{{{CASE}}}case")
                assert transaction.get("case_id") == WORKER_CASE
                assert transaction.findtext(f"{{{CASE}}}update/{{{CASE}}}{facet}") == (
                    expected if decision == "save" else None
                )
                [device] = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{WORKER_CASE}']")
                submission, _ = unmarked_submission(run)
                applied = operations.process_case_blocks(
                    state, submission, cases=[seed.touched[WORKER_CASE].case],
                )
                assert applied.refusal is None
                worker = applied.touched[WORKER_CASE].case
                assert worker.case_json["visits"] == device.findtext("visits") == "updated"
                assert worker.case_json["hq_user_id"] == device.findtext("hq_user_id") == WORKER
                server_value = worker.owner_id if owner_facet else worker.name
                device_value = device.get("owner_id") if owner_facet else device.findtext("case_name")
                assert server_value == device_value == expected
                results[decision] = {
                    "submission": step["submission"], "deviceValue": device_value, "serverValue": server_value,
                }
            return results

        before = observe("source")
        write_evidence(f"{journey}-native-source-effect", before)
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/decision", journey,
            capture_source=lambda source: write_evidence(f"{journey}-reader-source", source),
        )
        after = observe("published-and-reopened")
        write_evidence(f"{journey}-effect", {"source": before, "published": after})
        later_review()


def _new_worker_survey(state, driver, base):
    from proof.matrix.bases import _pages

    author = Authoring(state, {}, base.id, driver, state.operation)
    app_id = _pages.new_app(author)
    _pages.new_survey_module(author, app_id, name="Worker visits")
    return author, app_id


@pytest.mark.parametrize("guarded", [False, True], ids=["at-form-root", "inside-visible-group"])
def test_positioned_worker_record_round_trips(hq, core_runner, editor_driver, tmp_path, guarded):
    from dataclasses import replace

    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    journey = f"positioned-worker-{guarded}"
    with hq_check(config) as (state, record):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _form_source(form.xmlns)
        if guarded:
            source = source.replace('<nova_operations><nova_condition_worker>', '<review>')
            source = source.replace('</nova_condition_worker></nova_operations>', '</review>')
            source = source.replace(WRAPPER, "/data/review")
            source = source.replace(
                '<group ref="/data/nova_operations"><group ref="/data/review"/></group>',
                '<group ref="/data/review"><label>Visit review</label></group>',
            )
        else:
            source = source.replace('<nova_operations><nova_condition_worker>', '')
            source = source.replace('</nova_condition_worker></nova_operations>', '')
            source = source.replace(f'<bind nodeset="{WRAPPER}" relevant="{CONDITION}"/>', '')
            source = source.replace(PATH, "/data/worker/case")
            source = source.replace(f'<group ref="/data/nova_operations"><group ref="{WRAPPER}"/></group>', '')
        _patched(state, app_id, form.unique_id, source, "position a worker record update")

        def observe(stage):
            saved = ops.builder_save(author, app_id, 0, 0)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            tree = etree.fromstring(saved.stored_source.encode())
            [bound] = tree.xpath("//*[local-name()='bind'][@calculate=$target]", target=TARGET)
            location = "/data/review/worker/case" if guarded else "/data/worker/case"
            assert bound.get("nodeset") == f"{location}/@case_id", saved.stored_source
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                _observe(state, core_runner, admission["app"], form, "save", True)
                if guarded:
                    _observe(state, core_runner, admission["app"], form, "keep", True)
                    _observe(state, core_runner, admission["app"], form, "keep", False)

        observe("source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/decision", journey,
            capture_source=lambda source: write_evidence(f"{journey}-reader-source", source),
        )
        observe("published-and-reopened")
        later_review()


REPEATED_WORKER_PATH = "/data/members/nova_operations/worker/case"
MEMBER_NAME = "current()/../../../../../member_name"


def _repeated_worker_form_source(xmlns, counted, last_answer, guarded):
    wrapper = "/data/members/nova_operations/nova_condition_worker"
    worker = f"{wrapper}/worker/case" if guarded else REPEATED_WORKER_PATH
    member_name = "current()/../../../../../../member_name" if guarded else MEMBER_NAME
    start, end = ("<nova_condition_worker>", "</nova_condition_worker>") if guarded else ("", "")
    gate_node = "<gate/>" if guarded else ""
    gate_bind = ('<bind nodeset="/data/gate" type="xsd:int"/>'
                 f'<bind nodeset="{wrapper}" relevant="/data/gate &gt; 0"/>') if guarded else ""
    gate_input = """<input ref="/data/gate"><label ref="jr:itext('gate-label')"/></input>""" if guarded else ""
    group = f'<group ref="{wrapper}"/>' if guarded else ""
    count_node = "<count/>" if counted else ""
    count_bind = '<bind nodeset="/data/count" type="xsd:int"/>' if counted else ""
    count_input = '''<input ref="/data/count"><label ref="jr:itext('count-label')"/></input>''' if counted else ""
    count_attributes = ' jr:count="/data/count" jr:noAddRemove="true()"' if counted else ""
    count_label = '<text id="count-label"><value>Number of members</value></text>' if counted else ""
    gate_label = '<text id="gate-label"><value>Save these answers</value></text>' if guarded else ""
    total_node = "<total/>" if last_answer == "created-total" else ""
    total_bind = '<bind nodeset="/data/total" calculate="count(/data/members)"/>' if total_node else ""
    member_calculate = (
        "/data/total" if total_node
        else "if(position(..) = 0, 'member-0', '')" if last_answer == "empty"
        else "concat('member-', position(..))"
    )
    member_relevance = ' relevant="position(..) = 0"' if last_answer == "irrelevant" else ""
    return f'''<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="http://commcarehq.org/xforms/vellum"
      xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Members</h:title><model>
        <instance><data xmlns="{xmlns}" name="Members" version="1" uiVersion="1">
          {gate_node}{count_node}{total_node}<members jr:template=""><note/><member_name/>
            <nova_operations>{start}<worker vellum:role="SaveToCase" vellum:case_type="commcare-user">
              <case xmlns="{CASE}" case_id="" date_modified="" user_id=""><update><visits/></update></case>
            </worker>{end}</nova_operations>
          </members>
        </data></instance>
        <instance src="jr://instance/casedb" id="casedb"/>
        <instance src="jr://instance/session" id="commcaresession"/>
        {gate_bind}{count_bind}{total_bind}<bind nodeset="/data/members/note" type="xsd:string"/>
        <bind nodeset="/data/members/member_name" calculate="{member_calculate}"{member_relevance}/>
        <bind nodeset="{worker}/@date_modified" type="xsd:dateTime" calculate="/data/meta/timeEnd"/>
        <bind nodeset="{worker}/@user_id" calculate="/data/meta/userID"/>
        <bind nodeset="{worker}/@case_id" calculate="{TARGET}"/>
        <bind nodeset="{worker}/update/visits" calculate="{member_name}" relevant="count({member_name}) &gt; 0"/>
        <itext><translation lang="en" default="">
          {gate_label}{count_label}
          <text id="members-label"><value>Members</value></text>
          <text id="note-label"><value>Note</value></text>
        </translation></itext>
      </model></h:head>
      <h:body>{gate_input}{count_input}<group ref="/data/members"><label ref="jr:itext('members-label')"/>
        <repeat nodeset="/data/members"{count_attributes}>
          <input ref="/data/members/note"><label ref="jr:itext('note-label')"/></input>
          <group ref="/data/members/nova_operations">{group}</group>
        </repeat></group></h:body>
    </h:html>'''


@pytest.mark.parametrize(
    "counted,last_answer,guarded",
    [
        pytest.param(False, "present", False, id="user-controlled"),
        pytest.param(True, "present", False, id="count-bound"),
        pytest.param(False, "irrelevant", False, id="irrelevant-tail"),
        pytest.param(False, "empty", False, id="present-empty-tail"),
        pytest.param(False, "present", True, id="guarded"),
    ],
)
def test_vellum_and_native_workers_apply_one_worker_update_per_repeat_row(
    hq, core_runner, editor_driver, tmp_path, counted, last_answer, guarded
):
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _repeated_worker_form_source(form.xmlns, counted, last_answer, guarded)
        _patched(state, app_id, form.unique_id, source, "repeated worker save")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal, saved.form_errors)
        root = etree.fromstring(saved.stored_source.encode())
        binds = {bind.get("nodeset"): bind for bind in root.iter(f"{{{XFORMS}}}bind")}
        worker = "/data/members/nova_operations/nova_condition_worker/worker/case" if guarded else REPEATED_WORKER_PATH
        member_name = "current()/../../../../../../member_name" if guarded else MEMBER_NAME
        assert binds[f"{worker}/@case_id"].get("calculate") == TARGET
        row = binds[f"{worker}/update/visits"]
        assert row.get("calculate") == member_name
        assert row.get("relevant") == f"count({member_name}) > 0"
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            controls = ((0, False), (0, True), (2, True)) if last_answer == "present" else ((2, True),)
            gates = ((0, False), (0, True), (1, True)) if guarded else ((1, True),)
            for number, worker_present, gate in (
                (2, worker_present, gate) for gate, worker_present in gates
            ) if guarded else ((number, present, 1) for number, present in controls):
                restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                known = []
                if worker_present:
                    restore.append(etree.fromstring(_initial().encode()))
                    initial = operations.process_case_blocks(state, _submission(_initial()))
                    assert initial.refusal is None
                    known = [initial.touched[WORKER_CASE].case]
                table = load_answer_table()
                table["repeats"]["add"] = 0 if counted else number
                kinds = None
                if guarded:
                    table["novaKinds"]["worker-repeat-gate"] = [str(gate)]
                    kinds = {"/data/gate": "worker-repeat-gate"}
                if counted:
                    table["novaKinds"]["worker-repeat-count"] = [str(number)]
                    kinds = {"/data/count": "worker-repeat-count"}
                trace = core_runner.session(
                    admission["app"],
                    restore=etree.tostring(restore),
                    answer_table=table,
                    question_kinds=kinds,
                )
                run, = (run for run in trace["runs"]
                        if (step := form_step(run)) and step.get("xmlns") == form.xmlns and run["end"] == "submitted")
                step = form_step(run)
                form_data = etree.fromstring(step["submission"].encode())
                submitted = list(form_data.iter(f"{{{CASE}}}case"))
                # Core position(node) returns the selected reference’s zero-based multiplicity.
                effects = number if gate else 0
                expected = [f"member-{index}" for index in range(effects)]
                final = expected[-1:] or (["before"] if worker_present else [])
                if last_answer != "present":
                    members = form_data.findall(f"{{{form.xmlns}}}members")
                    assert len(members) == 2
                    assert members[1].findtext(f"{{{form.xmlns}}}member_name") == (
                        None if last_answer == "irrelevant" else ""
                    )
                    expected[1] = None if last_answer == "irrelevant" else ""
                    final = ["member-0"] if last_answer == "irrelevant" else [""]
                assert [case.get("case_id") for case in submitted] == [WORKER_CASE] * effects
                assert [case.findtext(f"{{{CASE}}}update/{{{CASE}}}visits") for case in submitted] == expected
                device = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{WORKER_CASE}']")
                assert [case.findtext("visits") for case in device] == final
                submission, _ = unmarked_submission(run)
                applied = operations.process_case_blocks(state, submission, cases=known)
                assert applied.refusal is None
                if effects:
                    assert list(applied.touched) == [WORKER_CASE]
                    assert applied.touched[WORKER_CASE].case.case_json["visits"] == final[0]
                else:
                    assert not applied.touched



@pytest.mark.reader("android")
@pytest.mark.parametrize("counted", [False, True], ids=["user-controlled", "count-bound"])
def test_android_sends_the_total_each_repeat_row_saw_when_created(hq, editor_driver, monkeypatch, counted):
    from corehq.form_processor.models import CommCareCase

    from proof.android import observe
    from proof.android.hq import DevicePeer
    from proof.formplayer import hq as formplayer
    from proof.observe.record import Blobs

    document = corpus_document("hq-questions")
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})) as (state, _):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        with state.committing():
            app = operations.held_app(state, app_id)
            app.build_spec.version = "2.57.0"
            # The legacy HQ fixture references an image in another app's form.
            # This synthetic release exercises only the authored repeat form.
            app.get_module(0).forms = app.get_module(0).forms[:1]
            app.multimedia_map = {}
            app.save()
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _repeated_worker_form_source(form.xmlns, counted, "created-total", False)
        _patched(state, app_id, form.unique_id, source, "repeat values retained when added")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal, saved.form_errors)
        with formplayer.serve(state, document, app_id, platforms={"android"}) as served:
            case_id = served.usercase_id
            read_receipts = DevicePeer._stored

            def capture_worker_case(peer, submissions):
                receipts = read_receipts(peer, submissions)
                for receipt in receipts:
                    receipt["workerProperties"] = dict(CommCareCase.objects.get_case(case_id, state.domain).case_json)
                return receipts

            monkeypatch.setattr(DevicePeer, "_stored", capture_worker_case)
            blobs, sent, stored = Blobs(), [], []
            answer = observe.app(
                served, blobs, label="repeat-retained-totals",
                archive=observe.release_archive(served), delivered=True,
                commands=["m0-f0"], installation_languages=("en",),
                questions={"/data/count": ["3"]} if counted else {},
                repeat_additions=0 if counted else 3, sent=sent, stored=stored, controls=True,
            )
            proof_name = f"android-repeat-retained-totals-{'count' if counted else 'manual'}"
            evidence = {"counted": counted, "caseId": served.usercase_id, "walk": blobs.get_json(answer["answer"]),
                        "requests": blobs.get_json(answer["hq"]), "sent": len(sent), "stored": len(stored)}
            write_evidence(proof_name, evidence)
            assert len(sent) == len(stored) == 1, evidence
            (xml,), (kept,) = sent, stored
            instance = etree.fromstring(xml)
            values = instance.xpath("./*[local-name()='members']/*[local-name()='member_name']/text()")
            writes = [
                (block.get("case_id"), block.findtext(f"{{{CASE}}}update/{{{CASE}}}visits"))
                for block in instance.iter(f"{{{CASE}}}case")
            ]
            final = kept["workerProperties"]
            evidence.update(values=values, writes=writes, caseAfter=final, normal=kept["form"]["normal"])
            write_evidence(proof_name, evidence)
            assert case_id and kept["form"]["normal"], evidence
            assert values == ["1", "2", "3"], evidence
            assert writes == [(case_id, value) for value in values], evidence
            assert final["visits"] == "3", evidence


@pytest.mark.parametrize(("expose_id", "facet"), [
    (False, "@case_id"),
    (True, "@case_id"),
    (False, "create/case_name"),
    (False, "update/visit_reason"),
    (False, "create/owner_id"),
    (False, "create/case_type"),
    (False, "count-blank-property"),
    (False, "index/worker"),
    (False, "worker-index-attributes"),
    (False, "@user_id"),
    (False, "@date_modified"),
], ids=["internal", "hidden-value", "copy-created-name", "copy-case-property",
        "copy-created-owner", "copy-created-type", "count-blank-property", "copy-index-id",
        "copy-index-attributes", "copy-case-modifier", "copy-case-modified-time"])
def test_repeated_worker_update_keeps_the_case_id_of_a_conditional_create(
    hq, core_runner, editor_driver, tmp_path, expose_id, facet,
):
    from dataclasses import replace

    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.editors.test_remaining_save_to_case import _survey_run

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    journey = "worker-write-from-conditional-repeat-create" + ("-visible-in-data" if expose_id else "")
    if facet != "@case_id":
        journey += "-" + facet.rsplit("/", 1)[-1]
    property_node = "<update><visit_reason/></update>" if facet in ("update/visit_reason", "count-blank-property") else ""
    property_binding = ""
    if property_node:
        formula = "&apos;&apos;" if facet == "count-blank-property" else "concat(&apos;Initial: &apos;, /data/members/member_name)"
        property_binding = (
            '<bind nodeset="/data/members/nova_operations/visit/case/update/visit_reason" '
            f'calculate="{formula}" relevant="string-length(/data/members/member_name) &gt; 0"/>'
        )
    link_node = ""
    link_binding = ""
    if facet in ("index/worker", "worker-index-attributes"):
        link_node = '<index><worker case_type="commcare-user" relationship="child"/></index>'
        link_binding = (
            '<bind nodeset="/data/members/nova_operations/visit/case/index/worker" '
            f'calculate="{TARGET}"/>'
        )
    visit_value = f"current()/../../../../../visit/case/{facet}"
    if facet == "count-blank-property":
        path = "current()/../../../../../visit/case/update/visit_reason"
        visit_value = f"concat(count({path}), ':', string({path}))"
    if facet == "worker-index-attributes":
        path = "current()/../../../../../visit/case/index/worker"
        visit_value = f"concat({path}/@case_type, ':', {path}/@relationship)"
    if facet in ("@user_id", "@date_modified"):
        visit_value = f"string({visit_value})"
    with hq_check(config) as (state, record):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _repeated_worker_form_source(form.xmlns, counted=True, last_answer="present", guarded=False)
        create = "/data/members/nova_operations/visit/case"
        worker_group = "/data/members/nova_operations/nova_condition_worker"
        worker = f"{worker_group}/worker/case"
        source = source.replace(REPEATED_WORKER_PATH, worker)
        source = source.replace(
            '<nova_operations><worker',
            f"""<nova_operations><visit vellum:role="SaveToCase" vellum:case_type="visit">
              <case xmlns="{CASE}" case_id="" date_modified="" user_id="">
                <create><case_type/><case_name/><owner_id/></create>{property_node}{link_node}
              </case>
            </visit><nova_condition_worker><worker""",
        ).replace("</worker></nova_operations>", "</worker></nova_condition_worker></nova_operations>")
        source = source.replace(
            '<group ref="/data/members/nova_operations"></group>',
            f'<group ref="/data/members/nova_operations"><group ref="{worker_group}"/></group>',
        )
        visit_guard = "current()/../../../member_name = 'member-0'"
        worker_guard = "current()/../../member_name = 'member-0'"
        source = source.replace(
            f'<bind nodeset="{worker}/update/visits" calculate="{MEMBER_NAME}" relevant="count({MEMBER_NAME}) &gt; 0"/>',
            f"""<bind nodeset="{create}" relevant="{visit_guard}"/>
            <bind nodeset="{create}/@case_id" calculate="uuid()"/>
            <bind nodeset="{create}/@date_modified" type="xsd:dateTime" calculate="/data/meta/timeEnd"/>
            <bind nodeset="{create}/@user_id" calculate="/data/meta/userID"/>
            <bind nodeset="{create}/create/case_type" calculate="'visit'"/>
            <bind nodeset="{create}/create/case_name" calculate="{MEMBER_NAME}"/>
            <bind nodeset="{create}/create/owner_id" calculate="/data/meta/userID"/>
            {property_binding}
            {link_binding}
            <bind nodeset="{worker_group}" relevant="{worker_guard}"/>
            <bind nodeset="{worker}/update/visits" calculate="{visit_value}"/>""",
        )
        if expose_id:
            source = source.replace("<note/><member_name/>", "<note/><member_name/><observed_case_id/>")
            source = source.replace(
                '<bind nodeset="/data/members/note"',
                '<bind nodeset="/data/members/observed_case_id" '
                'calculate="string(../nova_operations/visit/case/@case_id)"/>'
                '<bind nodeset="/data/members/note"',
            )
        _patched(state, app_id, form.unique_id, source, "save a visit ID to the worker after the visit is created")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved

        def observe(stage):
            held = operations.held_app(state, app_id).get_form(form.unique_id)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            initial = _initial()
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            restore.append(etree.fromstring(initial.encode()))
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for rows in (0, 2):
                    run = _survey_run(core_runner, admission["app"], held, {
                        "/data/count": str(rows),
                    }, restore=etree.tostring(restore))
                    assert run["end"] == "submitted", run
                    submission, generated = unmarked_submission(run)
                    blocks = list(etree.fromstring(submission).iter(f"{{{CASE}}}case"))
                    write_evidence(f"{journey}-{stage}-{rows}", run)
                    if rows:
                        created, updated = blocks
                        case_id = created.get("case_id")
                        assert case_id and case_id != WORKER_CASE
                        assert created.findtext(f"{{{CASE}}}create/{{{CASE}}}case_name") == "member-0"
                        assert updated.get("case_id") == WORKER_CASE
                        expected = {
                            "@case_id": case_id,
                            "create/case_name": "member-0",
                            "update/visit_reason": "Initial: member-0",
                            "create/owner_id": created.findtext(f"{{{CASE}}}create/{{{CASE}}}owner_id"),
                            "create/case_type": "visit",
                            "count-blank-property": "1:",
                            "index/worker": WORKER_CASE,
                            "worker-index-attributes": "commcare-user:child",
                            "@user_id": created.get("user_id"),
                            "@date_modified": created.get("date_modified").split("T", 1)[0],
                        }[facet]
                        assert updated.findtext(f"{{{CASE}}}update/{{{CASE}}}visits") == expected
                        if expose_id:
                            actual = [value.text or "" for value in etree.fromstring(submission).xpath(
                                "/*/*[local-name()='members']/*[local-name()='observed_case_id']"
                            )]
                            assert actual == [case_id, ""], actual
                    else:
                        assert not blocks
                        expected = "before"
                    device = etree.fromstring(form_step(run)["caseDb"].encode())
                    visits = device.findtext(f"case[@case_id='{WORKER_CASE}']/visits")
                    assert generated.get(visits, visits) == expected
                    known = operations.process_case_blocks(state, _submission(initial))
                    assert known.refusal is None
                    applied = operations.process_case_blocks(
                        state, submission, cases=[entry.case for entry in known.touched.values()],
                    )
                    assert applied.refusal is None
                    if rows:
                        assert set(applied.touched) == {WORKER_CASE, case_id}
                        assert applied.touched[WORKER_CASE].case.case_json["visits"] == expected
                        assert applied.touched[case_id].case.type == "visit"
                        if link_node:
                            [index] = applied.touched[case_id].case.indices
                            assert (index.identifier, index.referenced_id, index.referenced_type) == (
                                "worker", WORKER_CASE, "commcare-user",
                            )
                    else:
                        assert not applied.touched

        observe("hq-authored")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/count", journey,
            capture_source=lambda source: write_evidence(f"{journey}-reader-source", source),
        )
        observe("nova-published")
        later_review()


@pytest.mark.parametrize("path,first,second", [
    pytest.param("/data/members[2]/nova_operations/visit/case/create/case_name", "0:", "1:member-1", id="second-row"),
    pytest.param("/data/members[last()]/nova_operations/visit/case/create/case_name", None, None, id="last-row"),
    pytest.param("/data/members/nova_operations/visit/case/create/case_name[1]", "0:", "1:member-1", id="first-leaf-in-each-case"),
    pytest.param("/data/members[2.9]/nova_operations/visit/case/create/case_name", "0:", "1:member-1", id="fractional-position"),
    pytest.param("/data/members[member_name != 'member-0'][position() = 1]/nova_operations/visit/case/create/case_name",
                 "0:", "1:member-1", id="filter-then-rank"),
    pytest.param("/data/members[2][2]/nova_operations/visit/case/create/case_name", "0:", "0:", id="rerank-single-row"),
    pytest.param("/data/members[/data/members/member_name != 'member-0'][1]/nova_operations/visit/case/create/case_name",
                 "0:", "1:member-1", id="absolute-candidate-answer"),
    pytest.param("/data/members[member_name != 'member-0' and current()/../../../../../count = 2][1]/nova_operations/visit/case/create/case_name",
                 "0:", "1:member-1", id="candidate-and-original-answer"),
    pytest.param("/data/members/nova_operations/visit/case/create/case_name[. = 'member-1']", "0:", "1:member-1", id="filter-leaf-value"),
    pytest.param("/data/households[1]/members[2]/nova_operations/visit/case/create/case_name",
                 "0:", "0:", id="first-parent-with-no-children"),
    pytest.param("/data/households[position() = 2]/members[2]/nova_operations/visit/case/create/case_name",
                 "0:", "1:member-1", id="second-parent-after-empty-first"),
])
def test_a_root_case_change_reads_the_filtered_generated_case_in_a_repeat(
    hq, core_runner, editor_driver, tmp_path, request, path, first, second,
):
    from dataclasses import replace

    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.editors.test_remaining_save_to_case import _survey_run

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    example = request.node.callspec.id
    journey = {
        "second-row": "root-worker-reads-case_name-members-2",
        "first-leaf-in-each-case": "root-worker-reads-case_name-1-members",
    }.get(example, f"root-worker-reads-{example}")
    with hq_check(config) as (state, record):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _repeated_worker_form_source(
            form.xmlns, counted=True, last_answer="present", guarded=False,
        )
        nested = path.startswith("/data/households")
        members_path = "/data/households/members" if nested else "/data/members"
        if nested:
            source = source.replace("/data/members", members_path)
            source = source.replace("<count/>", "<count/><outer_count/>")
            source = source.replace(
                '<bind nodeset="/data/count"',
                '<bind nodeset="/data/outer_count" type="xsd:int" calculate="2"/>'
                '<bind nodeset="/data/households/member_count" type="xsd:int" '
                'calculate="if(position(..) = 1, /data/count, 0)"/><bind nodeset="/data/count"',
            )
            source = source.replace('<members jr:template="">',
                                    '<households jr:template=""><member_count/><members jr:template="">')
            source = source.replace("</members>", "</members></households>")
            source = source.replace(
                '<group ref="/data/households/members">',
                """<group ref="/data/households"><label ref="jr:itext('households-label')"/>"""
                '<repeat nodeset="/data/households" jr:count="/data/outer_count" jr:noAddRemove="true()">'
                '<group ref="/data/households/members">',
            )
            source = source.replace('jr:count="/data/count"', 'jr:count="/data/households/member_count"')
            source = source.replace("</repeat></group></h:body>", "</repeat></group></repeat></group></h:body>")
            source = source.replace('<text id="members-label">',
                                    '<text id="households-label"><value>Households</value></text><text id="members-label">')
        root = etree.fromstring(source.encode())
        [model] = root.xpath("//*[local-name()='model']")
        [data] = model.xpath("./*[local-name()='instance' and not(@id)]/*")
        [repeat_changes] = data.xpath(".//*[local-name()='members']/*[local-name()='nova_operations']")
        [worker] = list(repeat_changes)
        worker_changes = etree.SubElement(data, f"{{{form.xmlns}}}worker_changes")
        worker_changes.append(worker)
        visit = etree.SubElement(repeat_changes, f"{{{form.xmlns}}}visit")
        vellum_namespace = "http://commcarehq.org/xforms/vellum"
        visit.set(f"{{{vellum_namespace}}}role", "SaveToCase")
        visit.set(f"{{{vellum_namespace}}}case_type", "visit")
        case = etree.SubElement(visit, f"{{{CASE}}}case", nsmap={None: CASE}, case_id="", date_modified="", user_id="")
        creation = etree.SubElement(case, f"{{{CASE}}}create")
        for leaf in ("case_type", "case_name", "owner_id"):
            etree.SubElement(creation, f"{{{CASE}}}{leaf}")

        root_case = "/data/worker_changes/worker/case"
        old_worker = f"{members_path}/nova_operations/worker/case"
        for bind in model.xpath("./*[local-name()='bind' and starts-with(@nodeset, $old)]", old=old_worker):
            tail = bind.get("nodeset").removeprefix(old_worker)
            bind.set("nodeset", root_case + tail)
            if tail == "/update/visits":
                bind.set("calculate", f"concat(count({path}), ':', string({path}))")
                bind.attrib.pop("relevant", None)
        create_path = f"{members_path}/nova_operations/visit/case"
        [itext] = model.xpath("./*[local-name()='itext']")
        for suffix, attribute, value in (
            ("", "relevant", "current()/../../../member_name != 'member-0'"),
            ("/@case_id", "calculate", "uuid()"),
            ("/@date_modified", "calculate", "/data/meta/timeEnd"),
            ("/@user_id", "calculate", "/data/meta/userID"),
            ("/create/case_type", "calculate", "'visit'"),
            ("/create/case_name", "calculate", MEMBER_NAME),
            ("/create/owner_id", "calculate", "/data/meta/userID"),
        ):
            itext.addprevious(etree.Element(f"{{{XFORMS}}}bind", nodeset=create_path + suffix, **{attribute: value}))
        [body] = root.xpath("//*[local-name()='body']")
        etree.SubElement(body, f"{{{XFORMS}}}group", ref="/data/worker_changes")
        _patched(state, app_id, form.unique_id, etree.tostring(root, encoding="unicode"), "Read the chosen generated visit")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved

        def observe(stage):
            held = operations.held_app(state, app_id).get_form(form.unique_id)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            initial = _initial()
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            restore.append(etree.fromstring(initial.encode()))
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                examples = [(1, first), (2, second)]
                if example == "first-leaf-in-each-case":
                    examples.append((3, None))
                for rows, expected in examples:
                    run = _survey_run(core_runner, admission["app"], held, {"/data/count": str(rows)},
                                      restore=etree.tostring(restore))
                    write_evidence(f"{journey}-{stage}-{rows}", run)
                    if expected is None:
                        assert run["end"] == "form-error", run
                        error = run["trace"][-1]["error"]
                        if example == "first-leaf-in-each-case":
                            assert error["class"].endswith(".XPathTypeMismatchException"), error
                            assert "XPath nodeset has more than one node" in error["message"], error
                        else:
                            assert error["class"].endswith(".XPathUnhandledException"), error
                            assert "cannot handle function 'last'" in error["message"], error
                        continue
                    assert run["end"] == "submitted", run
                    submission, _ = unmarked_submission(run)
                    if nested:
                        received = etree.fromstring(submission)
                        households = received.findall("{*}households")
                        assert [len(parent.findall("{*}members")) for parent in households] == [0, rows]
                    known = operations.process_case_blocks(state, _submission(initial))
                    assert known.refusal is None
                    applied = operations.process_case_blocks(state, submission, cases=[known.touched[WORKER_CASE].case])
                    assert applied.refusal is None
                    assert applied.touched[WORKER_CASE].case.case_json["visits"] == expected
                    device = etree.fromstring(form_step(run)["caseDb"].encode())
                    assert device.findtext(f"case[@case_id='{WORKER_CASE}']/visits") == expected
                    assert len(applied.touched) == rows

        observe("hq-source")
        if first is None:
            return
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/count", journey,
            capture_source=lambda source: write_evidence(f"{journey}-reader-source", source),
        )
        observe("reopened")
        later_review()


# The outer repeat of ``nested_worker_survey``: two counted rows, rows the worker adds, or a model iteration over
# every case the worker's device holds (``ROUNDS_QUERY``, the lane's model-iteration query), whose rows the form
# builder counts itself.
NESTED_OUTER = ("counted", "added", "model")


def nested_worker_survey(state, driver, base, managed, outer="counted"):
    """A survey made in HQ's pages whose form, saved in HQ's form builder, updates the worker's record
    (``visits``, the outer and inner row positions) in each row of a counted repeat inside an outer repeat, the
    inner count asked as ``/data/count``; with ``managed``, a Basic ``usercase_update`` saving
    ``/data/final_note`` to ``visits`` after them. The outer repeat (``NESTED_OUTER``) is ``households`` of two
    counted rows, ``households`` of the rows the worker adds, or the model iteration ``households`` whose rows
    ``item`` are the cases the worker's device holds (``Vellum/src/modeliteration.js``, as
    ``proof/matrix/bases/hq_questions.py::_model_iteration`` writes one). The author, the app's id and the form."""
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, FormActionCondition, UpdateCaseAction

    from proof.editors import pages

    assert outer in NESTED_OUTER, outer
    author, app_id = _new_worker_survey(state, driver, base)
    form = operations.held_app(state, app_id).modules[0].forms[0]
    source = _repeated_worker_form_source(form.xmlns, counted=True, last_answer="present", guarded=False)
    if outer == "model":
        rows = "/data/households/item"
        source = source.replace("/data/members", f"{rows}/members")
        source = source.replace(
            '<members jr:template="">',
            '<households ids="" count="" current_index="" vellum:role="Repeat">'
            '<item id="" index="" jr:template=""><members jr:template="">',
        )
        source = source.replace("</members>\n", "</members></item></households>\n")
        source = source.replace('<bind nodeset="/data/count"', (
            '<bind nodeset="/data/households/@current_index" calculate="count(/data/households/item)"/>'
            f'<bind nodeset="{rows}"/>'
            '<setvalue event="xforms-ready" ref="/data/households/@ids"'
            f' value="join(\' \', {ROUNDS_QUERY})"/>'
            '<setvalue event="xforms-ready" ref="/data/households/@count"'
            ' value="count-selected(/data/households/@ids)"/>'
            f'<setvalue event="jr-insert" ref="{rows}/@index" value="int(/data/households/@current_index)"/>'
            f'<setvalue event="jr-insert" ref="{rows}/@id" value="selected-at(/data/households/@ids, ../@index)"/>'
            '<bind nodeset="/data/count"'
        ))
        source = source.replace(
            f'<group ref="{rows}/members">',
            '<group><label ref="jr:itext(\'households-label\')"/>'
            f'<repeat nodeset="{rows}" jr:count="/data/households/@count" jr:noAddRemove="true()">'
            f'<group ref="{rows}/members">',
        )
    else:
        source = source.replace("/data/members", "/data/households/members")
        counted = outer == "counted"
        if counted:
            source = source.replace("<count/>", "<count/><outer_count/>")
            source = source.replace('<bind nodeset="/data/count"', '<bind nodeset="/data/outer_count" type="xsd:int" calculate="2"/><bind nodeset="/data/count"')
        source = source.replace('<members jr:template="">', '<households jr:template=""><members jr:template="">')
        source = source.replace("</members>\n", "</members></households>\n")
        outer_count = ' jr:count="/data/outer_count" jr:noAddRemove="true()"' if counted else ""
        source = source.replace(
            '<group ref="/data/households/members">',
            '<group ref="/data/households"><label ref="jr:itext(\'households-label\')"/>'
            f'<repeat nodeset="/data/households"{outer_count}>'
            '<group ref="/data/households/members">',
        )
    source = source.replace("</repeat></group></h:body>", "</repeat></group></repeat></group></h:body>")
    source = source.replace("concat('member-', position(..))", "concat(position(../..), '-', position(..))")
    source = source.replace('<text id="members-label">', '<text id="households-label"><value>Households</value></text><text id="members-label">')
    if managed:
        source = source.replace("<count/>", "<count/><final_note/>")
        source = source.replace('<bind nodeset="/data/count"', '<bind nodeset="/data/final_note" type="xsd:string"/><bind nodeset="/data/count"')
        source = source.replace('<text id="members-label">', '<text id="final"><value>Final note</value></text><text id="members-label">')
        source = source.replace(
            '<h:body>',
            """<h:body><input ref="/data/final_note"><label ref="jr:itext('final')"/></input>""",
        )
    _patched(state, app_id, form.unique_id, source, "nested worker changes")
    saved = vellum.fresh_open_and_save(driver, state, app_id, form.unique_id)
    assert saved.loaded and saved.saved and not saved.page_errors, saved
    if managed:
        action = UpdateCaseAction(
            condition=FormActionCondition(type="always"),
            update={"visits": ConditionalCaseUpdate(question_path="/data/final_note")},
        )
        name = ConditionalCaseUpdate(question_path="/data/final_note").to_json()
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/open_case/name_update", name)
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/open_case/name_update_multi", [name])
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/usercase_update", action.to_json())
        saved_properties = pages.fresh_section_save(driver, state, pages.USER_PROPERTIES, app_id, form.unique_id)
        assert saved_properties.save.status == 200 and not saved_properties.refused, saved_properties
    return author, app_id, form


@pytest.mark.parametrize("managed", [False, True], ids=["authored-only", "before-basic"])
def test_nested_repeat_worker_updates_run_in_submitted_order(
    hq, core_runner, editor_driver, tmp_path, managed,
):
    import json
    from dataclasses import replace

    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.editors.test_remaining_save_to_case import _survey_run

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    journey = f"nested-worker-blocks-{managed}"
    with hq_check(config) as (state, record):
        author, app_id, form = nested_worker_survey(state, editor_driver, base, managed)
        form_id = form.unique_id

        def observe(stage):
            form = operations.held_app(state, app_id).get_form(form_id)
            built = compare.build(state, app_id, record)
            assert not built.errors, json.dumps(built.errors)
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            restore.append(etree.fromstring(_initial().encode()))
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for count, final_note in ((0, "Final"), (2, "Final"), (2, "")):
                    answers = {"/data/count": str(count)}
                    if managed:
                        answers["/data/final_note"] = final_note
                    run = _survey_run(core_runner, admission["app"], form, answers, restore=etree.tostring(restore))
                    assert run["end"] == "submitted", form_step(run).get("processing", run)
                    submission, _ = unmarked_submission(run)
                    blocks = list(etree.fromstring(submission).iter(f"{{{CASE}}}case"))
                    expected = [f"{outer}-{inner}" for outer in range(2) for inner in range(count)]
                    if managed:
                        expected.append(final_note)
                    assert [block.get("case_id") for block in blocks] == [WORKER_CASE] * len(expected)
                    assert [block.findtext(f"{{{CASE}}}update/{{{CASE}}}visits") for block in blocks] == expected
                    device = etree.fromstring(form_step(run)["caseDb"].encode())
                    assert device.findtext(f"case[@case_id='{WORKER_CASE}']/visits") == (expected[-1] if expected else "before")
                    seeded = operations.process_case_blocks(state, _submission(_initial()))
                    assert seeded.refusal is None
                    applied = operations.process_case_blocks(state, submission, cases=[seeded.touched[WORKER_CASE].case])
                    assert applied.refusal is None
                    if expected:
                        assert applied.touched[WORKER_CASE].case.case_json["visits"] == expected[-1]
                    else:
                        assert not applied.touched
                    write_evidence(f"{journey}-{stage}-{count}-{bool(final_note)}", {"values": expected})

        observe("source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/count", journey,
            capture_source=lambda source: write_evidence(f"{journey}-reader-source", source),
        )
        observe("published-and-reopened")
        later_review()


@pytest.mark.parametrize("last_write", ["managed", "selected-worker", "conditional-selected-worker"])
def test_repeated_save_to_case_and_advanced_worker_load_update_one_profile(
    hq, core_runner, editor_driver, tmp_path, last_write,
):
    """A row in a repeat and an Advanced worker load address the same restored profile."""
    from copy import deepcopy
    from dataclasses import replace

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import BASE, _seed, republish_linked_form
    from proof.editors.test_remaining_save_to_case import _survey_run

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"USERCASE", "VELLUM_SAVE_TO_CASE"})
    base = replace(BASE, configuration=config)
    variant = next(row for row in registry.load_variants() if row.id == "hq-advanced/worker-load-after-the-chosen-loads")
    change = deepcopy(variant.change)
    authored_alias = last_write != "managed"
    journey = f"repeat-and-advanced-worker-{last_write}" if authored_alias else "repeat-and-advanced-worker"
    change["value"]["case_properties"] = {} if authored_alias else {
        "visits": {"question_path": "/data/notes", "update_mode": "always", "doc_type": "ConditionalCaseUpdate"},
    }
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        for position in base.vellum:
            ops.builder_save(author, app_id, *position)
        ops.set_json(author, app_id, change["pointer"], change["value"])
        form = operations.held_app(state, app_id).get_module(1).get_form(0)
        original = etree.fromstring(form.source.encode())
        repeated = etree.fromstring(
            _repeated_worker_form_source(form.xmlns, counted=True, last_answer="present", guarded=False)
            .replace("/data/count", "/data/profile_repeat_count").replace("<count/>", "<profile_repeat_count/>")
            .replace("note-label", "profile-repeat-note-label").replace("count-label", "profile-repeat-count-label")
            .replace("members-label", "profile-repeat-members-label").encode()
        )
        [model] = original.xpath("//*[local-name()='model']")
        [repeated_model] = repeated.xpath("//*[local-name()='model']")
        [data] = model.xpath("./*[local-name()='instance' and not(@id)]/*")
        [repeated_data] = repeated_model.xpath("./*[local-name()='instance' and not(@id)]/*")
        data.extend(list(repeated_data))
        instance_ids = {node.get("id") for node in model.findall(f"{{{XFORMS}}}instance")}
        for instance in repeated_model.findall(f"{{{XFORMS}}}instance"):
            if instance.get("id") not in instance_ids:
                model.insert(1, instance)
        [itext] = model.xpath("./*[local-name()='itext']")
        for bind in repeated_model.findall(f"{{{XFORMS}}}bind"):
            itext.addprevious(bind)
        [added_translation] = repeated_model.xpath(".//*[local-name()='translation']")
        for translation in itext.findall(f"{{{XFORMS}}}translation"):
            translation.extend(deepcopy(list(added_translation)))
        [body] = original.xpath("//*[local-name()='body']")
        [extra_body] = repeated.xpath("//*[local-name()='body']")
        body.extend(list(extra_body))
        target = None
        if authored_alias:
            worker = next(action for action in form.actions.load_update_cases
                          if action.auto_select and action.auto_select.mode == "usercase")
            target = f"instance('commcaresession')/session/data/{worker.case_session_var}"
            vellum_ns = "http://commcarehq.org/xforms/vellum"
            group = etree.SubElement(data, f"{{{form.xmlns}}}worker_alias", nsmap={"vellum": vellum_ns})
            group.set(f"{{{vellum_ns}}}role", "SaveToCase")
            group.set(f"{{{vellum_ns}}}case_type", "commcare-user")
            case = etree.SubElement(
                group, f"{{{CASE}}}case", nsmap={None: CASE}, case_id="", date_modified="", user_id="",
            )
            etree.SubElement(etree.SubElement(case, f"{{{CASE}}}update"), f"{{{CASE}}}visits")
            for tail, value, attributes in (
                ("@case_id", target, {}),
                ("@date_modified", "/data/meta/timeEnd", {"type": "xsd:dateTime"}),
                ("@user_id", "/data/meta/userID", {}),
                ("update/visits", "/data/notes", {
                    "relevant": "/data/notes != ''",
                } if last_write == "conditional-selected-worker" else {}),
            ):
                itext.addprevious(etree.Element(f"{{{XFORMS}}}bind", nodeset=f"/data/worker_alias/case/{tail}",
                                                calculate=value, **attributes))
        patched = etree.tostring(original, encoding="unicode")
        _patched(state, app_id, form.unique_id, patched, "add a worker record change inside a repeat")
        if authored_alias:
            write_evidence(f"advanced-worker-{last_write}-patched", {"source": patched})
        ops.builder_save(author, app_id, 1, 0)
        if authored_alias:
            held_source = operations.held_app(state, app_id).get_form(form.unique_id).source
            write_evidence(f"advanced-worker-{last_write}-vellum", {"source": held_source})

        def observe(stage):
            saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            held = operations.held_app(state, app_id).get_form(form.unique_id)
            assert held.xmlns == form.xmlns
            worker_load = next(action for action in held.actions.load_update_cases
                               if action.auto_select and action.auto_select.mode == "usercase")
            if authored_alias:
                assert not worker_load.case_properties
                write_evidence(f"advanced-worker-{last_write}-{stage}", {"source": held.source})
                source = etree.fromstring(held.source.encode())
                assert source.xpath("//*[@nodeset='/data/worker_alias/case/@case_id']/@calculate") == [target]
            else:
                assert worker_load.case_properties["visits"].question_path == "/data/notes"
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            other = _initial().replace(WORKER_CASE, "other-worker").replace(WORKER, "another-user")
            initial = [*_seed(), _initial(), other]
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            for block in initial:
                restore.append(etree.fromstring(block.encode()))
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                message = "Final note from the worker load"
                answers = (message, "") if last_write == "conditional-selected-worker" else (message,)
                for rows, answer in ((rows, answer) for rows in (0, 2) for answer in answers):
                    run = _survey_run(core_runner, admission["app"], held, {
                        "/data/profile_repeat_count": str(rows), "/data/notes": answer,
                    }, restore=etree.tostring(restore))
                    write_evidence(f"{journey}-{stage}-{rows}-{bool(answer)}", run)
                    assert run["end"] == "submitted", run
                    submission, _ = unmarked_submission(run)
                    values = [block.findtext(f"{{{CASE}}}update/{{{CASE}}}visits")
                              for block in etree.fromstring(submission).iter(f"{{{CASE}}}case")
                              if block.get("case_id") == WORKER_CASE]
                    assert values == [*(f"member-{i}" for i in range(rows)), answer or None]
                    final = answer or (f"member-{rows - 1}" if rows else "before")
                    device = etree.fromstring(form_step(run)["caseDb"].encode())
                    assert device.findtext(f"case[@case_id='{WORKER_CASE}']/visits") == final
                    known = operations.process_case_blocks(state, _submission(*initial))
                    assert known.refusal is None
                    applied = operations.process_case_blocks(state, submission, cases=[entry.case for entry in known.touched.values()])
                    assert applied.refusal is None
                    assert applied.touched[WORKER_CASE].case.case_json["visits"] == final
                    assert "other-worker" not in applied.touched

        observe("source")
        if not authored_alias:
            # The Advanced worker load's own update beside the repeat's worker
            # updates runs above on Core and HQ's server, but no Formplayer or
            # Android walk shows it yet, so Nova's reading names the form not
            # yet held under exactly its entry and nothing is republished
            # (`proof/reader/__tests__/workerBesideAdvanced.test.ts`).
            from corehq import privileges

            from proof.hq import redis as hq_redis
            from proof.hq.seams import also_granted, api_rate_limits
            from proof.matrix import retain

            with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                credential = operations.seed_api_user(state, "worker-beside-advanced@example.com", edit_locations=True)
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, project, media, base, claims="full")
            write_evidence(f"{journey}-reader-source", source)
            [read] = retain.run_bundle([{"id": f"linked-case-{journey}-source", "mode": "first-read", "input": source}])
            assert read["kind"] == "account" and {finding["code"] for finding in read["findings"]} == {
                "questions/a-savetocase-update-of-commcare-user-beside-an-advanced-action-of-the-form-on-the-worker-s-record",
            }, read
            return
        review_hq = republish_linked_form(
            author, base, app_id, 1, 0, "/data/notes", journey,
            capture_source=lambda source: write_evidence(f"{journey}-reader-source", source),
        )
        observe("published")
        review_hq()


@pytest.mark.parametrize("authored", ["fixed", "computed", "two-with-conditional"])
def test_basic_worker_record_updates_follow_form_order(hq, core_runner, editor_driver, tmp_path, authored):
    """HQ appends its update after authored calculations, whether the final answer is filled or blank."""
    from dataclasses import replace

    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.variants.questions import save_to_case_worker_twice

    config = replace(CASE_MANAGEMENT.configuration,
                     privileges=CASE_MANAGEMENT.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        authoring = Authoring(state, {}, CASE_MANAGEMENT.id, editor_driver, state.operation)
        app_id = CASE_MANAGEMENT.build(authoring)
        for position in CASE_MANAGEMENT.vellum:
            ops.builder_save(authoring, app_id, *position)
        if authored == "fixed":
            registry.named_change("save_to_case_worker_overlapping")(authoring, app_id)
        elif authored == "computed":
            registry.named_change("save_to_case_worker_overlapping_computed_text")(authoring, app_id)
        else:
            save_to_case_worker_twice(
                authoring, app_id, "last_visit_note",
                value="concat('Earlier: ', /data/visit_note)",
                more=[("conditional_worker", "calculate=\"'Second'\" relevant=\"/data/visit_note != ''\"")],
            )
        saved = ops.builder_save(authoring, app_id, 0, 1)
        assert saved.saved and not saved.page_errors
        # Vellum's generic parser warns on the managed attributes. Verify
        # the Save to Case plugin rebuilt the worker ID and each write by
        # executing the saved form before and after publishing.
        assert all(error["level"] == "parse-warning" and
                   "case/@" in error["message"] for error in saved.form_errors), saved.form_errors
        blocks = [_initial(), _case("worker-overlap-household", """<create><case_type>household</case_type>
            <case_name>Household</case_name><owner_id>test_uuid</owner_id></create>""")]
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for block in blocks:
            restore.append(etree.fromstring(block.encode()))
        def observe(stage):
            form = operations.held_app(state, app_id).get_module(0).get_form(1)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for answer in ("the worker’s answer", ""):
                    table = load_answer_table()
                    table["novaKinds"]["worker-overlap-answer"] = [answer]
                    trace = core_runner.session(
                        admission["app"], restore=etree.tostring(restore), answer_table=table,
                        question_kinds={"/data/visit_note": "worker-overlap-answer"},
                    )
                    relevant = [run for run in trace["runs"]
                                if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                    assert relevant and all(run["end"] == "submitted" for run in relevant), relevant
                    run = relevant[0]
                    submission, _ = unmarked_submission(run)
                    tree = etree.fromstring(submission)
                    values = [
                        block.findtext(f"{{{CASE}}}update/{{{CASE}}}last_visit_note")
                        for block in tree.iter(f"{{{CASE}}}case") if block.get("case_id") == WORKER_CASE
                    ]
                    expected = ["yes", answer] if authored == "fixed" else [f"Earlier: {answer}", answer]
                    if authored == "two-with-conditional":
                        expected.insert(1, "Second" if answer else None)
                    assert values == expected
                    write_evidence(f"worker-overlap-{authored}-{stage}-{bool(answer)}", {
                        "orderedValues": values, "lastAnswer": answer,
                    })
                    device = etree.fromstring(form_step(run)["caseDb"].encode())
                    assert device.findtext(f"case[@case_id='{WORKER_CASE}']/last_visit_note") == answer
                    initial = operations.process_case_blocks(state, _submission(*blocks))
                    assert initial.refusal is None
                    applied = operations.process_case_blocks(
                        state, submission, cases=[entry.case for entry in initial.touched.values()],
                    )
                    assert applied.refusal is None
                    assert applied.touched[WORKER_CASE].case.case_json["last_visit_note"] == answer


        observe("source")
        review_hq_edit = republish_linked_form(
            authoring, CASE_MANAGEMENT, app_id, 0, 1, "/data/visit_note", f"worker-overlap-{authored}",
            capture_source=lambda source: write_evidence(f"worker-overlap-{authored}-reader-source", source),
        )
        observe("nova-reopened")
        review_hq_edit()


@pytest.mark.parametrize(
    "repeat,counted,last_answer",
    [
        pytest.param(False, False, "present", id="guarded-root"),
        pytest.param(True, False, "present", id="guarded-repeat"),
        pytest.param(True, True, "present", id="guarded-counted-repeat"),
        pytest.param(True, False, "irrelevant", id="guarded-repeat-irrelevant-tail"),
        pytest.param(True, False, "empty", id="guarded-repeat-empty-tail"),
    ],
)
def test_advanced_worker_id_keeps_its_effect_when_vellum_labels_the_target_household(
    hq, core_runner, editor_driver, tmp_path, repeat, counted, last_answer,
):
    from dataclasses import replace

    from corehq.apps.app_manager.models import AutoSelectCase, LoadUpdateAction

    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_advanced import BASE

    config = replace(
        BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE", "USERCASE"},
    )
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        tag = "worker_route"
        datum = f"case_id_{tag}"
        reference = f"instance('commcaresession')/session/data/{datum}"

        def worker_entry(app):
            app.get_module(1).get_form(0).actions.load_update_cases = [LoadUpdateAction(
                case_tag=tag, case_type="commcare-user",
                auto_select=AutoSelectCase(mode="usercase", value_key=""),
            )]

        _pages.change_app_model(author, app_id, "the form opens the worker's record", worker_entry)
        form = operations.held_app(state, app_id).get_module(1).get_form(0)
        saved_action = pages.fresh_section_save(
            editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
        )
        assert saved_action.save and saved_action.save.status == 200 and not saved_action.refused, saved_action
        source = _repeated_worker_form_source(form.xmlns, counted, last_answer, True) if repeat else _form_source(form.xmlns)
        source = source.replace(TARGET, reference).replace('vellum:case_type="commcare-user"', 'vellum:case_type="household"')
        _patched(state, app_id, form.unique_id, source, "save a worker value using the entry's automatic ID")
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(_initial().encode()))
        initial = operations.process_case_blocks(state, _submission(_initial()))
        assert initial.refusal is None
        known = [initial.touched[WORKER_CASE].case]
        edited = "/data/gate" if repeat else "/data/decision"
        shape = f"{repeat}-{counted}-{last_answer}"

        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    author, BASE, app_id, 1, 0, edited, f"advanced-worker-labelled-household-{shape}",
                    capture_source=lambda saved: write_evidence(f"advanced-worker-labelled-household-{shape}-source", saved),
                )
            reopened = ops.builder_save(author, app_id, 1, 0)
            parsed = etree.fromstring(reopened.stored_source.encode())
            assert parsed.xpath(
                "//*[local-name()='worker']/@v:case_type",
                namespaces={"v": "http://commcarehq.org/xforms/vellum"},
            ) == ["household"]
            assert any(node.get("calculate") == reference for node in parsed.iter(f"{{{XFORMS}}}bind"))
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / phase)) as admission:
                assert admission["admitted"], admission["problems"]
                for should_write in (False, True):
                    table = load_answer_table()
                    table["repeats"]["add"] = 2 if repeat and not counted else 0
                    answer = str(int(should_write)) if repeat else "save" if should_write else "keep"
                    table["novaKinds"]["worker-guard-answer"] = [answer]
                    question_kinds = {edited: "worker-guard-answer"}
                    if counted:
                        table["novaKinds"]["worker-repeat-count"] = ["2"]
                        question_kinds["/data/count"] = "worker-repeat-count"
                    trace = core_runner.session(
                        admission["app"], restore=etree.tostring(restore), answer_table=table,
                        question_kinds=question_kinds,
                    )
                    run, = (run for run in trace["runs"] if (step := form_step(run))
                            and step.get("xmlns") == form.xmlns and run["end"] == "submitted")
                    submission, _ = unmarked_submission(run)
                    data = etree.fromstring(submission if isinstance(submission, bytes) else submission.encode())
                    effects = list(data.iter(f"{{{CASE}}}case"))
                    expected = (["member-0", "member-1"] if repeat else ["updated"]) if should_write else []
                    if should_write and last_answer != "present":
                        expected[-1] = None if last_answer == "irrelevant" else ""
                    assert [case.get("case_id") for case in effects] == [WORKER_CASE] * len(expected)
                    assert [case.findtext(f"{{{CASE}}}update/{{{CASE}}}visits") for case in effects] == expected
                    applied = operations.process_case_blocks(state, submission, cases=known)
                    assert applied.refusal is None
                    if should_write:
                        final = "member-0" if last_answer == "irrelevant" else expected[-1]
                        assert applied.touched[WORKER_CASE].case.case_json["visits"] == final
                    else:
                        assert not applied.touched
        later_review()


def test_native_close_condition_on_an_existing_worker_record(hq, core_runner, editor_driver, tmp_path):
    """Even an absent close leaf has a body and can reach HQ's case processor."""
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _form_source(form.xmlns).replace(
            "<update><visits/></update>", "<close/>",
        ).replace(
            f'<bind nodeset="{WRAPPER}" relevant="{CONDITION}"/>', "",
        ).replace(
            f'<bind nodeset="{PATH}/update/visits" calculate="\'updated\'"/>',
            f'<bind nodeset="{PATH}/close" relevant="{CONDITION}"/>',
        )
        _patched(state, app_id, form.unique_id, source, "conditional worker record close")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal, saved.form_errors)
        source = etree.fromstring(saved.stored_source.encode())
        [close] = source.xpath("//*[local-name()='bind'][@nodeset=$path]", path=f"{PATH}/close")
        assert close.get("relevant") == CONDITION
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(_initial().encode()))
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            for decision in ("keep", "save"):
                table = load_answer_table()
                table["novaKinds"]["worker-decision"] = [decision]
                trace = core_runner.session(
                    admission["app"], restore=etree.tostring(restore),
                    answer_table=table, question_kinds={"/data/decision": "worker-decision"},
                )
                [run] = [run for run in trace["runs"]
                         if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                assert run["end"] == "submitted", run
                payload, _ = unmarked_submission(run)
                [case] = etree.fromstring(payload).xpath(
                    "//*[local-name()='case'][@case_id=$key]", key=WORKER_CASE,
                )
                closes = decision == "save"
                assert (case.find(f"{{{CASE}}}close") is not None) is closes
                known = operations.process_case_blocks(state, _submission(_initial()))
                assert known.refusal is None
                after = operations.process_case_blocks(state, payload, cases=[known.touched[WORKER_CASE].case])
                assert after.refusal is None, after.refusal
                assert after.touched[WORKER_CASE].case.closed is closes



def test_worker_profile_sync_reclaims_an_owner_written_by_a_form(hq, core_runner, editor_driver, tmp_path):
    from corehq.apps.callcenter.sync_usercase import _get_sync_usercase_helper
    from corehq.apps.users.models import CommCareUser

    destination = "other-worker"
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})) as (state, record):
        with state.operation("managed-worker", b"managed-worker"):
            worker = CommCareUser.wrap(operations.seed_mobile_worker(state, "managed-worker", WORKER))
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _form_source(form.xmlns).replace(
            f'relevant="{CONDITION}"',
            """relevant="/data/decision != 'keep'" """,
        ).replace(
            "<visits/>", "<visits/><owner_id/>",
        ).replace(
            "<itext>", f"""<bind nodeset="{PATH}/update/owner_id" calculate="'{destination}'"
            relevant="/data/decision = 'transfer'"/><itext>""",
        )
        _patched(state, app_id, form.unique_id, source, "try to transfer the worker's record")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, saved
        assert all(report["level"] == "parse-warning" and "JRM namespace" in report["message"]
                   for report in saved.form_errors), saved.form_errors
        [bind] = etree.fromstring(saved.stored_source.encode()).xpath(
            "//*[local-name()='bind'][@nodeset=$path]", path=f"{PATH}/update/owner_id",
        )
        assert bind.get("relevant") == "/data/decision = 'transfer'"
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors

        for decision in ("save", "transfer"):
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            restore.append(etree.fromstring(_initial().encode()))
            known = operations.process_case_blocks(state, _submission(_initial()))
            assert known.refusal is None
            table = load_answer_table()
            table["novaKinds"]["worker-owner-decision"] = [decision]
            with admitted(core_runner, arrange(built.files, tmp_path / decision)) as admission:
                assert admission["admitted"], admission["problems"]
                trace = core_runner.session(
                    admission["app"], restore=etree.tostring(restore), answer_table=table,
                    question_kinds={"/data/decision": "worker-owner-decision"},
                )
            run, = (run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == form.xmlns and run["end"] == "submitted")
            step = form_step(run)
            device, = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{WORKER_CASE}']")
            submission, _ = unmarked_submission(run)
            applied = operations.process_case_blocks(state, submission, cases=[known.touched[WORKER_CASE].case])
            assert applied.refusal is None
            submitted = applied.touched[WORKER_CASE].case
            assert device.findtext("visits") == submitted.case_json["visits"] == "updated"

            expected = destination if decision == "transfer" else WORKER
            assert device.get("owner_id") == submitted.owner_id == expected
            sync = _get_sync_usercase_helper(worker, state.domain, "commcare-user", worker.get_id, submitted)
            owners = [etree.fromstring(block.as_text().encode()).findtext(f"{{{CASE}}}update/{{{CASE}}}owner_id")
                      for block in sync.case_blocks]
            assert [owner for owner in owners if owner is not None] == ([WORKER] if decision == "transfer" else [])


@pytest.mark.parametrize("key,leaf", [("name", "case_name"), ("owner_id", "owner_id")])
def test_user_properties_can_keep_a_case_name_or_owner_mapping(
    hq, core_runner, editor_driver, tmp_path, key, leaf,
):
    """Read both aliases through the User Properties editor, build and receiver."""
    from dataclasses import replace

    from corehq.apps.app_manager.models import ConditionalCaseUpdate, FormActionCondition, UpdateCaseAction
    from proof.editors import pages

    config = Configuration(privileges={"USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    with hq_check(config) as (state, record):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        source = _form_source(form.xmlns)
        tree = etree.fromstring(source.encode())
        for node in tree.xpath(
            "//*[local-name()='nova_operations'] | "
            "//*[local-name()='bind' and starts-with(@nodeset, '/data/nova_operations')] | "
            "//*[local-name()='group' and @ref='/data/nova_operations']",
        ):
            node.getparent().remove(node)
        _patched(state, app_id, form.unique_id, etree.tostring(tree).decode(), "prepare the worker question")
        action = UpdateCaseAction(
            condition=FormActionCondition(type="always"),
            update={key: ConditionalCaseUpdate(question_path="/data/decision")},
        )
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/usercase_update", action.to_json())
        saved = pages.fresh_section_save(editor_driver, state, pages.USER_PROPERTIES, app_id, form.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        held = operations.held_app(state, app_id).get_form(form.unique_id)
        assert held.actions.usercase_update.update[key].question_path == "/data/decision"
        built = compare.build(state, app_id, record)
        write_evidence(f"user-properties-{key}-build", {"errors": built.errors, "alerts": saved.alerts})
        assert not built.errors, built.errors
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(_initial().encode()))
        store = operations.process_case_blocks(state, _submission(_initial()))
        assert store.refusal is None
        value = "Reviewed worker" if key == "name" else "next-worker"
        table = load_answer_table()
        table["novaKinds"]["worker-decision"] = [value]
        with admitted(core_runner, arrange(built.files, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            trace = core_runner.session(admission["app"], restore=etree.tostring(restore), answer_table=table,
                                        question_kinds={"/data/decision": "worker-decision"})
        run, = (run for run in trace["runs"]
                if (step := form_step(run)) and step.get("xmlns") == form.xmlns and run["end"] == "submitted")
        submission, _ = unmarked_submission(run)
        write_evidence(f"user-properties-{key}-submission", submission.decode() if isinstance(submission, bytes) else submission)
        [transaction] = etree.fromstring(submission).xpath("//*[local-name()='case' and @case_id=$id]", id=WORKER_CASE)
        assert transaction.findtext(f"{{{CASE}}}update/{{{CASE}}}{leaf}") == value
        applied = operations.process_case_blocks(state, submission, cases=[store.touched[WORKER_CASE].case])
        assert applied.refusal is None
        worker = applied.touched[WORKER_CASE].case
        assert worker.case_json["hq_user_id"] == WORKER
        assert (worker.name if key == "name" else worker.owner_id) == value


@pytest.mark.parametrize("key,leaf", [("name", "case_name"), ("owner_id", "owner_id")])
@pytest.mark.parametrize("mode", ["always", "edit"])
@pytest.mark.parametrize("answer_kind", ["text", "blank", "spaces"])
def test_advanced_worker_selection_keeps_the_case_name_and_owner_facets(
    hq, core_runner, editor_driver, tmp_path, key, leaf, mode, answer_kind,
):
    """The automatic worker selection supplies the case ID beside ordinary loads."""
    from copy import deepcopy
    from dataclasses import replace

    from corehq import privileges

    from proof.editors import pages, vellum
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.editors.test_first_advanced_parent_write import BASE, _seed

    configuration = replace(
        BASE.configuration,
        privileges=BASE.configuration.privileges | {"USERCASE"},
        flags=BASE.configuration.flags | ({"SAVE_ONLY_EDITED_FORM_FIELDS"} if mode == "edit" else set()),
    )
    base = replace(BASE, configuration=configuration)
    variant = next(one for one in registry.load_variants() if one.id == "hq-advanced/worker-load-after-the-chosen-loads")
    change = deepcopy(variant.change)
    with hq_check(configuration) as (state, record):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = base.build(author)
        for menu, form_index in base.vellum:
            ops.builder_save(author, app_id, menu, form_index)
        change["value"]["case_properties"] = {
            key: {"question_path": "/data/notes", "update_mode": mode, "doc_type": "ConditionalCaseUpdate"},
        }
        ops.set_json(author, app_id, change["pointer"], change["value"])
        form = operations.held_app(state, app_id).get_module(1).get_form(0)
        def verify(stage, label=None):
            saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            current = operations.held_app(state, app_id).get_form(form.unique_id)
            assert current.xmlns == form.xmlns
            worker_load = next(action for action in current.actions.load_update_cases if action.auto_select and action.auto_select.mode == "usercase")
            assert worker_load.case_properties[key].question_path == "/data/notes"
            assert worker_load.case_properties[key].update_mode == mode
            saved_form = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved_form.loaded and saved_form.saved and not saved_form.page_errors, saved_form
            if label is not None:
                assert label in saved_form.stored_source
            built = compare.build(state, app_id, record)
            write_evidence(f"advanced-worker-{key}-{mode}-{stage}-build", {"errors": built.errors, "alerts": saved.alerts})
            assert not built.errors, built.errors
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            initial = [*_seed(), _initial(), _initial().replace(WORKER_CASE, "other-worker").replace(WORKER, "another-user")]
            for block in initial:
                restore.append(etree.fromstring(block.encode()))
            store = operations.process_case_blocks(state, _submission(*initial))
            assert store.refusal is None
            value = {"text": "Reviewed worker" if key == "name" else "next-worker",
                     "blank": "", "spaces": "  "}[answer_kind]
            table = load_answer_table()
            table["novaKinds"]["worker-notes"] = [value]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                trace = core_runner.session(admission["app"], restore=etree.tostring(restore), answer_table=table,
                                            question_kinds={"/data/notes": "worker-notes"})
            runs = [run for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
            assert runs, trace
            if answer_kind != "text":
                write_evidence(f"advanced-worker-{key}-{mode}-{answer_kind}-{stage}-run", runs[0])
                assert runs[0]["end"] == "submitted", runs[0]
            submission, _ = unmarked_submission(runs[0])
            write_evidence(f"advanced-worker-{key}-{mode}-{stage}-submission", submission.decode())
            transactions = etree.fromstring(submission).xpath("//*[local-name()='case' and @case_id=$id]", id=WORKER_CASE)
            if answer_kind == "text":
                [transaction] = transactions
                assert transaction.findtext(f"{{{CASE}}}update/{{{CASE}}}{leaf}") == value
            applied = operations.process_case_blocks(state, submission, cases=[entry.case for entry in store.touched.values()])
            assert applied.refusal is None
            assert "other-worker" not in applied.touched
            worker = applied.touched.get(WORKER_CASE, store.touched[WORKER_CASE]).case
            assert worker.case_json["hq_user_id"] == WORKER
            if answer_kind == "text":
                assert runs[0]["end"] == "submitted", runs[0]
                assert (worker.name if key == "name" else worker.owner_id) == value
            else:
                device = etree.fromstring(form_step(runs[0])["caseDb"].encode())
                [device_worker] = device.xpath("case[@case_id=$id]", id=WORKER_CASE)
                sent = [transaction.findtext(f"{{{CASE}}}update/{{{CASE}}}{leaf}") for transaction in transactions]
                owner_sent = key == "owner_id" and (mode == "always" or value != "")
                assert sent == ([value] if key == "name" or owner_sent else [None])
                assert (worker.name, worker.owner_id) == (value if key == "name" else "Worker", value if owner_sent and value else WORKER)
                assert (device_worker.findtext("case_name"), device_worker.get("owner_id")) == (
                    value.strip() if key == "name" else "Worker", value.strip() if owner_sent else WORKER,
                )
                write_evidence(f"advanced-worker-{key}-{mode}-{answer_kind}-{stage}-result", {
                    "leaves": sent,
                    "hq_name": worker.name, "hq_owner": worker.owner_id,
                    "device_worker": [etree.tostring(row, encoding="unicode") for row in device.xpath("case[@case_id=$id]", id=WORKER_CASE)],
                })
        verify("original")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "advanced-worker-change@example.invalid", edit_locations=True)
            replies = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(replies, project, media, base, claims="full")
        write_evidence(f"advanced-worker-{key}-{mode}-source", source)
        request = {"id": f"advanced-worker-{key}-{mode}", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading.get("findings")
        doc = reading["held"][0]["found"]
        [question] = [field for field in doc["fields"].values() if field["id"] == "notes"
                      and doc["fieldParent"].get(field["uuid"]) == doc["formOrder"][doc["moduleOrder"][1]][0]]
        label = "Notes on the worker record"
        [publication] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
            }],
        }}])
        application = publication["application"]
        result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        verify("reopened", label)


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize(("key", "value"), [
    ("case_type", "retyped_worker"),
    ("name", "Renamed worker"),
    ("closed", "true"),
], ids=["case-type", "name", "closed"])
def test_a_worker_record_save_to_case_row_under_a_reserved_key_and_the_next_user_sync(
    hq, editor_driver, formplayer_runner, key, value,
):
    """A Save to Case block on the worker's ``commcare-user`` record writing ``case_type``, ``name`` or ``closed``
    (``a-write-of-the-worker-s-record-to-a-key-no-worker-property-takes``): HQ builds it, Web Apps sends it (Core
    applies it, ``CaseXmlParser.updateCase``), HQ's receiver keeps it
    (``update_strategy.py::SqlCaseUpdateStrategy._apply_update_action``), and then the worker is saved, as any
    change to a mobile worker saves them: ``sync_usercase.py::_get_sync_usercase_helper`` looks the record up by
    the worker's ID and the type ``commcare-user`` (``get_case_by_external_id``) and makes a new record where it
    finds none. The record HQ serves the worker afterwards (``CommCareUser.get_usercase_id``) is observed."""
    from dataclasses import replace

    from corehq.apps.callcenter.sync_usercase import sync_usercases
    from corehq.form_processor.models import CommCareCase

    from proof.formplayer import apps, hq as worker_hq
    from proof.formplayer.walk import questions, screen_kind
    from proof.matrix.bases import _pages
    from proof.observe import casedata

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE", "CLOUDCARE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    with hq_check(config) as (state, _):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        _pages.turn_web_apps_on(author, app_id)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _form_source(form.xmlns).replace(
            "<update><visits/></update>", f"<update><visits/><{key}/></update>", 1,
        ).replace(
            "</model>", f'<bind nodeset="{PATH}/update/{key}" calculate="&apos;{value}&apos;"/></model>', 1,
        )
        _patched(state, app_id, form.unique_id, source, f"write the worker record's {key} in Save to Case")
        title = operations.held_app(state, app_id).modules[0].forms[0].name["en"]
        database = casedata.database_of_restore(TEMPLATE_RESTORE.read_bytes())
        with worker_hq.serve(
            state, None, app_id, runner=formplayer_runner, database=database, label=f"worker-{key}",
        ) as served:
            record_id = served.usercase_id
            assert record_id
            # What HQ keeps of the run is read inside it: the run's fork puts the unit back once it ends.
            with served.run(key):
                web = apps.web(formplayer_runner, served)
                screen = web.navigate(["0"])
                for _ in range(3):
                    if screen_kind(screen) == "form":
                        break
                    assert screen_kind(screen) == "commands", screen
                    choices = list(map(str, screen["selections"]))
                    ordinal, = [i for i, command in enumerate(screen["commands"]) if command["displayText"] == title]
                    screen = web.navigate([*choices, str(ordinal)])
                assert screen_kind(screen) == "form", screen
                offered = {q["binding"]: q for q in questions(screen["tree"])}
                start = len(served.hq.submissions)
                result = web.submit(screen["session_id"], {offered["/data/decision"]["ix"]: "save"})
                assert result["status"] == "success", result
                [submitted] = served.hq.submissions[start:]
                [block] = etree.fromstring(submitted.instance).iter(f"{{{CASE}}}case")
                assert block.get("case_id") == record_id
                assert block.findtext(f"{{{CASE}}}update/{{{CASE}}}{key}") == value

                def worker_record(case_id):
                    case = CommCareCase.objects.get_case(case_id, served.domain)
                    return {"caseId": case.case_id, "type": case.type, "name": case.name, "closed": case.closed,
                            "externalId": case.external_id, "properties": dict(case.case_json)}

                received = worker_record(record_id)
                with served.unit.committing(), served.operation(f"sync-worker-after-{key}", b"case-write"):
                    sync_usercases(served.worker, served.domain, sync_call_center=False)
                kept = worker_record(record_id)
                found = CommCareCase.objects.get_case_by_external_id(served.domain, served.worker.get_id, "commcare-user")
                served_record = served.worker.get_usercase_id()
                record = {"key": key, "received": received, "afterSync": kept,
                          "lookedUp": None if found is None else worker_record(found.case_id), "served": served_record}
                write_evidence(f"worker-record-{key}-and-user-sync", record)
                assert received["properties"]["visits"] == "updated", record
                if key == "case_type":
                    # HQ retypes the record, the sync finds no commcare-user record for the worker and makes a second
                    # one, and HQ serves the worker that new, empty record.
                    assert received["type"] == value and kept["type"] == value and not kept["closed"], record
                    assert found is not None and found.case_id != record_id, record
                    assert served_record == found.case_id and "visits" not in found.case_json, record
                else:
                    # The record keeps its type, so the sync finds it again and HQ serves the same record.
                    assert received["type"] == kept["type"] == "commcare-user" and not kept["closed"], record
                    assert found is not None and found.case_id == record_id == served_record, record
