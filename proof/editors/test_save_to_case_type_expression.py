"""HQ's Form Designer, Core and HQ processing observe the same calculated create."""

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare, vellum
from proof.editors.conftest import TWO_LANGUAGE_APP, publish_hq_app
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.observe.build import arrange
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

CASE = "http://commcarehq.org/case/transaction/v2"
VELLUM = "http://commcarehq.org/xforms/vellum"
CONFIGURATION = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
TYPE = "if(/data/selection = 'house', 'household', if(/data/selection = 'reserved', 'commcare-user', 'visit'))"


def _source(xmlns, type_calculation, *, guard=False):
    type_guard = f"""<scalar_guard vellum:role="SaveToCase" vellum:case_type="">
            <case xmlns="{CASE}" case_id="" date_modified="" user_id="">
              <update><case_type/></update>
            </case>
          </scalar_guard>""" if guard else ""
    guard_binds = """
        <bind nodeset="/data/scalar_guard/case/@case_id" calculate="current()/../../../make_case/case/@case_id"/>
        <bind nodeset="/data/scalar_guard/case/@date_modified" type="xsd:dateTime" calculate="/data/meta/timeEnd"/>
        <bind nodeset="/data/scalar_guard/case/@user_id" calculate="/data/meta/userID"/>
        <bind nodeset="/data/scalar_guard/case/update/case_type" calculate="current()/../../../../make_case/case/create/case_type"/>
    """ if guard else ""
    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="{VELLUM}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Choose a type</h:title><model>
        <instance><data xmlns="{xmlns}" uiVersion="1" version="1" name="Choose a type">
          <selection/><make_case vellum:role="SaveToCase" vellum:case_type="visit">
            <case xmlns="{CASE}" case_id="" date_modified="" user_id="">
              <create><case_type/><case_name/><owner_id/></create>
            </case>
          </make_case>{type_guard}
        </data></instance>
        <bind nodeset="/data/selection" type="xsd:string"/>
        <bind nodeset="/data/make_case/case/@date_modified" type="xsd:dateTime" calculate="/data/meta/timeEnd"/>
        <bind nodeset="/data/make_case/case/@user_id" calculate="/data/meta/userID"/>
        <bind nodeset="/data/make_case/case/create/case_type" calculate="{type_calculation}"/>
        <bind nodeset="/data/make_case/case/create/case_name" calculate="'Case from calculation'"/>
        <bind nodeset="/data/make_case/case/create/owner_id" calculate="/data/meta/userID"/>
        {guard_binds}<setvalue event="xforms-ready" ref="/data/make_case/case/@case_id" value="uuid()"/>
        <itext><translation lang="en" default=""><text id="selection-label"><value>Selection</value></text></translation></itext>
      </model></h:head>
      <h:body><input ref="/data/selection"><label ref="jr:itext('selection-label')"/></input></h:body>
    </h:html>"""


def _saved_form(state, app_id, editor_driver, form, calculation, *, expected_metadata, guard=False):
    _patched(
        state, app_id, form.unique_id, _source(form.xmlns, calculation, guard=guard), "case type calculation",
    )
    saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
    assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
    source = etree.fromstring(saved.stored_source.encode())
    block, = source.xpath("//*[local-name()='make_case']")
    assert block.get(f"{{{VELLUM}}}case_type") == expected_metadata
    bind, = source.xpath("//*[local-name()='bind' and @nodeset='/data/make_case/case/create/case_type']")
    assert bind.get("calculate") == calculation
    if guard:
        scalar_guard, = source.xpath("//*[local-name()='scalar_guard']")
        assert scalar_guard.get(f"{{{VELLUM}}}case_type") == ""
        guard_bind, = source.xpath(
            "//*[local-name()='bind' and @nodeset='/data/scalar_guard/case/update/case_type']"
        )
        assert guard_bind.get("calculate") == "current()/../../../../make_case/case/create/case_type"
    return source


def _built_archive(state, app_id, record, directory):
    built = compare.build(state, app_id, record)
    assert not built.errors, built.errors
    return arrange(built.files, directory)


def _observe(
    state, core_runner, app, form, answer, *,
    guard=False, retype=False, inline_retype=False, writes_total=False, writes_status=False,
    closes=False, links=False, expected_id=None, existing_id=False, links_answer=False, literal_retype=False,
    padded_link=False, padded_target=False, keep_link_label=False, later_close=False, later_write=False, later_link=False, later_rename=False,
    on_device=(),
):
    from proof.hq.test_case_processing import _case, _submission

    table = load_answer_table()
    table["novaKinds"]["type-selection"] = [answer]
    questions = {"/data/selection": "type-selection"}
    if writes_total:
        table["novaKinds"]["visit-total"] = ["21"]
        questions["/data/total"] = "visit-total"
    if writes_status:
        table["novaKinds"]["visit-status"] = ["1"]
        questions["/data/status_choice"] = "visit-status"
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    seed_blocks = []
    if existing_id:
        score = "blue" if answer == "field" else "007"
        existing = _case(expected_id, "<create><case_type>household</case_type><case_name>Previous visit</case_name>"
                         f"<owner_id>test_uuid</owner_id></create><update><older_value>007</older_value><retained_score>{score}</retained_score></update>",
                         date_modified="2014-08-04T21:09:07.000000Z")
        restore.append(etree.fromstring(existing.encode()))
        seed_blocks.append(existing)
    if links_answer:
        table["novaKinds"]["existing-link-answer"] = ["  case_one  " if padded_link else "case_one"]
        questions["/data/existing_link"] = "existing-link-answer"
        linked_case = restore.find(f"{{{CASE}}}case")
        linked_case.find(f"{{{CASE}}}create/{{{CASE}}}case_type").text = "test_case" if answer == "house" else "outreach"
        seed_blocks.append(etree.tostring(linked_case, encoding="unicode"))
        if padded_target:
            exact = etree.fromstring(etree.tostring(linked_case))
            exact.set("case_id", "  case_one  ")
            exact.find(f"{{{CASE}}}create/{{{CASE}}}case_name").text = "Case with spaces in its ID"
            restore.append(exact)
            seed_blocks.append(etree.tostring(exact, encoding="unicode"))
    trace = core_runner.session(
        app,
        restore=etree.tostring(restore),
        answer_table=table,
        question_kinds=questions,
    )
    candidates = [(run, step) for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
    submitted = [(run, step) for run, step in candidates if run["end"] == "submitted"]
    if len(submitted) != 1:
        from proof.editors.conftest import write_evidence

        write_evidence(f"case-type-calculation-worker-failure-{answer.strip()}", trace)
        pytest.fail(str([(run["end"], step.get("processing"), step.get("error")) for run, step in candidates]))
    (run, step), = submitted
    blocks = list(etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case"))
    linked_parent = blocks.pop(0).get("case_id") if links else None
    case, *following = blocks
    if links:
        linking = following[-1] if later_link else case
        index, = linking.findall(f"{{{CASE}}}index/{{{CASE}}}linked_parent")
        assert linking.get("case_id") == case.get("case_id")
        assert linked_parent and index.text == linked_parent and index.get("case_type") == "household"
        if later_link:
            assert linking.find(f"{{{CASE}}}update") is None
    if guard or retype:
        update, = following
        assert update.get("case_id") == case.get("case_id")
        written_type = update.findtext(f"{{{CASE}}}update/{{{CASE}}}case_type")
        if retype:
            assert case.findtext(f"{{{CASE}}}create/{{{CASE}}}case_type") == "visit"
        else:
            assert written_type == case.findtext(f"{{{CASE}}}create/{{{CASE}}}case_type")
    else:
        assert len(following) == int(later_close) + int(later_write) + int(later_link) + int(later_rename)
        if later_close:
            close = following[0]
            assert close.get("case_id") == case.get("case_id")
            assert close.find(f"{{{CASE}}}close") is not None
            assert close.find(f"{{{CASE}}}update") is None
        if later_write:
            update = following[-1]
            assert update.get("case_id") == case.get("case_id")
            assert update.findtext(f"{{{CASE}}}update/{{{CASE}}}visit_total") == "42"
        if later_rename:
            rename = following[-1]
            assert rename.get("case_id") == case.get("case_id")
            assert rename.findtext(f"{{{CASE}}}update/{{{CASE}}}case_name") == "  Reviewed visit  "
            assert rename.find(f"{{{CASE}}}update/{{{CASE}}}case_type") is None
        if inline_retype:
            assert case.findtext(f"{{{CASE}}}create/{{{CASE}}}case_type") == ("household" if literal_retype else f"initial_{answer}")
        type_action = "update" if inline_retype else "create"
        written_type = case.findtext(f"{{{CASE}}}{type_action}/{{{CASE}}}case_type")
    case_id = case.attrib["case_id"]
    device, = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{case_id}']")
    submission, generated = unmarked_submission(run)
    existing_cases = []
    if seed_blocks:
        seed = operations.process_case_blocks(state, _submission(*seed_blocks))
        assert seed.refusal is None
        existing_cases = [entry.case for entry in seed.touched.values()]
    result = operations.process_case_blocks(state, submission, cases=existing_cases)
    if padded_link:
        index, = case.findall(f"{{{CASE}}}index/{{{CASE}}}chosen_record")
        assert index.text == "  case_one  "
        assert device.findtext("index/chosen_record") == "case_one"
    if padded_link and not padded_target:
        assert result.refusal is not None and result.refusal.__class__.__name__ == "InvalidCaseIndex"
        assert "references non-existent case '  case_one  '" in str(result.refusal)
        return {"wire": index.text, "device": "case_one", "server": str(result.refusal)}
    assert result.refusal is None
    server = result.touched[generated.get(case_id, case_id)].case
    # Each property named is stored alike on the device and on HQ's server.
    for key in on_device:
        assert device.findtext(key) == server.case_json[key], (key, device.findtext(key), server.case_json.get(key))
    if expected_id is not None:
        assert case_id == device.get("case_id") == server.case_id == expected_id
    if existing_id:
        assert server.case_json["older_value"] == "007"
        assert device.findtext("older_value") == "007"
        assert server.case_json["retained_score"] == device.findtext("retained_score") == score
    if closes:
        assert case.find(f"{{{CASE}}}close") is not None
    if closes or later_close:
        assert device.get("status") == "closed" and server.closed
    if later_rename:
        assert device.findtext("{*}case_name") == "Reviewed visit"
        assert server.name == "  Reviewed visit  "
    if later_write:
        assert device.findtext("visit_total") == server.case_json["visit_total"] == "42"
    if linked_parent is not None:
        assert {(index.identifier, index.referenced_type, index.referenced_id) for index in server.indices} == {
            ("linked_parent", "household", generated.get(linked_parent, linked_parent)),
        }
        parent = result.touched[generated.get(linked_parent, linked_parent)].case
        assert parent.name == "Earlier household"
        parent_type = "outreach" if keep_link_label and answer == "field" else "household"
        assert parent.type == parent_type
        [device_parent] = etree.fromstring(step["caseDb"].encode()).xpath(
            "case[@case_id=$id]", id=linked_parent,
        )
        assert device_parent.get("case_type") == parent_type
    if links_answer:
        index, = case.findall(f"{{{CASE}}}index/{{{CASE}}}chosen_record")
        assert index.text.strip() == "case_one"
        assert {(link.identifier, link.referenced_type, link.referenced_id) for link in server.indices} == {
            ("chosen_record", "test_case", "  case_one  " if padded_target else "case_one"),
        }
    return (
        written_type,
        device.get("case_type"),
        server.type,
        server.name,
        server.owner_id,
        server.closed,
        server.case_json,
    )


def test_computed_create_case_type_survives_editing_and_reaches_both_case_stores(
    hq, core_runner, editor_driver, tmp_path
):
    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _saved_form(state, app_id, editor_driver, form, TYPE, expected_metadata="")

        archive = _built_archive(state, app_id, record, tmp_path)
        with admitted(core_runner, archive) as admission:
            assert admission["admitted"], admission["problems"]
            for answer, expected in (("house", "household"), ("visit", "visit"), ("reserved", "commcare-user")):
                observed = _observe(state, core_runner, admission["app"], form, answer)
                assert observed[:3] == (expected,) * 3


def test_literal_concat_and_literal_write_the_same_case_but_report_different_type_metadata(
    hq, core_runner, editor_driver, tmp_path
):
    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        written = []
        catalog_keys = []
        for label, calculation, metadata in (
            ("calculated", "concat('house', 'hold')", ""),
            ("literal", "'household'", "household"),
        ):
            _saved_form(state, app_id, editor_driver, form, calculation, expected_metadata=metadata)
            held = operations.held_app(state, app_id).get_form(form.unique_id)
            catalog_keys.append(set(held.get_save_to_case_updates()))
            archive = _built_archive(state, app_id, record, tmp_path / label)
            with admitted(core_runner, archive) as admission:
                assert admission["admitted"], admission["problems"]
                written.append(_observe(state, core_runner, admission["app"], form, "visit"))

    assert written[0] == written[1]
    assert written[0][:3] == ("household",) * 3
    assert catalog_keys == [{""}, {"household"}]


def _publish_one_form_app(state):
    import json
    from proof.editors.conftest import HQ_TEST_DATA
    from proof.hq.conftest import nova_shaped_upload

    source = json.loads((HQ_TEST_DATA / TWO_LANGUAGE_APP).read_text())
    source["modules"] = source["modules"][:1]
    source["modules"][0]["forms"] = source["modules"][0]["forms"][:1]
    app_id, _ = operations.publish(state, [nova_shaped_upload(source, "Case write combinations")])
    operations.held_app(state, app_id).ensure_module_unique_ids(should_save=True)
    return app_id


def test_first_saved_quoted_type_can_be_published_and_reopened(
    hq, core_runner, editor_driver, tmp_path,
):
    from dataclasses import replace
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_questions import BASE

    config = replace(CONFIGURATION, flags=BASE.configuration.flags)
    base = replace(BASE, configuration=config, declaration=None)
    expression = "'household'"
    with hq_check(config) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        calculated = _source(form.xmlns, "concat('house', 'hold')").replace(
            'vellum:case_type="visit"', 'vellum:case_type=""',
        )
        _patched(state, app_id, form.unique_id, calculated, "start with a case type expression")
        first_save = vellum.fresh_open_and_save(
            editor_driver, state, app_id, form.unique_id,
            edit={"way": "builder-model", "path": "/data/make_case",
                  "property": "caseTypeXPath", "value": expression},
        )
        assert first_save.loaded and first_save.saved and first_save.stored_source, first_save
        tree = etree.fromstring(first_save.stored_source.encode())
        [held] = tree.xpath("//*[local-name()='make_case']")
        assert held.get(f"{{{VELLUM}}}case_type") == ""
        assert tree.xpath("//*[local-name()='bind' and @nodeset='/data/make_case/case/create/case_type']/@calculate") == [
            expression,
        ]

        def checked(stage):
            current = operations.held_app(state, app_id).get_form(form.unique_id)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                assert _observe(state, core_runner, admission["app"], current, "visit")[:3] == ("household",) * 3

        original = operations.held_app(state, app_id).get_form(form.unique_id)
        assert set(original.get_save_to_case_updates()) == {""}
        checked("first-save")
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        review = republish_linked_form(author, base, app_id, 0, 0, "/data/selection", "first-quoted-type")
        reopened = operations.held_app(state, app_id).get_form(form.unique_id)
        assert set(reopened.get_save_to_case_updates()) == {"household"}
        checked("reopened")
        review()


def test_raw_create_name_and_rename_keep_their_placement_beside_a_link(
    hq, core_runner, editor_driver, tmp_path,
):
    from copy import deepcopy
    from dataclasses import replace
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_questions import BASE

    config = replace(CONFIGURATION, flags=BASE.configuration.flags)
    base = replace(BASE, configuration=config, declaration=None)
    with hq_check(config) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = etree.fromstring(_source(form.xmlns, "'visit'").encode())
        [model] = source.xpath("//*[local-name()='model']")
        [data] = model.xpath("./*[local-name()='instance']/*")
        [child] = data.xpath("./*[local-name()='make_case']")
        parent = deepcopy(child)
        parent.tag = f"{{{form.xmlns}}}open_household"
        parent.set(f"{{{VELLUM}}}case_type", "household")
        child.addprevious(parent)
        for node in list(model):
            if not any(value.startswith("/data/make_case/") for value in node.attrib.values()):
                continue
            parent_node = deepcopy(node)
            for name, value in node.attrib.items():
                parent_node.set(name, value.replace("/data/make_case/", "/data/open_household/"))
            if parent_node.get("nodeset", "").endswith("/case_type"):
                parent_node.set("calculate", "'household'")
            node.addprevious(parent_node)

        [case] = child
        changes = etree.SubElement(case, f"{{{CASE}}}update")
        etree.SubElement(changes, f"{{{CASE}}}case_name")
        index = etree.SubElement(case, f"{{{CASE}}}index")
        etree.SubElement(index, f"{{{CASE}}}parent", case_type="household", relationship="child")
        path = "/data/make_case/case"
        [initial_name] = model.xpath("./*[@nodeset=$path]", path=f"{path}/create/case_name")
        initial_name.set("calculate", "/data/selection")
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"{path}/update/case_name",
                         calculate="/data/nickname", relevant="/data/selection = 'Rename'")
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"{path}/index/parent",
                         calculate="/data/open_household/case/@case_id")
        data.insert(1, etree.Element(f"{{{form.xmlns}}}nickname"))
        [body] = source.xpath("//*[local-name()='body']")
        nickname = etree.SubElement(body, f"{{{XFORMS}}}input", ref="/data/nickname")
        etree.SubElement(nickname, f"{{{XFORMS}}}label").text = "Nickname"
        _patched(state, app_id, form.unique_id, etree.tostring(source, encoding="unicode"), "linked raw case names")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors

        def checked(stage):
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for original, alias, final in (("  North  ", "ignored", "  North  "),
                                               ("Rename", "  Clinic  ", "  Clinic  "), ("Rename", "", "")):
                    table = load_answer_table()
                    table["novaKinds"]["raw-name"] = [original]
                    table["novaKinds"]["new-name"] = [alias]
                    trace = core_runner.session(
                        admission["app"], restore=TEMPLATE_RESTORE.read_bytes(), answer_table=table,
                        question_kinds={"/data/selection": "raw-name", "/data/nickname": "new-name"},
                    )
                    [run] = [run for run in trace["runs"]
                             if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                    assert run["end"] == "submitted", run
                    submission, _ = unmarked_submission(run)
                    applied = operations.process_case_blocks(state, submission)
                    assert applied.refusal is None, applied.refusal
                    [child_record] = [one.case for one in applied.touched.values() if one.case.type == "visit"]
                    [parent_record] = [one.case for one in applied.touched.values() if one.case.type == "household"]
                    [link] = child_record.indices
                    assert (link.referenced_id, link.relationship) == (parent_record.case_id, "child")
                    assert child_record.name == final, (original, alias, child_record.name)
                    device_case = etree.fromstring(form_step(run)["caseDb"].encode()).xpath(
                        "./*[local-name()='case' and @case_type='visit']"
                    )
                    assert len(device_case) == 1, device_case
                    assert (device_case[0].findtext("{*}case_name") or "") == final.strip(" ")

        checked("original")
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        review = republish_linked_form(author, base, app_id, 0, 0, "/data/selection", "linked-raw-case-name")
        checked("reopened")
        review()


def test_a_regular_case_can_link_to_the_workers_record(hq, core_runner, editor_driver, tmp_path):
    from dataclasses import replace
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.editors.test_save_to_case_worker_condition import (
        CASE_MANAGEMENT, TARGET, WORKER, WORKER_CASE, _initial, _new_worker_survey,
    )
    from proof.hq.test_case_processing import _submission

    config = Configuration(privileges={"VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    with hq_check(config) as (state, record):
        author, app_id = _new_worker_survey(state, editor_driver, base)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _source(form.xmlns, "'visit'").replace(
            "</create>",
            '</create><index><worker_record case_type="commcare-user" relationship="child"/></index>',
            1,
        ).replace(
            '<bind nodeset="/data/selection"',
            '<instance src="jr://instance/casedb" id="casedb"/>'
            '<instance src="jr://instance/session" id="commcaresession"/>'
            '<bind nodeset="/data/selection"',
            1,
        ).replace(
            "</model>",
            '<bind nodeset="/data/make_case/case/index/worker_record" calculate="' + TARGET + '"/></model>',
            1,
        )
        _patched(state, app_id, form.unique_id, source, "link a visit to its worker record")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved

        def checked(stage):
            observations = []
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for held_worker in (False, True):
                    other_source = _initial().replace(WORKER_CASE, "unrelated-worker-record").replace(WORKER, "other-worker")
                    source_cases = [_initial(), other_source] if held_worker else [other_source]
                    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                    for item in source_cases:
                        restore.append(etree.fromstring(item.encode()))
                    seed = operations.process_case_blocks(state, _submission(*source_cases))
                    assert seed.refusal is None
                    trace = core_runner.session(admission["app"], restore=etree.tostring(restore))
                    [run] = [run for run in trace["runs"]
                             if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                    assert run["end"] == "submitted", run
                    submission, _ = unmarked_submission(run)
                    applied = operations.process_case_blocks(
                        state, submission, cases=[item.case for item in seed.touched.values()],
                    )
                    assert applied.refusal is None, applied.refusal
                    [visit] = [item.case for item in applied.touched.values() if item.case.type == "visit"]
                    assert WORKER_CASE not in applied.touched
                    [device] = etree.fromstring(form_step(run)["caseDb"].encode()).xpath("case[@case_type='visit']")
                    expected = WORKER_CASE if held_worker else ""
                    assert (device.findtext("index/worker_record") or "") == expected
                    assert [(index.referenced_type, index.referenced_id) for index in visit.indices] == (
                        [("commcare-user", expected)] if held_worker else []
                    )
                    observations.append({"workerPresent": held_worker, "device": expected,
                                         "submission": submission.decode()})
            write_evidence(f"regular-case-worker-link-{stage}", observations)

        checked("source")
        later_review = republish_linked_form(author, base, app_id, 0, 0, "/data/selection", "worker-case-link")
        checked("reopened")
        later_review()


def opened_date_source(xmlns):
    return _source(xmlns, "'visit'").replace(
        "</create>", "</create><update><date_opened/><note/></update><close/>", 1,
    ).replace(
        "</model>",
        '<bind nodeset="/data/make_case/case/update/date_opened" calculate="/data/selection"/>'
        '<bind nodeset="/data/make_case/case/update/note" calculate="&apos;Recorded date&apos;"/>'
        "</model>",
        1,
    )


def test_saved_opened_on_update_keeps_native_worker_and_server_date_rules(
    hq, core_runner, editor_driver, tmp_path,
):
    from dataclasses import replace
    from datetime import datetime, timezone
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_questions import BASE

    base = replace(BASE, configuration=CONFIGURATION, declaration=None)
    with hq_check(CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, opened_date_source(form.xmlns), "date opened beside a write and close")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
        assert "/data/make_case/case/update/date_opened" in saved.stored_source
        cases = [
            ("2024-02-29", "2024-02-29", datetime(2024, 2, 29, tzinfo=timezone.utc)),
            ("2024-2-9", "2024-02-09", datetime(2024, 2, 9, tzinfo=timezone.utc)),
            ("2024", None, datetime(2024, 1, 1, tzinfo=timezone.utc)),
            ("2024-02-30", None, None),
            ("2024-02-29T00:10:15+05:30", None, datetime(2024, 2, 28, 18, 40, 15, tzinfo=timezone.utc)),
            ("", None, None),
            ("invalid", None, None),
        ]
        def checked(stage):
            observations = []
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for value, worker_date, server_date in cases:
                    table = load_answer_table()
                    table["novaKinds"]["opened-date"] = [value]
                    trace = core_runner.session(
                        admission["app"], restore=TEMPLATE_RESTORE.read_bytes(), answer_table=table,
                        question_kinds={"/data/selection": "opened-date"},
                    )
                    [run] = [run for run in trace["runs"]
                             if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                    step = form_step(run)
                    observation = {"given": value, "end": run["end"], "worker": step}
                    observations.append(observation)
                    write_evidence(f"saved-date-opened-update-{stage}", observations)
                    submission, ids = unmarked_submission(run)
                    payload = etree.fromstring(step["submission"].encode())
                    [block] = payload.findall(f".//{{{CASE}}}case")
                    case_id = block.get("case_id")
                    assert (block.findtext(f"{{{CASE}}}update/{{{CASE}}}date_opened") or "") == value
                    applied = operations.process_case_blocks(state, submission)
                    observation["serverRefusal"] = str(applied.refusal) if applied.refusal else None
                    observation["serverDates"] = {key: case.case.opened_on for key, case in applied.touched.items()}
                    write_evidence(f"saved-date-opened-update-{stage}", observations)
                    if worker_date is None:
                        assert run["end"] == "end-of-form-navigation-failed", observation
                        assert step["error"]["class"] == "java.lang.NullPointerException"
                        assert "IAnswerData" in step["error"]["message"]
                    else:
                        assert run["end"] == "submitted", observation
                        [device] = etree.fromstring(step["caseDb"].encode()).xpath(
                            "case[@case_id=$id]", id=case_id,
                        )
                        assert device.findtext("date_opened") == worker_date
                        assert device.get("status") == "closed"
                    if server_date is not None:
                        assert applied.refusal is None
                        server = applied.touched[ids.get(case_id, case_id)].case
                        assert server.opened_on == server_date
                        assert server.closed and server.case_json["note"] == "Recorded date"
                    else:
                        assert applied.refusal is not None
                        assert "Field: opened_on" in str(applied.refusal)

        checked("source")
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/selection", "case-opened-date",
            capture_source=lambda bundle: write_evidence("signed-opened-date-hq-source", bundle),
        )
        checked("reopened")
        later_review()


@pytest.mark.parametrize("alias_first", [True, False], ids=["alias-first", "alias-last"])
def test_case_name_alias_is_a_server_rename_and_a_device_property(
    hq, core_runner, editor_driver, tmp_path, alias_first,
):
    from dataclasses import replace

    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_questions import BASE

    base = replace(BASE, configuration=CONFIGURATION, declaration=None)
    with hq_check(CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        leaves = "<name/><case_name/>" if alias_first else "<case_name/><name/>"
        source = _source(form.xmlns, "'visit'").replace(
            "</create>", f"</create><update>{leaves}</update><close/>", 1,
        ).replace(
            "</model>",
            '<bind nodeset="/data/make_case/case/update/name" calculate="/data/selection"/>'
            '<bind nodeset="/data/make_case/case/update/case_name" calculate="&apos;Device name&apos;"/>'
            "</model>",
            1,
        )
        _patched(state, app_id, form.unique_id, source, "both case name spellings")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
        def checked(stage):
            rows = []
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                for entered in ("  Server name  ", ""):
                    table = load_answer_table()
                    table["novaKinds"]["case-name-alias"] = [entered]
                    trace = core_runner.session(
                        admission["app"], restore=TEMPLATE_RESTORE.read_bytes(), answer_table=table,
                        question_kinds={"/data/selection": "case-name-alias"},
                    )
                    [run] = [run for run in trace["runs"]
                             if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                    assert run["end"] == "submitted", run
                    step = form_step(run)
                    [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_type='visit']")
                    submission, _ = unmarked_submission(run)
                    applied = operations.process_case_blocks(state, submission)
                    assert applied.refusal is None, applied.refusal
                    [case] = [item.case for item in applied.touched.values()]
                    rows.append({"entered": entered, "submission": submission.decode(), "deviceName": device.findtext("case_name"),
                                 "deviceAlias": device.findtext("name"), "serverName": case.name})
                    assert device.findtext("case_name") == "Device name"
                    assert (device.findtext("name") or "") == entered.strip()
                    assert case.name == entered
                    assert "name" not in case.case_json
                    assert case.closed and device.get("status") == "closed"
            write_evidence(f"case-name-alias-{stage}-{alias_first}", rows)

        checked("source")
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/selection", "case-name-alias",
            capture_source=lambda bundle: write_evidence("signed-case-name-alias-source", bundle),
        )
        checked("reopened")
        later_review()


@pytest.mark.parametrize("round_trip", [False, True], ids=["colliding-system-leaves", "custom-properties"])
def test_saved_case_keys_can_hold_properties_beside_case_metadata(
    hq, core_runner, editor_driver, tmp_path, round_trip,
):
    from dataclasses import replace
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_questions import BASE

    custom = (
        "actions", "case_type_id", "closed", "closed_by", "closed_on", "commtrack",
        "computed_", "computed_modified_on_", "create", "date", "doc_type", "domain",
        "index", "indices", "initial_processing_complete", "modified_by", "modified_on",
        "opened_by", "opened_on", "owner-id", "parent", "referrals", "server_modified_on",
        "server_opened_on", "type", "userid", "version", "xform_id", "xform_ids",
    )
    custom += ("last_modified", "status")
    receiver_only_metadata = ("user_id",)
    receiver_drops = ("case_id", "date_modified")
    keys = (*custom, *receiver_only_metadata, *receiver_drops)
    values = {key: f"saved-{key}" for key in keys}
    base = replace(BASE, configuration=CONFIGURATION, declaration=None)
    with hq_check(CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        update = "".join(f"<{key}/>" for key in keys)
        binds = "".join(
            f'<bind nodeset="/data/make_case/case/update/{key}" calculate="&apos;{value}&apos;"/>'
            for key, value in values.items()
        )
        source = _source(form.xmlns, "'visit'").replace(
            "</create>", f"</create><update>{update}</update>", 1,
        ).replace("</model>", binds + "</model>", 1)
        _patched(state, app_id, form.unique_id, source, "property keys beside native case metadata")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
        [block] = etree.fromstring(saved.stored_source.encode()).xpath(
            "//*[local-name()='make_case']/*[local-name()='case']",
        )
        assert block.find("{*}update/{*}index") is not None
        [empty_index] = block.findall("{*}index")
        assert len(empty_index) == 0
        def checked(stage):
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                trace = core_runner.session(
                    admission["app"], restore=TEMPLATE_RESTORE.read_bytes(), answer_table=load_answer_table(),
                )
            [run] = [run for run in trace["runs"]
                     if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
            assert run["end"] == "submitted", run
            step = form_step(run)
            [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_type='visit']")
            submission, _ = unmarked_submission(run)
            applied = operations.process_case_blocks(state, submission)
            observed = {"device": etree.tostring(device, encoding="unicode"), "submitted": submission.decode(),
                        "serverError": str(applied.refusal) if applied.refusal else None}
            label = f"saved-case-keys-beside-metadata-{round_trip}-{stage}"
            write_evidence(label, observed)
            assert applied.refusal is None, observed
            [case] = [item.case for item in applied.touched.values()]
            from casexml.apps.case.xml.generator import get_generator
            from casexml.apps.case.xml import V2

            restore_update = etree.Element("update")
            get_generator(V2, case).add_custom_properties(restore_update)
            assert restore_update.findtext("status") == values["status"]
            assert restore_update.findtext("last_modified") == values["last_modified"]
            observed["restoredProperties"] = etree.tostring(restore_update, encoding="unicode")
            observed.update({"properties": case.case_json, "caseId": case.case_id, "owner": case.owner_id,
                             "modifiedBy": case.modified_by, "closed": case.closed, "type": case.type})
            write_evidence(label, observed)
            assert case.case_json == {key: values[key] for key in custom}
            assert case.type == device.get("case_type") == "visit"
            assert case.closed is False and device.get("status") == "open"
            assert case.owner_id != values["userid"] and device.get("owner_id") == values["userid"]
            assert case.modified_by != values.get("user_id")
            for key in keys:
                if key != "last_modified":
                    assert device.findtext(key) == values[key], observed

        checked("source")
        if round_trip:
            author = Authoring(state, {}, base.id, editor_driver, state.operation)
            later_review = republish_linked_form(
                author, base, app_id, 0, 0, "/data/selection", "case-custom-saved-properties",
                capture_source=lambda bundle: write_evidence("signed-case-custom-saved-properties", bundle),
            )
            checked("reopened")
            later_review()


def test_a_following_guard_keeps_the_resolved_create_type_on_device_and_hq(
    hq, core_runner, editor_driver, tmp_path
):
    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _saved_form(
            state, app_id, editor_driver, form,
            "if(/data/selection = 'house', 'household', 'visit')",
            expected_metadata="", guard=True,
        )
        held = operations.held_app(state, app_id).get_form(form.unique_id)
        assert set(held.get_save_to_case_updates()) == {""}
        archive = _built_archive(state, app_id, record, tmp_path)
        with admitted(core_runner, archive) as admission:
            assert admission["admitted"], admission["problems"]
            for answer, expected in (("house", "household"), ("visit", "visit")):
                observed = _observe(state, core_runner, admission["app"], form, answer, guard=True)
                assert observed[:3] == (expected,) * 3


@pytest.mark.parametrize("later", [False, True], ids=["create", "later-rename"])
def test_saved_lookup_belongs_to_the_type_written_by_the_text_guard(hq, core_runner, editor_driver, tmp_path, later):
    """The new case keeps its selected patient when a text guard changes its type, even after a separate rename."""
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from proof.editors import test_retained_case_links as links
    from proof.editors.conftest import write_evidence
    from proof.editors.test_remaining_save_to_case import _survey_run
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.test_case_processing import _case, _create, _submission
    from proof.matrix import ops, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_expressions import declare_instances

    def questions(name):
        form = XFormBuilder(name)
        form.new_question("patient_id", "Patient ID")
        declare_instances(form, (("casedb", "jr://instance/casedb"),))
        return form.tostring(xml_declaration=True).decode()

    lookup = "instance('casedb')/casedb/case[@case_id = /data/patient_id and @case_type = 'patient']/@case_id"
    photo = "current()/../../../photo/case"
    valid = " and ".join(
        f"string-length({photo}/create/{leaf}) > 0 and string-length({photo}/create/{leaf}) <= 255"
        for leaf in ("case_name", "owner_id")
    )
    first_type = "photo" if later else "archive"
    witness = "lookup-later-text-guard" if later else "lookup-text-guard"
    actions = [
        {"type": "SaveToCase", "id": "photo", "properties": {
            "useCreate": True, "case_type": "photo", "case_id": "uuid()", "user_id": "/data/meta/userID",
            "caseName": "/data/patient_id", "ownerId": "/data/meta/userID", "useIndex": True,
            "indexProperty": {"selected": {"case_type": "patient", "relationship": "child", "calculate": lookup}},
        }},
        {"type": "SaveToCase", "id": "nova_guard_photo_text", "properties": {
            "useUpdate": True, "case_type": "photo", "user_id": "/data/meta/userID",
            "case_id": f"if({valid}, {photo}/@case_id, '')",
            "updateProperty": {"case_type": {"calculate": f"'{first_type}'"}},
        }},
    ]
    expected_blocks = [("photo", "photo"), ("nova_guard_photo_text", "photo")]
    if later:
        # The editor calls the case an archive, but it is still a photo. Only
        # the rename's guard writes archive. Neither later block writes a link.
        rename = "current()/../../../rename/case"
        length = f"string-length({rename}/update/case_name)"
        actions.extend([
            {"type": "SaveToCase", "id": "rename", "properties": {
                "useUpdate": True, "case_type": "archive", "user_id": "/data/meta/userID",
                "case_id": f"{photo}/@case_id",
                "updateProperty": {"case_name": {"calculate": "'Reviewed photo'"}},
            }},
            {"type": "SaveToCase", "id": "nova_guard_rename_text", "properties": {
                "useUpdate": True, "case_type": "photo", "user_id": "/data/meta/userID",
                "case_id": f"if({length} > 0 and {length} <= 255, {rename}/@case_id, '')",
                "updateProperty": {"case_type": {"calculate": "'archive'"}},
            }},
        ])
        expected_blocks.extend([("rename", "archive"), ("nova_guard_rename_text", "photo")])
    patient = "patient-one"
    seed = _case(patient, _create("patient", "Selected patient"))
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    restore.append(etree.fromstring(seed.encode()))
    expected = [("selected", "patient", "child", patient)]
    relation = {"identifier": "selected", "targetType": "patient", "relationship": "child"}
    with hq_check(links.CONFIGURATION) as (state, record):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Photos")
        ops.upload_form_source(author, app_id, 0, 0, questions, "patient-question")
        made = ops.builder_save(author, app_id, 0, 0, edit={"way": "add-questions", "questions": actions})
        assert made.loaded and made.saved and not made.page_errors and not made.question_errors(), made
        original = operations.held_app(state, app_id).get_module(0).get_form(0)
        capture = links._source_reader(author, app_id)

        def observe(stage, label):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, original.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            source = etree.fromstring(saved.stored_source.encode())
            assert label in source.xpath("//*[local-name()='value']/text()")
            blocks = [row for row in source.iter() if row.get(f"{{{VELLUM}}}role") == "SaveToCase"]
            assert [(etree.QName(row).localname, row.get(f"{{{VELLUM}}}case_type")) for row in blocks] == expected_blocks
            held = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (held.unique_id, held.xmlns) == (original.unique_id, original.xmlns)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                run = _survey_run(core_runner, opened["app"], held, {"/data/patient_id": patient},
                                  restore=etree.tostring(restore))
            assert run["end"] == "submitted", run
            step = form_step(run)
            created, guard, *following = etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case")
            key = created.get("case_id")
            assert guard.get("case_id") == key
            assert created.findtext("{*}create/{*}case_type") == "photo"
            assert links._xml_links(created.find("{*}index")) == expected
            assert guard.findtext("{*}update/{*}case_type") == first_type
            if later:
                renamed, final = following
                assert renamed.get("case_id") == final.get("case_id") == key
                assert renamed.findtext("{*}update/{*}case_name") == "Reviewed photo"
                assert renamed.find("{*}update/{*}case_type") is None
                assert final.findtext("{*}update/{*}case_type") == "archive"
                assert all(block.find("{*}index") is None for block in following)
            else:
                assert not following
            [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$key]", key=key)
            before = operations.process_case_blocks(state, _submission(seed))
            assert before.refusal is None, before.refusal
            submission, generated = unmarked_submission(run)
            result = operations.process_case_blocks(state, submission, cases=[before.touched[patient].case])
            assert result.refusal is None, result.refusal
            server = result.touched[generated.get(key, key)].case
            assert server.type == device.get("case_type") == "archive"
            assert server.name == device.findtext("case_name") == ("Reviewed photo" if later else patient)
            assert links._xml_links(device.find("index")) == links._server_links(server) == expected
            write_evidence(f"{witness}-{stage}", {
                "source": saved.stored_source, "worker": step, "hqType": server.type,
                "hqName": server.name, "links": links._server_links(server),
            })

        def read(stage, **extra):
            source = capture()
            [reading] = retain.run_bundle([{
                "id": f"{witness}-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}], **extra,
            }])
            assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
            links._assert_link_claims(source, reading, "photo", "selected")
            doc = reading["held"][0]["found"]
            [form] = doc["forms"].values()
            operation, *following = form["caseOperations"]
            assert (operation["action"], operation["caseType"]) == ("create", "photo")
            if later:
                assert "fixedRetypeGuardType" not in operation["placement"]
                [update] = following
                assert (update["action"], update["caseType"]) == ("update", "photo")
                assert update["target"] == {"kind": "op", "opUuid": operation["uuid"]}
                assert update["placement"]["editorCaseType"] == "archive"
                assert update["placement"]["fixedRetypeGuardType"] == "archive"
                assert update["rename"] and not update.get("links")
            else:
                assert not following
                assert operation["placement"]["fixedRetypeGuardType"] == "archive"
            [link] = operation["links"]
            assert link["target"]["kind"] == "expression"
            assert link["nativeIndex"] == "lookup" and {k: link[k] for k in relation} == relation
            catalog = {row["name"]: row.get("relations", []) for row in doc["caseTypes"]}
            assert catalog["archive"] == [relation] and not catalog["photo"], catalog
            if "emitApplication" in extra:
                application = reading["application"]
                with author.step(f"publish-{witness}-{stage}"):
                    upload = nova_shaped_upload(application, application["name"], app_id=app_id)
                    reply = operations.apply_upload(state, upload)
                assert reply.status == 200 and reply.response["success"], reply
            return doc

        target = {"appId": app_id, "domain": state.domain}
        observe("authored", "Patient ID")
        adopted = read("adopt", emitApplication=target)
        observe("published", "Patient ID")
        [field] = [row for row in adopted["fields"].values() if row["id"] == "patient_id"]
        edited = "Patient ID for this photo"
        read("republish", emitApplication={**target, "mutations": [{
            "kind": "updateField", "uuid": field["uuid"], "targetKind": "text",
            "patch": {"label": {"parts": [{"kind": "text", "text": edited}]}},
        }]})
        observe("edited", edited)
        read("edited")


@pytest.mark.parametrize("prefix", ["", "Mrs "], ids=["answer-only", "literal-prefix"])
def test_bare_create_name_and_guard_match_the_native_case_writes(
    hq, core_runner, editor_driver, tmp_path, prefix,
):
    """Observe the text on the wire and in both native case stores."""
    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = _source(form.xmlns, "'visit'", guard=True)
        expression = f"concat('{prefix}', /data/selection)" if prefix else "/data/selection"
        source = source.replace(
            'calculate="\'Case from calculation\'"', f'calculate="{expression}"',
        ).replace(
            'calculate="current()/../../../make_case/case/@case_id"',
            'calculate="if(string-length(current()/../../../make_case/case/create/case_name) &gt; 0 '
            'and string-length(current()/../../../make_case/case/create/case_name) &lt;= 255, '
            "current()/../../../make_case/case/@case_id, '')\"",
        )
        _patched(state, app_id, form.unique_id, source, "bare create name")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
        opened = etree.fromstring(saved.stored_source.encode())
        name, = opened.xpath("//*[local-name()='bind' and @nodeset='/data/make_case/case/create/case_name']")
        assert name.get("calculate") == expression
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            outcomes = {}
            for answer in ("North", "  East  ", "\u00a0West\u00a0", "   ", " " + "N" * 254 + " "):
                table = load_answer_table()
                table["novaKinds"]["bare-case-name"] = [answer]
                trace = core_runner.session(
                    admission["app"],
                    restore=TEMPLATE_RESTORE.read_bytes(),
                    answer_table=table,
                    question_kinds={"/data/selection": "bare-case-name"},
                )
                (run, step), = (
                    (run, step) for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == form.xmlns
                )
                if run["end"] != "submitted":
                    outcomes[answer] = {"end": run["end"]}
                    continue
                source = etree.fromstring(step["submission"].encode())
                create = next(node for node in source.iter(f"{{{CASE}}}case") if node.find(f"{{{CASE}}}create") is not None)
                case_id = create.get("case_id")
                device, = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{case_id}']")
                submission, generated = unmarked_submission(run)
                result = operations.process_case_blocks(state, submission)
                outcomes[answer] = {
                    "wire": create.findtext(f"{{{CASE}}}create/{{{CASE}}}case_name"),
                    "device": device.findtext("{*}case_name"),
                    "refusal": str(result.refusal) if result.refusal else None,
                    "server": result.touched.get(generated.get(case_id, case_id)).case.name if result.refusal is None else None,
                }
            for answer in ("North", "  East  ", "\u00a0West\u00a0", "   "):
                submitted = prefix + answer
                assert outcomes[answer] == {
                    "wire": submitted, "device": submitted.strip(" "), "refusal": None, "server": submitted,
                }, outcomes
            assert outcomes[" " + "N" * 254 + " "] == {"end": "submission-refused"}, outcomes


HIDDEN_FLAG = "if(/data/weight = 1, 1, /data/weight = 2)"


def _numeric_writes(text_field, spelling):
    text = f"/data/{text_field}"
    converted = "../converted" if spelling == "relative" else "/data/make_case/case/update/converted"
    return {
        "head": f"/data/age + number({text})",
        "backwards": f"{text} - /data/age",
        "weighted": f"(/data/age - number({text})) * /data/weight",
        "ratio": "/data/age div /data/weight",
        "per_year": "12 div /data/age",
        "converted_year": "12 div number(/data/age)",
        "remainder": f"{text} mod /data/weight",
        "converted": f"number(../../../../{text_field})" if spelling == "relative" else f"number({text})",
        "converted_copy": "/data/make_case/case/update/converted",
        "repeated": "/data/make_case/case/update/converted * 1",
        "seen_repeated": "string(/data/make_case/case/update/repeated)",
        "fraction": "/data/make_case/case/update/converted div 1000000 div 1000000",
        "seen_fraction": "string(/data/make_case/case/update/fraction)",
        "bucket": (
            "if(/data/make_case/case/update/converted = 7, 'Seven', "
            "if(/data/make_case/case/update/converted = 1, 'One', 'Other'))"
        ),
        "copy_text": "string(/data/make_case/case/update/converted_copy)",
        "converted_text": "string(/data/make_case/case/update/converted)",
        "converted_label": "concat('ID-', /data/make_case/case/update/converted)",
        "chosen": f"if(/data/weight = 1, {converted}, {text})",
        "chosen_text": "string(/data/make_case/case/update/chosen)",
        "chosen_test": "cond(/data/make_case/case/update/chosen, 'Yes', 'No')",
        "flag_amount": "number(/data/age) - 10",
        "flag_copy": "/data/hidden_flag",
        "second_copy": "/data/make_case/case/update/flag_copy",
        "flag_text": "string(/data/make_case/case/update/second_copy)",
        "flag_match": (
            "if(/data/make_case/case/update/flag_amount = /data/make_case/case/update/second_copy, "
            "'same', 'different')"
        ),
        "flag_truth": "cond(/data/make_case/case/update/second_copy, 'Yes', 'No')",
        "adjustment": f"-number({text})",
        "held_total": f"{text} + number(/data/hidden_count)",
        "guarded": f"/data/weight + {text}",
        "note": "'Reviewed'",
    }


def _numeric_case_source(xmlns, spelling):
    source = etree.fromstring(_source(xmlns, "'visit'").replace("selection", "full_name").encode())
    [data] = source.xpath("//*[local-name()='instance']/*[local-name()='data']")
    [model] = source.xpath("//*[local-name()='model']")
    [body] = source.xpath("//*[local-name()='body']")
    for field, kind in (("age", "int"), ("weight", "double")):
        data.insert(-1, etree.Element(f"{{{xmlns}}}{field}"))
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"/data/{field}", type=f"xsd:{kind}")
        question = etree.SubElement(body, f"{{{XFORMS}}}input", ref=f"/data/{field}")
        etree.SubElement(question, f"{{{XFORMS}}}label").text = field.title()
    data.insert(-1, etree.Element(f"{{{xmlns}}}hidden_count"))
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/hidden_count",
                     type="xsd:int", calculate="/data/age + 2")
    data.insert(-1, etree.Element(f"{{{xmlns}}}hidden_flag"))
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/hidden_flag",
                     type="xsd:string", calculate=HIDDEN_FLAG)
    [case] = data.xpath("./*[local-name()='make_case']/*[local-name()='case']")
    update = etree.SubElement(case, f"{{{CASE}}}update")
    for key, calculation in _numeric_writes("full_name", spelling).items():
        etree.SubElement(update, f"{{{CASE}}}{key}")
        bind = etree.SubElement(model, f"{{{XFORMS}}}bind",
                                nodeset=f"/data/make_case/case/update/{key}", calculate=calculation)
        if key == "guarded":
            bind.set("relevant", "/data/full_name != ''")
    return etree.tostring(source, encoding="unicode")


def _check_numeric_case_writes(state, core_runner, app, form, text_field):
    from proof.editors.test_remaining_save_to_case import _survey_run

    # FunctionUtils.toNumeric rejects exponent text and tries a calendar day after a failed decimal.
    # Recalculate.wrapData leaves a NaN empty. Only a false relevance condition omits the leaf (None).
    # XFormAnswerDataSerializer writes LongData as an integer. XPathPathExpr.unpackValue returns a
    # Double for that same node, so FunctionUtils.toString can give the next write a different spelling.
    columns = ("head", "backwards", "weighted", "ratio", "remainder", "converted", "adjustment", "held_total", "guarded")
    # A Whole Number drops the sign of zero before division. A Decimal
    # retains it, as the two zero-weight examples below show.
    zero = _survey_run(core_runner, app, form, {
        "/data/age": "-0", "/data/weight": "1.0", f"/data/{text_field}": "7",
    })
    assert zero["end"] == "submitted", zero
    step = form_step(zero)
    root = etree.fromstring(step["submission"].encode())
    assert root.findtext("{*}age") == "0"
    [case] = root.findall(f"{{*}}make_case/{{{CASE}}}case")
    [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=case.get("case_id"))
    submission, generated = unmarked_submission(zero)
    processed = operations.process_case_blocks(state, submission)
    assert processed.refusal is None, processed.refusal
    key = case.get("case_id")
    server = processed.touched[generated.get(key, key)].case
    for name in ("per_year", "converted_year"):
        assert case.findtext(f"{{{CASE}}}update/{{{CASE}}}{name}") == "Infinity"
        assert device.findtext(name) == server.case_json[name] == "Infinity"
    for text, weight, values, converted_text in (
        ("0", "1.0", ("12", "-12", "12", "12", "0", "0", "0", "14", "1"), "0"),
        ("0", "2.0", ("12", "-12", "24", "6", "0", "0", "0", "14", "2"), "0"),
        ("7", "2.5", ("19", "-5", "12.5", "4.8", "2", "7", "-7", "21", "9.5"), "7"),
        ("3.5", "2.5", ("15.5", "-8.5", "21.25", "4.8", "1", "3.5", "-3.5", "17.5", "6"), "3.5"),
        ("-3.5", "2.5", ("8.5", "-15.5", "38.75", "4.8", "-1", "-3.5", "3.5", "10.5", "-1"), "-3.5"),
        ("12.0000000005", "1.0", ("24", "0", "0", "12", "0", "12", "-12", "26", "13"), "12"),
        ("3000000000", "1.0", (
            "3000000012", "2999999988", "-2999999988", "12", "0", "3000000000", "-3000000000",
            "3000000014", "3000000001",
        ), "3.0E9"),
        ("3000000000", "2.0", (
            "3000000012", "2999999988", "-5999999976", "6", "0", "3000000000", "-3000000000",
            "3000000014", "3000000002",
        ), "3.0E9"),
        ("1970-01-02", "2.5", ("13", "-11", "27.5", "4.8", "1", "1", "-1", "15", "3.5"), "1"),
        ("1e2", "2.5", ("", "", "", "4.8", "", "", "", "", ""), ""),
        ("Alice", "2.5", ("", "", "", "4.8", "", "", "", "", ""), ""),
        ("", "2.5", ("", "", "", "4.8", "", "", "", "", None), ""),
        ("7", "", ("19", "-5", "", "", "", "7", "-7", "21", ""), "7"),
        ("007", "0.0", ("19", "-5", "0", "Infinity", "", "7", "-7", "21", "7"), "7"),
        ("007", "-0.0", ("19", "-5", "0", "-Infinity", "", "7", "-7", "21", "7"), "7"),
    ):
        answers = {"/data/age": "12", "/data/weight": weight, f"/data/{text_field}": text}
        run = _survey_run(core_runner, app, form, answers)
        assert run["end"] == "submitted", (answers, run)
        step = form_step(run)
        root = etree.fromstring(step["submission"].encode())
        assert [root.findtext(f"{{*}}{key}") for key in ("age", "weight", text_field)] == ["12", weight, text]
        assert root.findtext("{*}hidden_count") == "14"
        [case] = root.findall(f"{{*}}make_case/{{{CASE}}}case")
        case_id = case.attrib["case_id"]
        [update] = case.findall(f"{{{CASE}}}update")
        properties = dict(zip(columns, values, strict=True), converted_text=converted_text, note="Reviewed",
                          per_year="1", converted_year="1")
        properties["converted_copy"] = properties["converted"]
        # The product is wrapped again. A third calculation reads the wrapped number,
        # including the zero produced by a division within 1e-9 of a whole number.
        properties["repeated"] = properties["converted"]
        properties["seen_repeated"] = converted_text
        properties["fraction"] = "0.003" if text == "3000000000" else ("0" if converted_text else "")
        properties["seen_fraction"] = properties["fraction"]
        properties["bucket"] = {"7": "Seven", "1": "One"}.get(converted_text, "Other")
        properties["copy_text"] = converted_text
        properties["converted_label"] = "ID-" + converted_text
        # XPathIfFunc returns the selected node. Both branches can submit 3000000000 while a
        # subsequent string() reads 3.0E9 from the number and 3000000000 from the Text answer.
        properties["chosen"] = properties["converted"] if weight == "1.0" else text
        properties["chosen_text"] = converted_text if weight == "1.0" else text
        # A zero number and a Text answer of "0" have different truth values in cond().
        properties["chosen_test"] = "No" if not text or (text == "0" and weight == "1.0") else "Yes"
        # Recalculate.wrapData keeps BooleanData through both copies. XPathEqExpr compares
        # true() with the truth of 2, but numeric 1 with its magnitude. Both submit "1".
        # A false() that became the text "0" would take the wrong branch of cond().
        flag, spelling, match, truth = {
            "1.0": ("1", "1", "different", "Yes"),
            "2.0": ("1", "true", "same", "Yes"),
        }.get(weight, ("0", "false", "different", "No"))
        assert root.findtext("{*}hidden_flag") == flag, answers
        properties.update(
            flag_amount="2", flag_copy=flag, second_copy=flag,
            flag_text=spelling, flag_match=match, flag_truth=truth,
        )
        expected = {key: value for key, value in properties.items() if value is not None}
        assert sorted((leaf.tag, leaf.text or "") for leaf in update) == sorted(
            (f"{{{CASE}}}{key}", value) for key, value in expected.items()
        ), answers

        [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$id]", id=case_id)
        assert device.get("case_type") == "visit"
        assert {key: device.findtext(key) for key in properties} == properties, answers
        submission, generated = unmarked_submission(run)
        applied = operations.process_case_blocks(state, submission)
        assert applied.refusal is None, applied.refusal
        assert list(applied.touched) == [generated.get(case_id, case_id)]
        server = applied.touched[generated.get(case_id, case_id)].case
        assert server.type == "visit" and server.case_json == expected, (answers, server.case_json)


@pytest.mark.parametrize("spelling", ["absolute", "relative"])
def test_case_write_keeps_an_explicit_number_call_over_a_text_answer(
    hq, core_runner, editor_driver, tmp_path, spelling,
):
    """Keep number, text and Boolean results through case copies, publish and a Text question rename."""
    from corehq import privileges
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    base = registry.base("hq-case-management")
    with hq_check(CONFIGURATION) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Visit calculations")
        _pages.new_survey_module(author, app_id, name="Visits")
        menu = operations.held_app(state, app_id).get_module(0)
        form = menu.get_form(0)
        original = menu.unique_id, form.unique_id, form.xmlns
        _patched(state, app_id, form.unique_id, _numeric_case_source(form.xmlns, spelling), "numeric case writes")

        def check(stage, text_field):
            saved = ops.builder_save(author, app_id, 0, 0)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            current = operations.held_app(state, app_id).get_module(0)
            held = current.get_form(0)
            assert (current.unique_id, held.unique_id, held.xmlns) == original
            formulas = _numeric_writes(text_field, spelling)
            assert set(formulas) <= held.get_save_to_case_updates()["visit"]
            stored = etree.fromstring(saved.stored_source.encode())
            [hidden] = stored.xpath("//*[local-name()='bind' and @nodeset='/data/hidden_flag']")
            assert hidden.get("type") == "xsd:string" and hidden.get("calculate") == HIDDEN_FLAG, (stage, hidden.attrib)
            for key, calculation in formulas.items():
                path = f"/data/make_case/case/update/{key}"
                [bind] = stored.xpath("//*[local-name()='bind' and @nodeset=$path]", path=path)
                assert bind.get("type") is None and bind.get("calculate") == calculation, (stage, key, bind.attrib)
                condition = f"/data/{text_field} != ''" if key == "guarded" else None
                assert bind.get("relevant") == condition, (stage, key, bind.attrib)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                _check_numeric_case_writes(state, core_runner, admission["app"], held, text_field)

        check("hq-source", "full_name")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("numeric-case-reader"):
                credential = operations.seed_api_user(state, "numeric-case@example.invalid", edit_locations=True)

        def capture():
            with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(answers, project, media, base, claims="full")

        source = capture()
        target = {"appId": app_id, "domain": state.domain}
        request = {"mode": "first-read", "holds": [{"key": "app", "pointer": "", "value": None}]}
        [first] = retain.run_bundle([{
            **request, "id": "numeric-case-first", "input": source, "emitApplication": target,
        }])
        if first["kind"] != "read":
            raise AssertionError(first.get("findings"))
        assert first["firstPublish"][0] == "forms-and-settings-rewritten"
        assert first["firstPublishPlaces"][0] == {"id": "forms-and-settings-rewritten", "places": [""]}
        doc = {k: v for k, v in first["held"][0]["found"].items() if k not in {"fieldParent", "refIndex"}}
        [module_uuid] = doc["moduleOrder"]
        [form_uuid] = doc["formOrder"][module_uuid]
        [operation] = doc["forms"][form_uuid]["caseOperations"]
        writes = {row["property"]: row["value"] for row in operation["writes"]}
        [field] = [field for field in doc["fields"].values() if field["id"] == "full_name"]
        text_term = {"kind": "term", "term": {"kind": "field", "uuid": field["uuid"]}}
        [weight] = [item for item in doc["fields"].values() if item["id"] == "weight"]

        def case_property(name, path_spelling="absolute"):
            node = {
                "kind": "form-case-effect", "operation": operation["uuid"],
                "facet": {"role": "property", "name": name},
            }
            return {"kind": "term", "term": {"kind": "form-node", "spelling": path_spelling, "node": node}}

        converted_term = case_property("converted")
        assert writes["backwards"]["left"] == text_term
        assert writes["head"]["right"] == {"kind": "call", "fn": "number", "args": [text_term]}
        operand = ({"kind": "term", "term": {**text_term["term"], "spelling": "relative"}}
                   if spelling == "relative" else text_term)
        assert writes["converted"] == {"kind": "call", "fn": "number", "args": [operand]}
        assert writes["converted_copy"] == converted_term
        assert writes["repeated"]["left"] == converted_term
        assert writes["seen_repeated"] == {"kind": "call", "fn": "string", "args": [case_property("repeated")]}
        assert writes["seen_fraction"] == {"kind": "call", "fn": "string", "args": [case_property("fraction")]}
        assert writes["converted_text"] == {"kind": "call", "fn": "string", "args": [converted_term]}
        assert writes["converted_label"] == {
            "kind": "concat", "parts": [{"kind": "term", "term": {"kind": "literal", "value": "ID-"}}, converted_term],
        }
        assert writes["chosen"] == {
            "kind": "if",
            "cond": {
                "kind": "eq",
                "left": {"kind": "term", "term": {"kind": "field", "uuid": weight["uuid"]}},
                "right": {"kind": "term", "term": {"kind": "literal", "value": 1}},
            },
            "then": case_property("converted", spelling),
            "else": text_term,
        }
        assert writes["chosen_text"] == {"kind": "call", "fn": "string", "args": [case_property("chosen")]}
        assert writes["chosen_test"]["fn"] == "cond"
        assert writes["chosen_test"]["args"][0] == case_property("chosen")
        [flag] = [item for item in doc["fields"].values() if item["id"] == "hidden_flag"]
        assert flag["kind"] == "hidden" and flag["calculate"]["kind"] == "if"
        assert flag["calculate"]["then"] == {"kind": "term", "term": {"kind": "literal", "value": 1}}
        assert flag["calculate"]["else"]["kind"] == "eq"
        assert writes["flag_copy"] == {"kind": "term", "term": {"kind": "field", "uuid": flag["uuid"]}}
        assert writes["second_copy"] == case_property("flag_copy")
        second = case_property("second_copy")
        assert writes["flag_text"] == {"kind": "call", "fn": "string", "args": [second]}
        assert writes["flag_match"]["cond"] == {"kind": "eq", "left": case_property("flag_amount"), "right": second}
        assert writes["flag_truth"]["fn"] == "cond" and writes["flag_truth"]["args"][0] == second
        identity = [
            {"entityKind": "module", "novaEntityUuid": module_uuid, "uniqueId": menu.unique_id, "xmlns": None},
            {"entityKind": "form", "novaEntityUuid": form_uuid, "uniqueId": form.unique_id, "xmlns": form.xmlns},
        ]

        def publish_and_read(publication, stage):
            application = publication["application"]
            with author.step(stage):
                sent = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert sent.status == 200 and sent.response["success"], sent
            check(stage, field["id"])
            fresh = capture()
            [matched] = retain.run_bundle([{
                "id": f"{stage}-read-back", "mode": "read-back", "expected": doc, "canon": True,
                "input": {**fresh, "appId": doc["appId"], "identity": "match",
                          "document": {"doc": doc, "identity": identity}},
            }])
            assert matched["kind"] == "read" and matched["differences"] == [], matched
            return fresh

        published = publish_and_read(first, "numeric-case-unchanged")
        [edited] = retain.run_bundle([{
            **request, "id": "numeric-case-rename", "input": published,
            "emitApplication": {**target, "mutations": [{
                "kind": "updateField", "targetKind": "text", "uuid": field["uuid"], "patch": {"id": "score"},
            }]},
        }])
        assert edited["kind"] == "read", edited.get("findings")
        field["id"] = "score"
        publish_and_read(edited, "numeric-case-edited")


def test_hq_keeps_a_calculated_retype_and_preserves_the_previous_case_value(
    hq, core_runner, editor_driver, tmp_path,
):
    from proof.editors.conftest import write_evidence

    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        xform = etree.fromstring(_source(form.xmlns, "'visit'", guard=True).encode())
        create, = xform.xpath("//*[local-name()='make_case']/*[local-name()='case']")
        initial = etree.SubElement(create, f"{{{CASE}}}update")
        etree.SubElement(initial, f"{{{CASE}}}legacy_value")
        model, = xform.xpath("//*[local-name()='model']")
        etree.SubElement(model, f"{{{XFORMS}}}bind",
                         nodeset="/data/make_case/case/update/legacy_value", calculate="'007'")
        change, = xform.xpath("//*[local-name()='scalar_guard']")
        change.set(f"{{{VELLUM}}}case_type", "visit")
        bind, = model.xpath("*[@nodeset='/data/scalar_guard/case/update/case_type']")
        bind.set("calculate", "/data/selection")
        _patched(state, app_id, form.unique_id, etree.tostring(xform, encoding="unicode"), "calculated retype")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors
        opened = etree.fromstring(saved.stored_source.encode())
        assert opened.xpath(
            "//*[local-name()='scalar_guard']/@*[local-name()='case_type']"
        ) == ["visit"]
        assert opened.xpath(
            "//*[local-name()='bind' and @nodeset='/data/scalar_guard/case/update/case_type']/@calculate"
        ) == ["/data/selection"]
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            observed = []
            for answer in ("outreach-followup", "late_arrival"):
                table = load_answer_table()
                table["novaKinds"]["retype-answer"] = [answer]
                trace = core_runner.session(
                    admission["app"], restore=TEMPLATE_RESTORE.read_bytes(),
                    answer_table=table, question_kinds={"/data/selection": "retype-answer"},
                )
                (run, step), = (
                    (run, step) for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == form.xmlns and run["end"] == "submitted"
                )
                create, retype = etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case")
                case_id = create.get("case_id")
                assert case_id and retype.get("case_id") == case_id
                assert create.findtext(f"{{{CASE}}}create/{{{CASE}}}case_type") == "visit"
                assert retype.findtext(f"{{{CASE}}}update/{{{CASE}}}case_type") == answer
                (device,) = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{case_id}']")
                submission, generated = unmarked_submission(run)
                result = operations.process_case_blocks(state, submission)
                assert result.refusal is None
                server = result.touched[generated.get(case_id, case_id)].case
                assert device.get("case_type") == server.type == answer
                assert device.findtext("legacy_value") == server.case_json["legacy_value"] == "007"
                observed.append({"answer": answer, "type": server.type, "legacyValue": server.case_json["legacy_value"]})
            write_evidence("calculated-retype-keeps-the-case", observed)


@pytest.mark.parametrize("retyped", [True, False], ids=["retyped", "create-only"])
@pytest.mark.parametrize("formula", ["open", "bounded"])
def test_hq_applies_both_case_type_calculations_in_a_single_save_to_case_block(
    hq, core_runner, editor_driver, tmp_path, formula, retyped,
):
    """A create whose own type a calculation chooses, open (`concat`) or
    bounded to two named types (`if`, which is also how a create whose type a
    condition chooses is written), with or without a calculated type change
    in the same block, saves the text `'007'` the block writes as written on
    the device and on HQ's server, whatever type the case is left with."""
    from proof.editors.conftest import write_evidence

    calculation = {
        "open": "concat('new_', /data/selection)",
        "bounded": "if(/data/selection = 'outreach', 'outreach', 'facility')",
    }[formula]
    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = etree.fromstring(_source(form.xmlns, calculation).encode())
        case, = source.xpath("//*[local-name()='make_case']/*[local-name()='case']")
        update = etree.SubElement(case, f"{{{CASE}}}update")
        if retyped:
            etree.SubElement(update, f"{{{CASE}}}case_type")
        etree.SubElement(update, f"{{{CASE}}}old_code")
        model, = source.xpath("//*[local-name()='model']")
        type_path = "/data/make_case/case/update/case_type"
        if retyped:
            etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=type_path, calculate="/data/selection")
        etree.SubElement(model, f"{{{XFORMS}}}bind",
                         nodeset="/data/make_case/case/update/old_code", calculate="'007'")
        _patched(state, app_id, form.unique_id, etree.tostring(source, encoding="unicode"), "one block with two types")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        persisted = etree.fromstring(saved.stored_source.encode())
        assert persisted.xpath("//*[local-name()='bind' and @nodeset=$path]/@calculate", path=type_path) == (
            ["/data/selection"] if retyped else []
        )
        observations = []
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            for answer in ("outreach", "facility"):
                intermediate, device, stored, _, _, _, properties = _observe(
                    state, core_runner, admission["app"], form, answer, on_device=("old_code",),
                )
                created = f"new_{answer}" if formula == "open" else answer
                final = answer if retyped else created
                assert (intermediate, device, stored) == (created, final, final)
                assert properties["old_code"] == "007"
                observations.append({"createType": intermediate, "deviceType": device, "serverType": stored})
        write_evidence(f"two-type-calculations-in-one-case-block-{formula}-{'retyped' if retyped else 'create-only'}",
                       observations)


