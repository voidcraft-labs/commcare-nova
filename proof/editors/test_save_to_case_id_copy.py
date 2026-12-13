"""Core keeps a numeric case ID when a Hidden Value reads the update's attribute."""

from dataclasses import replace

from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.test_session import form_step
from proof.editors import vellum
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_type_expression import (
    CASE, CONFIGURATION, VELLUM, _built_archive, _publish_one_form_app,
)
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_questions import BASE
from proof.matrix.variants.questions import _block
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

TARGET = "/data/answer_update/case/@case_id"
MATCH = "if(/data/copy = '0317', 'yes', 'no')"


def _source(xmlns):
    block, binds = _block(
        "answer_update", "person", "<update><matched/></update>", "/data/target_id",
        [("update/matched", f'calculate="{MATCH}"')], group="/data",
    )
    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="{VELLUM}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Visit</h:title><model>
        <instance><data xmlns="{xmlns}" name="Visit" uiVersion="1" version="1">
          <target_id/><copy/>{block}
        </data></instance>
        <bind nodeset="/data/target_id" type="xsd:int"/>
        <bind nodeset="/data/copy" type="xsd:string" calculate="{TARGET}"/>
        {binds}
        <itext><translation lang="en" default=""><text id="target_id-label"><value>Case ID</value></text></translation></itext>
      </model></h:head>
      <h:body><input ref="/data/target_id"><label ref="jr:itext('target_id-label')"/></input></h:body>
    </h:html>"""


def test_hidden_value_copies_the_numeric_update_id(hq, core_runner, editor_driver, tmp_path):
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.apps.receiverwrapper.util import submit_form_locally
    from corehq.form_processor.models import CommCareCase

    seed = _case("317", _create("person", "Known person"), "2014-08-04T21:09:07.000000Z")
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    restore.append(etree.fromstring(seed.encode()))
    config = replace(CONFIGURATION, flags=BASE.configuration.flags)
    with hq_check(config) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, _source(form.xmlns), "copy an update's case ID")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved

        def observe(stage):
            held = operations.held_app(state, app_id).get_form(form.unique_id)
            source = etree.fromstring(held.source.encode())
            for path, kind, formula in (
                ("/data/target_id", "xsd:int", None),
                (TARGET, None, "/data/target_id"),
                ("/data/copy", "xsd:string", TARGET),
                ("/data/answer_update/case/update/matched", None, MATCH),
            ):
                [bind] = source.xpath("//*[local-name()='bind' and @nodeset=$path]", path=path)
                assert (bind.get("type"), bind.get("calculate")) == (kind, formula), (stage, bind.attrib)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                run = _survey_run(core_runner, opened["app"], held, {"/data/target_id": "317"},
                                  restore=etree.tostring(restore))
            assert run["end"] == "submitted", (stage, run)
            submission, _ = unmarked_submission(run)
            root = etree.fromstring(submission)
            [case] = root.iter(f"{{{CASE}}}case")
            assert root.findtext("{*}target_id") == case.get("case_id") == root.findtext("{*}copy") == "317"
            # The attribute serializes as 317. Only the numeric value compares equal to '0317'.
            assert case.findtext(f"{{{CASE}}}update/{{{CASE}}}matched") == "yes"
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            assert device.findtext("case[@case_id='317']/matched") == "yes"
            return submission

        observe("hq-source")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        review = republish_linked_form(
            author, replace(BASE, configuration=config, declaration=None), app_id, 0, 0,
            "/data/target_id", "numeric-id-copy",
        )
        observe("nova-published")
        doc = review()
        [form_doc] = doc["forms"].values()
        [update] = form_doc["caseOperations"]
        assert update["placement"]["keepTargetId"] is True
        [copy] = [field for field in doc["fields"].values() if field["id"] == "copy"]
        assert copy["kind"] == "hidden" and copy["calculate"]["term"]["node"] == {
            "kind": "form-case-effect", "operation": update["uuid"], "facet": {"role": "case-id"},
        }
        submission = observe("reopened")
        with hq_redis.shared(None), state.committing(), state.operation("submit-numeric-id-copy", submission):
            submit_case_blocks([seed], state.domain, user_id="u-1", device_id="proof")
            submit_form_locally(instance=submission, domain=state.domain)
            stored = CommCareCase.objects.get_case("317", state.domain)
            assert (stored.type, stored.name, stored.case_json) == ("person", "Known person", {"matched": "yes"})
