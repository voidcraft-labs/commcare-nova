"""Core compares a calculated number and a Text answer differently in a typed case lookup."""

from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE, XFORMS
from proof.core.test_session import form_step
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_type_expression import (
    CASE, CONFIGURATION, VELLUM, _built_archive, _publish_one_form_app,
)
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted


def _source(xmlns):
    def ids(value):
        # Keep the conjunction in one predicate, as in a typed case target or link.
        return f"join(' ', instance('casedb')/casedb/case[@case_id = {value} and @case_type = 'person']/@case_id)"

    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="{VELLUM}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Lookup</h:title><model>
        <instance><data xmlns="{xmlns}" name="Lookup" uiVersion="1" version="1">
          <amount/><a vellum:role="SaveToCase" vellum:case_type="visit">
            <case xmlns="{CASE}" case_id="" date_modified="" user_id="">
              <create><case_type/><case_name/><owner_id/></create><update><total/></update>
            </case>
          </a><numeric_ids/><text_ids/>
        </data></instance>
        <instance src="jr://instance/casedb" id="casedb"/>
        <bind nodeset="/data/amount" type="xsd:string"/>
        <setvalue event="xforms-ready" ref="/data/a/case/@case_id" value="uuid()"/>
        <bind nodeset="/data/a/case/@date_modified" type="xsd:dateTime" calculate="/data/meta/timeEnd"/>
        <bind nodeset="/data/a/case/@user_id" calculate="/data/meta/userID"/>
        <bind nodeset="/data/a/case/create/case_type" calculate="'visit'"/>
        <bind nodeset="/data/a/case/create/case_name" calculate="'Visit'"/>
        <bind nodeset="/data/a/case/create/owner_id" calculate="/data/meta/userID"/>
        <bind nodeset="/data/a/case/update/total" calculate="number(/data/amount)"/>
        <bind nodeset="/data/numeric_ids" type="xsd:string" calculate="{ids('/data/a/case/update/total')}"/>
        <bind nodeset="/data/text_ids" type="xsd:string" calculate="{ids('/data/amount')}"/>
        <itext><translation lang="en" default=""><text id="amount-label"><value>Amount</value></text></translation></itext>
      </model></h:head>
      <h:body><input ref="/data/amount"><label ref="jr:itext('amount-label')"/></input></h:body>
    </h:html>"""


def test_numeric_case_lookup(hq, core_runner, tmp_path):
    with hq_check(CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, _source(form.xmlns), "compare numeric and text case lookups")
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as opened:
            assert opened["admitted"], opened["problems"]
            for people, numeric_ids, text_ids in (
                (["0317", "318"], ["0317"], []),
                (["317"], ["317"], ["317"]),
                (["0317", "317"], ["0317", "317"], ["317"]),
            ):
                restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                restore.remove(restore.find(f"{{{CASE}}}case"))
                for key in people:
                    restore.append(etree.fromstring(_case(key, _create("person", "Person")).encode()))
                run = _survey_run(core_runner, opened["app"], form, {"/data/amount": "317"},
                                  restore=etree.tostring(restore))
                assert run["end"] == "submitted", (people, run)
                data = etree.fromstring(form_step(run)["submission"].encode())
                assert data.findtext("{*}amount") == data.findtext("{*}a/{*}case/{*}update/{*}total") == "317"
                assert sorted(data.findtext("{*}numeric_ids").split()) == numeric_ids, people
                assert data.findtext("{*}text_ids").split() == text_ids, people