def test_worker_case_type_text_boundaries(hq, core_runner, editor_driver, tmp_path):
    from proof.editors.conftest import write_evidence

    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _saved_form(state, app_id, editor_driver, form, "/data/selection", expected_metadata="")
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            observed = []
            for value in ("x" * 255, "x" * 256, "  visit  ", "east region", "équipe", "   ", "", "20250102T030405Z"):
                table = load_answer_table()
                table["novaKinds"]["worker-type-boundary"] = [value]
                trace = core_runner.session(
                    admission["app"],
                    restore=TEMPLATE_RESTORE.read_bytes(),
                    answer_table=table,
                    question_kinds={"/data/selection": "worker-type-boundary"},
                )
                (run, step), = (
                    (run, step) for run in trace["runs"]
                    if (step := form_step(run)) and step.get("xmlns") == form.xmlns
                )
                effect = {"input": value, "end": run["end"], "deviceRefusal": run.get("refusal")}
                if run["end"] == "submitted":
                    submission, generated = unmarked_submission(run)
                    block, = etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case")
                    original_id = block.get("case_id")
                    (device,) = etree.fromstring(step["caseDb"].encode()).xpath(f"/*/case[@case_id='{original_id}']")
                    result = operations.process_case_blocks(state, submission)
                    effect.update({
                        "emitted": block.findtext(f"{{{CASE}}}create/{{{CASE}}}case_type"),
                        "deviceType": device.get("case_type"),
                        "receivedType": result.touched[generated.get(original_id, original_id)].case.type
                            if not result.refusal else None,
                        "hqRefusal": type(result.refusal).__name__ if result.refusal else None,
                    })
                observed.append(effect)
            write_evidence("computed-case-type-boundaries", observed)
            assert observed[0]["receivedType"] == observed[0]["deviceType"] == "x" * 255
            assert observed[1]["end"] != "submitted"
            for sample, emitted, on_device in zip(
                observed[2:-1],
                ("  visit  ", "east region", "équipe", "   ", ""),
                ("visit", "east region", "équipe", "", ""),
                strict=True,
            ):
                assert (sample["end"], sample["emitted"], sample["receivedType"], sample["deviceType"]) == (
                    "submitted", emitted, emitted, on_device,
                )
            sample = observed[-1]
            assert (sample["end"], sample["emitted"], sample["deviceType"], sample["receivedType"]) == (
                "submitted", "20250102T030405Z", "20250102T030405Z", "2025-01-02T03:04:05.000000Z",
            )


