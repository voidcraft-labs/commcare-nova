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


def _observe(state, core_runner, app, form, decision, worker_present):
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
    else:
        assert not submitted
        assert not applied.touched
        if worker_present:
            assert len(device) == 1 and device[0].findtext("visits") == "before"
        else:
            assert not device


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
          <text id="gate-label"><value>Save these answers</value></text>
          <text id="count-label"><value>Number of members</value></text>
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


def test_basic_worker_record_update_follows_the_saved_fixed_text_update(hq, core_runner, editor_driver, tmp_path):
    """The same worker property holds the later Basic answer, including a blank."""
    with hq_check(CASE_MANAGEMENT.configuration) as (state, record):
        authoring = Authoring(state, {}, CASE_MANAGEMENT.id, editor_driver, state.operation)
        app_id = CASE_MANAGEMENT.build(authoring)
        for position in CASE_MANAGEMENT.vellum:
            ops.builder_save(authoring, app_id, *position)
        registry.named_change("save_to_case_worker_overlapping")(authoring, app_id)
        form = operations.held_app(state, app_id).get_module(0).get_form(1)
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        blocks = [_initial(), _case("worker-overlap-household", """<create><case_type>household</case_type>
            <case_name>Household</case_name><owner_id>test_uuid</owner_id></create>""")]
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        for block in blocks:
            restore.append(etree.fromstring(block.encode()))
        with admitted(core_runner, arrange(built.files, tmp_path)) as admission:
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
                assert values == ["yes", answer]
                device = etree.fromstring(form_step(run)["caseDb"].encode())
                assert device.findtext(f"case[@case_id='{WORKER_CASE}']/last_visit_note") == answer
                initial = operations.process_case_blocks(state, _submission(*blocks))
                assert initial.refusal is None
                applied = operations.process_case_blocks(
                    state, submission, cases=[entry.case for entry in initial.touched.values()],
                )
                assert applied.refusal is None
                assert applied.touched[WORKER_CASE].case.case_json["last_visit_note"] == answer
