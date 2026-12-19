"""A repeated answer cannot supply a single case name. A blank owner update is meaningful."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.test_session import form_step
from proof.editors import test_retained_case_links as links, vellum
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import CASE, _survey_run, _survey_with_case_change
from proof.editors.test_save_to_case_owner_condition import _form_source, _observe
from proof.editors.test_save_to_case_type_expression import VELLUM, _built_archive, _publish_one_form_app, _source
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_questions import BASE
from proof.matrix.search_worker_pattern import matched_search_read
from proof.matrix.variants.questions import _block
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission


def test_a_case_name_outside_a_repeat_has_no_single_member(hq, core_runner, editor_driver, tmp_path):
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        variant = "save_to_case_name_from_several_repeat_rows"
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        [name] = etree.fromstring(saved.stored_source.encode()).xpath(
            "//*[local-name()='bind' and contains(@nodeset, '/make_household/case/create/case_name')]/@calculate",
        )
        assert name == "/data/members/member_name", name
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as opened:
            assert opened["admitted"], opened["problems"]
            for size, first, second in (("1", "One", "Two"), ("2", "One", "Two"), ("2", "Two", "One")):
                run = _survey_run(core_runner, opened["app"], form, {
                    "/data/full_name": "Household", "/data/age": "30",
                    "/data/household_size": size,
                    "/data/members[1]/member_name[1]": first, "/data/members[2]/member_name[1]": second,
                })
                step = form_step(run)
                write_evidence(f"case-name-{size}-members-{first}", step)
                assert run["end"] == "submitted", run
                submitted, _ = unmarked_submission(run)
                members = etree.fromstring(submitted).findall("{*}members/{*}member_name")
                assert [item.text for item in members] == [first, second][:int(size)]
                [created] = [case for case in etree.fromstring(submitted).iter(f"{CASE}case")
                             if case.find(f"{CASE}create") is not None]
                receipt = operations.process_case_blocks(state, submitted)
                assert receipt.refusal is None, receipt
                server = receipt.touched[created.attrib["case_id"]].case
                assert server.name == created.findtext(f"{CASE}create/{CASE}case_name") == first, submitted
                assert server.case_json["head"] == "Household"


def _repeated_selectors(xmlns):
    def selector(kind, read):
        return f"instance('casedb')/casedb/case[@case_id = {read} and @case_type = '{kind}']/@case_id"

    visit = selector("visit", "current()/../../../../rows/visit_key")
    parent = selector("household", "current()/../../../../../rows/household_key")
    content, binds = _block(
        "record_visit", "visit",
        '<update><decision/></update><index><parent case_type="household" relationship="child"/></index>',
        visit, [("update/decision", 'calculate="current()/../../../../decision"'),
                ("index/parent", f'calculate="{parent}"')], group="/data/rows",
    )
    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="{VELLUM}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Visits</h:title><model>
        <instance><data xmlns="{xmlns}" name="Visits" uiVersion="1" version="1">
          <count/><rows jr:template=""><decision/><visit_key/><household_key/>{content}</rows>
        </data></instance>
        <instance src="jr://instance/casedb" id="casedb"/>
        <bind nodeset="/data/count" type="xsd:int"/>
        <bind nodeset="/data/rows/decision" type="xsd:string"/>
        <bind nodeset="/data/rows/visit_key" type="xsd:string" calculate="concat('visit-', position(..))"/>
        <bind nodeset="/data/rows/household_key" type="xsd:string" calculate="concat('household-', position(..))"/>
        {binds}
        <itext><translation lang="en" default="">
          <text id="count-label"><value>Number of visits</value></text>
          <text id="rows-label"><value>Visits</value></text>
          <text id="decision-label"><value>Decision</value></text>
        </translation></itext>
      </model></h:head>
      <h:body><input ref="/data/count"><label ref="jr:itext('count-label')"/></input>
        <group ref="/data/rows"><label ref="jr:itext('rows-label')"/>
          <repeat nodeset="/data/rows" jr:count="/data/count" jr:noAddRemove="true()">
            <input ref="/data/rows/decision"><label ref="jr:itext('decision-label')"/></input>
          </repeat>
        </group>
      </h:body>
    </h:html>"""