def test_case_index_keeps_its_raw_type_on_core_and_its_received_type_on_hq(hq, core_runner, editor_driver, tmp_path):
    from proof.editors.conftest import write_evidence
    from proof.hq.test_case_processing import _case, _submission

    device_type = "20250102T030405Z"
    received_type = "2025-01-02T03:04:05.000000Z"
    with hq_check(CONFIGURATION) as (state, record):
        app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        source = etree.fromstring(_source(form.xmlns, "'visit'").encode())
        case, = source.xpath("//*[local-name()='make_case']/*[local-name()='case']")
        model, = source.xpath("//*[local-name()='model']")
        index = etree.SubElement(case, f"{{{CASE}}}index")
        etree.SubElement(index, f"{{{CASE}}}parent", case_type=device_type, relationship="child")
        etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/make_case/case/index/parent",
                         calculate="'clinic-parent'")
        _patched(state, app_id, form.unique_id, etree.tostring(source, encoding="unicode"), "Index type spelling")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and saved.stored_source, saved
        held = etree.fromstring(saved.stored_source.encode())
        [saved_index] = held.xpath("//*[local-name()='index']/*[local-name()='parent']")
        assert saved_index.get("case_type") == device_type

        parent = _case("clinic-parent", f"<create><case_type>{device_type}</case_type>"
                       "<case_name>Clinic</case_name><owner_id>test_uuid</owner_id></create>")
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(parent.encode()))
        hq_parent = operations.process_case_blocks(state, _submission(parent))
        assert hq_parent.refusal is None
        assert hq_parent.touched["clinic-parent"].case.type == received_type
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            trace = core_runner.session(admission["app"], restore=etree.tostring(restore))
        (run, step), = [(run, step) for run in trace["runs"] if run["end"] == "submitted"
                        and (step := form_step(run)) and step.get("xmlns") == form.xmlns]
        [block] = list(etree.fromstring(step["submission"].encode()).iter(f"{{{CASE}}}case"))
        index = block.find(f"{{{CASE}}}index/{{{CASE}}}parent")
        assert (index.text, index.get("case_type")) == ("clinic-parent", device_type)
        local_id = block.get("case_id")
        [local] = etree.fromstring(step["caseDb"].encode()).xpath(
            "case[@case_id=$id]/index/parent", id=local_id,
        )
        assert (local.text, local.get("case_type")) == ("clinic-parent", device_type)
        submission, generated = unmarked_submission(run)
        result = operations.process_case_blocks(state, submission, cases=[hq_parent.touched["clinic-parent"].case])
        assert result.refusal is None
        [received] = result.touched[generated.get(local_id, local_id)].case.indices
        assert (received.referenced_id, received.referenced_type) == ("clinic-parent", received_type)
        write_evidence("case-index-received-type", {"device": local.get("case_type"), "hq": received.referenced_type})


@pytest.mark.parametrize("mode", [
    "create", "retype", "conditional", "same-block", "typed-branches", "typed-closed", "typed-linked",
    "typed-authored-id", "typed-choice-write", "fixed-after-calculated", "outside-catalog-constant", "grouped-constant",
    "typed-owner-condition", "typed-answer-link", "literal-retype-keeps-values", "typed-linked-saved-label", "typed-later-close", "typed-later-write", "typed-close-then-write", "typed-later-index", "open-later-rename", "open-later-close", "unused-platform-type",
])
def test_editor_round_trip_keeps_the_workers_open_ended_case_type(
    hq, core_runner, editor_driver, tmp_path, mode,
):
    from corehq import privileges

    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    with hq_check(CONFIGURATION) as (state, record):
        author = Authoring(state, {}, "save-to-case-open-case-type", editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Outreach visits")
        _pages.new_survey_module(author, app_id, name="Visits")
        literal_retype = mode == "literal-retype-keeps-values"
        fixed_retype = mode == "fixed-after-calculated" or literal_retype
        later_owner = mode == "typed-owner-condition"
        links_answer = mode == "typed-answer-link"
        typed_branches = mode in {"typed-branches", "typed-closed", "typed-linked", "typed-authored-id", "typed-choice-write"} or fixed_retype or later_owner or links_answer
        closes = mode == "typed-closed"
        later_close = mode in ("typed-later-close", "typed-close-then-write", "open-later-close")
        later_write = mode in ("typed-later-write", "typed-close-then-write")
        keep_link_label = mode == "typed-linked-saved-label"
        later_link = mode == "typed-later-index"
        later_rename = mode == "open-later-rename"
        links = mode == "typed-linked" or keep_link_label or later_link
        typed_branches = (typed_branches or keep_link_label or (later_close and mode != "open-later-close")
                          or later_write or later_link)
        authored_id = mode == "typed-authored-id" or literal_retype
        writes_status = mode == "typed-choice-write"
        named_types = {"house": "household", "field": "outreach"}
        two_types = closes or later_close or later_write or links or authored_id or writes_status or later_owner or links_answer
        if not two_types or literal_retype:
            named_types["other"] = "facility"
        if typed_branches:
            from corehq.apps.app_manager.xform_builder import XFormBuilder

            from proof.matrix import ops

            def registration_source(name):
                registration = XFormBuilder(name)
                registration.new_question("case_name", "Case name", "string")
                registration.new_question("total", "Visit total", "int")
                if literal_retype:
                    registration.new_question("score", "Retained score", "int" if name == "facility" else "string")
                if writes_status:
                    registration.new_question("status_choice", "Visit status", "select1", choices={"active": "Active", "ended": "Ended"})
                return registration.tostring(xml_declaration=True).decode("utf-8")

            for menu, name in enumerate(named_types.values(), start=1):
                _pages.new_case_module(author, app_id, name=name.title(), case_type=name)
                _pages.delete_form(author, app_id, menu, 1)
                ops.upload_form_source(author, app_id, menu, 0, registration_source, f"{name}-registration")
                _pages.save_case_actions(
                    author, app_id, menu, 0, name_path="/data/case_name", updates={
                        "visit_total": "/data/total", **({"status_choice": "/data/status_choice"} if writes_status else {}),
                        **({"retained_score": "/data/score"} if literal_retype else {}),
                    },
                )

        def identities():
            return [(module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
                    for module in operations.held_app(state, app_id).modules]

        original = identities()
        form_id, xmlns = original[0][1][0]
        form = operations.held_app(state, app_id).get_form(form_id)
        retype = mode in {"retype", "conditional"}
        inline_retype = mode == "same-block" or fixed_retype
        conditional = mode == "conditional"
        initial_type = "'visit'" if retype else "concat('initial_', /data/selection)" if inline_retype else "/data/selection"
        if typed_branches and not fixed_retype:
            initial_type = (
                "if(/data/selection = 'house', 'household', 'outreach')" if two_types else
                "if(/data/selection = 'house', 'household', if(/data/selection = 'field', 'outreach', 'facility'))"
            )
        constant = {"outside-catalog-constant": ("concat('east', ' region')", "east region"),
                    "grouped-constant": ("('household')", "household"),
                    "unused-platform-type": ("if(false(), 'commcare-user', 'visit')", "visit")}.get(mode)
        if constant:
            initial_type = constant[0]
        if literal_retype:
            initial_type = "'household'"
        source = etree.fromstring(_source(
            xmlns, initial_type, guard=retype,
        ).encode())
        case, = source.xpath("//*[local-name()='make_case']/*[local-name()='case']")
        update = etree.SubElement(case, f"{{{CASE}}}update")
        etree.SubElement(update, f"{{{CASE}}}source_category")
        model, = source.xpath("//*[local-name()='model']")
        explicit_id = "visit-assigned-code"
        id_calculation = "concat('visit-', 'assigned-code')"
        if authored_id:
            action, = model.xpath("*[@ref='/data/make_case/case/@case_id']")
            action.set("value", id_calculation)
        etree.SubElement(model, f"{{{XFORMS}}}bind",
                         nodeset="/data/make_case/case/update/source_category",
                         calculate="concat('Category: ', /data/selection)")
        if retype:
            block, = source.xpath("//*[local-name()='scalar_guard']")
            block.set(f"{{{VELLUM}}}case_type", "visit")
            bind, = model.xpath("*[@nodeset='/data/scalar_guard/case/update/case_type']")
            bind.set("calculate", "/data/selection")
            if conditional:
                bind.set("relevant", "/data/selection != 'same'")
                change_update = block.find(f"{{{CASE}}}case/{{{CASE}}}update")
                etree.SubElement(change_update, f"{{{CASE}}}retype_note")
                etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/scalar_guard/case/update/retype_note", calculate="'Still saved'")
        if inline_retype:
            update.insert(0, etree.Element(f"{{{CASE}}}case_type"))
            etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/make_case/case/update/case_type",
                             calculate="'facility'" if fixed_retype else "/data/selection")
        if typed_branches:
            root, = source.xpath("//*[local-name()='instance']/*[local-name()='data']")
            data_namespace = etree.QName(root).namespace
            root.insert(1, etree.Element(f"{{{data_namespace}}}total"))
            model.insert(2, etree.Element(f"{{{XFORMS}}}bind", nodeset="/data/total", type="xsd:int"))
            body, = source.xpath("//*[local-name()='body']")
            total_question = etree.SubElement(body, f"{{{XFORMS}}}input", ref="/data/total")
            etree.SubElement(total_question, f"{{{XFORMS}}}label").text = "Visit total"
            etree.SubElement(update, f"{{{CASE}}}visit_total")
            etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/make_case/case/update/visit_total", calculate="/data/total")
            if writes_status:
                root.insert(2, etree.Element(f"{{{data_namespace}}}status_choice"))
                status = etree.SubElement(body, f"{{{XFORMS}}}select1", ref="/data/status_choice")
                etree.SubElement(status, f"{{{XFORMS}}}label").text = "Visit status"
                for value in ("active", "ended"):
                    item = etree.SubElement(status, f"{{{XFORMS}}}item")
                    etree.SubElement(item, f"{{{XFORMS}}}label").text = value.capitalize()
                    etree.SubElement(item, f"{{{XFORMS}}}value").text = value
                etree.SubElement(update, f"{{{CASE}}}status_choice")
                etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/make_case/case/update/status_choice", calculate="/data/status_choice")
        if links:
            root = case.getparent().getparent()
            parent = etree.Element(f"{{{etree.QName(root).namespace}}}parent_case")
            parent.set(f"{{{VELLUM}}}role", "SaveToCase")
            parent.set(f"{{{VELLUM}}}case_type", "" if keep_link_label else "household")
            case.getparent().addprevious(parent)
            earlier = etree.SubElement(parent, f"{{{CASE}}}case", nsmap={None: CASE},
                                       case_id="", date_modified="", user_id="")
            create = etree.SubElement(earlier, f"{{{CASE}}}create")
            for leaf in ("case_type", "case_name", "owner_id"):
                etree.SubElement(create, f"{{{CASE}}}{leaf}")
            for slot, value in (("@date_modified", "/data/meta/timeEnd"), ("@user_id", "/data/meta/userID"),
                                ("create/case_type", initial_type if keep_link_label else "'household'"),
                                ("create/case_name", "'Earlier household'"),
                                ("create/owner_id", "/data/meta/userID")):
                bind = etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"/data/parent_case/case/{slot}", calculate=value)
                if slot == "@date_modified":
                    bind.set("type", "xsd:dateTime")
            etree.SubElement(model, f"{{{XFORMS}}}setvalue", event="xforms-ready", ref="/data/parent_case/case/@case_id", value="uuid()")
            linking = case
            link_block = "make_case"
            if later_link:
                link_block = "link_created"
                block = etree.SubElement(root, f"{{{etree.QName(root).namespace}}}{link_block}")
                block.set(f"{{{VELLUM}}}role", "SaveToCase")
                block.set(f"{{{VELLUM}}}case_type", "household")
                linking = etree.SubElement(block, f"{{{CASE}}}case", nsmap={None: CASE},
                                            case_id="", date_modified="", user_id="")
                for attribute, value in (
                    ("case_id", "current()/../../../make_case/case/@case_id"),
                    ("date_modified", "/data/meta/timeEnd"),
                    ("user_id", "/data/meta/userID"),
                ):
                    bind = etree.SubElement(model, f"{{{XFORMS}}}bind",
                                             nodeset=f"/data/{link_block}/case/@{attribute}", calculate=value)
                    if attribute == "date_modified":
                        bind.set("type", "xsd:dateTime")
            index = etree.SubElement(linking, f"{{{CASE}}}index")
            etree.SubElement(index, f"{{{CASE}}}linked_parent", case_type="household", relationship="child")
            etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=f"/data/{link_block}/case/index/linked_parent",
                             calculate="current()/../../../../parent_case/case/@case_id")
        if closes:
            etree.SubElement(case, f"{{{CASE}}}close")
        for action, enabled in (("close", later_close), ("write", later_write), ("rename", later_rename)):
            if not enabled:
                continue
            root = case.getparent().getparent()
            block_name = f"{action}_created"
            block = etree.SubElement(root, f"{{{etree.QName(root).namespace}}}{block_name}")
            block.set(f"{{{VELLUM}}}role", "SaveToCase")
            saved_type = {"close": "", "write": "household", "rename": "visit"}[action]
            block.set(f"{{{VELLUM}}}case_type", saved_type)
            changed = etree.SubElement(block, f"{{{CASE}}}case", nsmap={None: CASE},
                                        case_id="", date_modified="", user_id="")
            if action == "close":
                etree.SubElement(changed, f"{{{CASE}}}close")
            else:
                writes = etree.SubElement(changed, f"{{{CASE}}}update")
                field, value = ("visit_total", "/data/total * 2") if action == "write" else ("case_name", "'  Reviewed visit  '")
                etree.SubElement(writes, f"{{{CASE}}}{field}")
                etree.SubElement(model, f"{{{XFORMS}}}bind",
                                 nodeset=f"/data/{block_name}/case/update/{field}", calculate=value)
            for attribute, value in (
                ("case_id", "current()/../../../make_case/case/@case_id"),
                ("date_modified", "/data/meta/timeEnd"),
                ("user_id", "/data/meta/userID"),
            ):
                bind = etree.SubElement(model, f"{{{XFORMS}}}bind",
                                        nodeset=f"/data/{block_name}/case/@{attribute}", calculate=value)
                if attribute == "date_modified":
                    bind.set("type", "xsd:dateTime")
        if later_owner:
            update.insert(0, etree.Element(f"{{{CASE}}}owner_id"))
            etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/make_case/case/update/owner_id",
                             relevant="/data/selection = 'field'", calculate="'outreach-peer'")
        if links_answer:
            root = case.getparent().getparent()
            root.insert(1, etree.Element(f"{{{etree.QName(root).namespace}}}existing_link"))
            body, = source.xpath("//*[local-name()='body']")
            field = etree.SubElement(body, f"{{{XFORMS}}}input", ref="/data/existing_link")
            etree.SubElement(field, f"{{{XFORMS}}}label").text = "Case to link"
            index = etree.SubElement(case, f"{{{CASE}}}index")
            etree.SubElement(index, f"{{{CASE}}}chosen_record", case_type="test_case", relationship="child")
            etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset="/data/make_case/case/index/chosen_record",
                             calculate="/data/existing_link")
        _patched(state, app_id, form_id, etree.tostring(source, encoding="unicode"), "open type from answer")

        def reopen(*, published=False):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            source = etree.fromstring(saved.stored_source.encode())
            block_name = "scalar_guard" if retype else "make_case"
            (block,) = source.xpath("//*[local-name()=$name]", name=block_name)
            assert block.get(f"{{{VELLUM}}}case_type") == ("visit" if retype else "household" if literal_retype else "")
            path = f"/data/{block_name}/case/{'update' if retype or inline_retype else 'create'}/case_type"
            expected_type = "'facility'" if fixed_retype else "/data/selection" if retype or inline_retype else initial_type
            if published and mode in {"unused-platform-type", "outside-catalog-constant"}:
                expected_type = f"({expected_type})"
            assert source.xpath("//*[local-name()='bind' and @nodeset=$path]/@calculate", path=path) == [expected_type]
            if conditional:
                assert source.xpath("//*[local-name()='bind' and @nodeset=$path]/@relevant", path=path) == ["/data/selection != 'same'"]
            if links:
                assert source.xpath("//*[local-name()='parent_case']/*[local-name()='case']/*[local-name()='create']")
                assert source.xpath("//*[local-name()='linked_parent']/@relationship") == ["child"]
            if authored_id:
                assert source.xpath("//*[local-name()='setvalue' and @ref='/data/make_case/case/@case_id']/@value") == [id_calculation]
            if later_close:
                [closed] = source.xpath("//*[local-name()='close_created']")
                assert closed.get(f"{{{VELLUM}}}case_type") == ""
                assert closed.find(f"{{{CASE}}}case/{{{CASE}}}close") is not None
                assert closed.find(f"{{{CASE}}}case/{{{CASE}}}update") is None
            if later_write:
                [changed] = source.xpath("//*[local-name()='write_created']")
                assert changed.get(f"{{{VELLUM}}}case_type") == "household"
                calculation = "/data/write_created/case/update/visit_total"
                assert source.xpath("//*[local-name()='bind' and @nodeset=$path]/@calculate", path=calculation) == ["/data/total * 2"]
            if later_link:
                [linking] = source.xpath("//*[local-name()='link_created']")
                assert linking.find(f"{{{CASE}}}case/{{{CASE}}}update") is None
            return saved.stored_source

        def worker(stage):
            rows = []
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as admission:
                assert admission["admitted"], admission["problems"]
                answers = ("outreach-followup", "late_arrival", "  east region  ") + (("same",) if conditional else ())
                for answer in named_types if typed_branches else answers:
                    emitted, device, stored, name, owner_id, closed, properties = _observe(
                        state, core_runner, admission["app"], form, answer,
                        retype=retype, inline_retype=inline_retype, writes_total=typed_branches, writes_status=writes_status,
                        closes=closes, links=links, later_close=later_close, later_write=later_write, later_link=later_link,
                        expected_id=explicit_id if authored_id else None,
                        existing_id=(authored_id and answer == "field") or literal_retype,
                        links_answer=links_answer, literal_retype=literal_retype, keep_link_label=keep_link_label,
                        later_rename=later_rename,
                    )
                    if fixed_retype:
                        assert (emitted, device, stored) == ("facility",) * 3
                        assert properties["visit_total"] == "21"
                    elif constant:
                        assert (emitted, device, stored) == (constant[1],) * 3
                    elif typed_branches:
                        assert (emitted, device, stored) == (named_types[answer],) * 3
                        assert properties["visit_total"] == ("42" if later_write else "21")
                        if writes_status:
                            assert properties["status_choice"] == "active"
                    elif conditional and answer == "same":
                        assert (emitted, device, stored) == (None, "visit", "visit")
                    else:
                        assert (emitted, device, stored) == (answer, answer.strip(), answer)
                    if conditional:
                        assert properties["retype_note"] == "Still saved"
                    assert name == ("  Reviewed visit  " if later_rename else "Case from calculation")
                    assert owner_id and closed == (closes or later_close)
                    if later_owner:
                        assert owner_id == ("outreach-peer" if answer == "field" else "test_uuid")
                    assert properties["source_category"] == f"Category: {answer}"
                    rows.append({"answer": answer, "deviceType": device, "storedType": stored,
                                 "savedCategory": properties["source_category"]})
                if links_answer:
                    rows.append(_observe(state, core_runner, admission["app"], form, "field", writes_total=True,
                                         links_answer=True, padded_link=True))
                    emitted, device, stored, _, _, _, _ = _observe(
                        state, core_runner, admission["app"], form, "field", writes_total=True,
                        links_answer=True, padded_link=True, padded_target=True,
                    )
                    assert (emitted, device, stored) == ("outreach",) * 3
                    rows.append({"answer": "padded id exists", "deviceTarget": "case_one", "serverTarget": "  case_one  "})
            journey = "open-case-type" if mode == "create" else f"open-case-{mode}"
            write_evidence(f"{journey}-{stage}-effects", rows)

        before = reopen()
        if links:
            write_evidence("linked-calculated-type-form-source", before)
        worker("hq-source")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("open-case-type-api-reader"):
                api_user = operations.seed_api_user(state, "open-case-type@example.invalid", edit_locations=True)

        def read(stage, **extra):
            with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                captured = retain.app_reads(author, app_id, api_user)
                project, media = retain.project_data_reads(author, app_id, api_user)
            inputs = retain.reading_input(captured, project, media, registry.base("hq-case-management"), claims="full")
            if stage == "source":
                journey = "open-case-type" if mode == "create" else f"open-case-{mode}"
                write_evidence(f"{journey}-reader-source", inputs)
            [read] = retain.run_bundle([{
                "id": f"open-case-type-{stage}", "mode": "first-read", "input": inputs,
                "holds": [{"key": "app", "pointer": "", "value": None}], **extra,
            }])
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            return {key: value for key, value in doc.items() if key not in {"fieldParent", "refIndex"}}, read

        doc, _ = read("source")
        [field] = [key for key, question in doc["fields"].items() if question["id"] == "selection"]
        edit = "Which type should this visit create?"
        _, edited = read("native-edit", emitApplication={
            "appId": app_id,
            "domain": state.domain,
            "mutations": [{
                "kind": "updateField", "uuid": field, "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": edit}]}},
            }],
        })
        application = edited["application"]
        with author.step("publish-open-case-type"):
            sent = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"], sent
        assert edit in reopen(published=True)
        assert identities() == original
        worker("nova-reopened")

        published, _ = read("published")
        later = "Which type should this outreach visit create?"
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id, edit={
            "way": "builder-model", "path": "/data/selection", "label": later,
        })
        assert saved.loaded and saved.saved and not saved.page_errors
        _, review = read("later-HQ-edit", expected=published, reviewChanges=True)
        assert review["review"]["kind"] == "changes", review["review"]
        assert review["review"]["target"]["fields"][field]["label"] == {
            "parts": [{"kind": "text", "text": later}],
        }