def _observe_rows(state, core_runner, app, form, stage):
    binds = etree.fromstring(form.source.encode())
    for field, name, climb in (("@case_id", "visit_key", 3), ("index/parent", "household_key", 4)):
        [text] = binds.xpath("//*[local-name()='bind' and @nodeset=$path]/@calculate",
                             path=f"/data/rows/record_visit/case/{field}")
        extra = "../rows/" if stage == "source" else ""
        assert "current()/" + "../" * climb + extra + name in text, text
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    cases = [_case(f"{kind}-{i}", _create(kind, f"{kind} {i}")) for i in range(2) for kind in ("visit", "household")]
    for item in cases:
        restore.append(etree.fromstring(item.encode()))
    run = _survey_run(core_runner, app, form, {"/data/count": "2", "/data/rows/decision": "yes"},
                      restore=etree.tostring(restore))
    assert run["end"] == "submitted", run
    raw, _ = unmarked_submission(run)
    initial = operations.process_case_blocks(state, _submission(*cases))
    assert initial.refusal is None, initial
    receipt = operations.process_case_blocks(state, raw, cases=[one.case for one in initial.touched.values()])
    assert receipt.refusal is None and set(receipt.touched) == {"visit-0", "visit-1"}, receipt
    device = etree.fromstring(form_step(run)["caseDb"].encode())
    transactions = list(etree.fromstring(raw).iter(f"{CASE}case"))
    assert len(transactions) == 2
    for i, update in enumerate(transactions):
        key = f"visit-{i}"
        assert update.get("case_id") == key
        [held] = device.xpath("case[@case_id=$key]", key=key)
        server = receipt.touched[key].case
        expected = [("parent", "household", "child", f"household-{i}")]
        assert links._xml_links(update.find(f"{CASE}index")) == expected
        assert links._xml_links(held.find("index")) == links._server_links(server) == expected
        assert server.case_json["decision"] == held.findtext("decision") == "yes"
    return {"worker": form_step(run), "received": sorted(receipt.touched)}


@pytest.mark.parametrize("journey", ["blank-owner", "row-selector"])
def test_a_saved_scalar_after_both_publishes(hq, core_runner, editor_driver, tmp_path, journey):
    with hq_check(links.CONFIGURATION) as (state, record):
        author = Authoring(state, {}, links.BASE.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Transfers")
        xmlns = f"http://example.org/{journey}"
        repeated = journey == "row-selector"
        xml = _repeated_selectors(xmlns) if repeated else _form_source(xmlns, "update", owner_value="", owner_last=True)
        form_id = ops.upload_form_source(author, app_id, 0, 0, lambda _: xml, journey)
        capture = links._source_reader(author, app_id)
        target = {"appId": app_id, "domain": state.domain, "keepDocument": True}
        document = None
        for stage in ("source", "first", "edited"):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            form = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (form.unique_id, form.xmlns) == (form_id, xmlns)
            label = "Transfer decision" if stage == "edited" else "Decision"
            assert label in etree.fromstring(saved.stored_source.encode()).xpath("//*[local-name()='value']/text()")
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                if repeated:
                    evidence = _observe_rows(state, core_runner, opened["app"], form, stage)
                else:
                    kept = _observe(state, core_runner, opened["app"], form, "keep", "update")
                    sent = _observe(state, core_runner, opened["app"], form, "transfer", "update")
                    assert kept == (None, "old-owner", "old-owner")
                    assert sent[:2] == ("", "") and sent[2] and sent[2] != "old-owner", sent
                    evidence = {"kept": kept, "sent": sent}

            source = capture()
            if document:
                source["appId"] = f"{journey}-{stage}"
            [read] = retain.run_bundle([{
                "id": f"{journey}-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
                "emitApplication": target,
            }])
            assert read["kind"] == "read", read.get("findings", read)
            fresh = read["held"][0]["found"]
            [held] = fresh["forms"].values()
            [operation] = held["caseOperations"]
            if repeated:
                fields = {field["id"]: uuid for uuid, field in fresh["fields"].items()}
                assert operation["forEach"]["repeat"] == fields["rows"]
                assert operation["target"]["expr"]["term"]["uuid"] == fields["visit_key"]
                [connection] = operation["links"]
                assert connection["nativeIndex"] == "lookup"
                assert connection["target"]["expr"]["term"]["uuid"] == fields["household_key"]
            else:
                assert operation["placement"]["nativeOwnerUpdate"] == {"position": 1, "raw": True}
                assert operation["owner"]["term"]["value"] == ""
                assert operation["ownerCondition"]["right"]["term"]["value"] == "transfer"
            assert set(read["firstPublish"]) == {change["id"] for change in read["firstPublishPlaces"]}
            assert "forms-and-settings-rewritten" in read["firstPublish"]
            assert set(read["firstPublish"]) <= {
                "forms-and-settings-rewritten", "incomplete-forms-tile-hidden",
                "list-settings-respelled", "form-titles-written",
            }, read["firstPublish"]
            write_evidence(f"{journey}-{stage}", {
                "operation": operation, **evidence, "review": read["firstPublishPlaces"],
            })
            if document:
                assert fresh["moduleOrder"] != document["doc"]["moduleOrder"]
                if stage == "edited":
                    matched_search_read(f"{journey}-edited-matched", source, document)
                    return
                [question] = [field for field in document["doc"]["fields"].values() if field["id"] == "decision"]
                edit = {"kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                        "patch": {"label": {"parts": [{"kind": "text", "text": "Transfer decision"}]}}}
                read = matched_search_read(f"{journey}-first-matched", source, document,
                                           publish={**target, "mutations": [edit]})
            document = read["document"]
            app = read["application"]
            with author.step(f"publish-{journey}-{stage}"):
                reply = operations.apply_upload(state, nova_shaped_upload(app, app["name"], app_id=app_id))
            assert reply.status == 200 and reply.response["success"] and reply.response["app_id"] == app_id, reply


@pytest.mark.parametrize("action", ["update", "close"])
def test_a_fresh_id_does_not_put_its_case_on_the_device(hq, core_runner, editor_driver, tmp_path, action):
    with hq_check(links.CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        inner = "<close/>" if action == "close" else "<update><visited/></update>"
        rows = [] if action == "close" else [("update/visited", 'calculate="&apos;yes&apos;"')]
        block, binds = _block("visit", "visit", inner, "current()/../../../make_case/case/@case_id", rows, "/data")
        for when in ("after", "before"):
            xml = _source(form.xmlns, "'visit'").replace("<itext>", f"{binds}<itext>")
            if when == "before":
                xml = xml.replace("<make_case ", f"{block}<make_case ")
            else:
                xml = xml.replace("</make_case>", f"</make_case>{block}")
            _patched(state, app_id, form.unique_id, xml, f"{action} {when} create")
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / when)) as opened:
                assert opened["admitted"], opened["problems"]
                run = _survey_run(core_runner, opened["app"], form, {"/data/selection": "visit"})
            step = form_step(run)
            if when == "after":
                assert run["end"] == "submitted", run
            else:
                assert run["end"] == "submission-refused", run
                assert "Unable to update or close case" in step["processing"]["message"], step
            raw, _ = unmarked_submission(run)
            first, second = etree.fromstring(raw).iter(f"{CASE}case")
            case_id = first.get("case_id")
            assert case_id and case_id == second.get("case_id")
            assert (first.find(f"{CASE}create") is not None) == (when == "after")
            received = operations.process_case_blocks(state, raw)
            assert received.refusal is None, received
            result = received.touched[case_id].case
            assert result.type == "visit" and result.closed == (action == "close")
            if action == "update":
                assert result.case_json["visited"] == "yes"
            write_evidence(f"fresh-{action}-{when}", {"step": step, "server": result.case_json})
