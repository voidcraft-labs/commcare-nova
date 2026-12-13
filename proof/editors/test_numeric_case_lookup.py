"""Core reads a calculated case property as a number in typed lookups and further arithmetic."""

import pytest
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
from proof.observe.sessions import admitted, unmarked_submission


def _source(xmlns, scalar):
    def ids(value):
        # Keep the conjunction in one predicate, as in a typed case target or link.
        return f"instance('casedb')/casedb/case[@case_id = {value} and @case_type = 'person']/@case_id"

    numeric = ids("/data/a/case/update/total")
    if scalar:
        index = '<index><parent case_type="person" relationship="child"/></index>'
        fields = ""
        binds = f'<bind nodeset="/data/a/case/index/parent" calculate="{numeric}"/>'
    else:
        index = ""
        fields = "<numeric_ids/><text_ids/>"
        binds = f"""<bind nodeset="/data/numeric_ids" type="xsd:string" calculate="join(' ', {numeric})"/>
        <bind nodeset="/data/text_ids" type="xsd:string" calculate="join(' ', {ids('/data/amount')})"/>"""

    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="{VELLUM}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Lookup</h:title><model>
        <instance><data xmlns="{xmlns}" name="Lookup" uiVersion="1" version="1">
          <amount/><price/><a vellum:role="SaveToCase" vellum:case_type="visit">
            <case xmlns="{CASE}" case_id="" date_modified="" user_id="">
              <create><case_type/><case_name/><owner_id/></create><update><total/><cost/></update>{index}
            </case>
          </a>{fields}
        </data></instance>
        <instance src="jr://instance/casedb" id="casedb"/>
        <bind nodeset="/data/amount" type="xsd:string"/>
        <bind nodeset="/data/price" type="xsd:double"/>
        <setvalue event="xforms-ready" ref="/data/a/case/@case_id" value="uuid()"/>
        <bind nodeset="/data/a/case/@date_modified" type="xsd:dateTime" calculate="/data/meta/timeEnd"/>
        <bind nodeset="/data/a/case/@user_id" calculate="/data/meta/userID"/>
        <bind nodeset="/data/a/case/create/case_type" calculate="'visit'"/>
        <bind nodeset="/data/a/case/create/case_name" calculate="'Visit'"/>
        <bind nodeset="/data/a/case/create/owner_id" calculate="/data/meta/userID"/>
        <bind nodeset="/data/a/case/update/total" calculate="number(/data/amount)"/>
        <bind nodeset="/data/a/case/update/cost" calculate="/data/a/case/update/total * /data/price"/>
        {binds}
        <itext><translation lang="en" default="">
          <text id="amount-label"><value>Amount</value></text>
          <text id="price-label"><value>Price</value></text>
        </translation></itext>
      </model></h:head>
      <h:body>
        <input ref="/data/amount"><label ref="jr:itext('amount-label')"/></input>
        <input ref="/data/price"><label ref="jr:itext('price-label')"/></input>
      </h:body>
    </h:html>"""


@pytest.mark.parametrize("scalar", [False, True], ids=["join", "scalar"])
def test_numeric_case_lookup(hq, core_runner, tmp_path, scalar):
    with hq_check(CONFIGURATION) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, _source(form.xmlns, scalar), "compare numeric and text case lookups")
        with admitted(core_runner, _built_archive(state, app_id, record, tmp_path)) as opened:
            assert opened["admitted"], opened["problems"]
            for people, numeric_ids, text_ids, price, cost in (
                (["0317", "318"], ["0317"], [], None, ""),
                (["317"], ["317"], ["317"], "2.5", "792.5"),
                (["0317", "317"], ["0317", "317"], ["317"], "0.0", "0"),
            ):
                restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                restore.remove(restore.find(f"{{{CASE}}}case"))
                for key in people:
                    restore.append(etree.fromstring(_case(key, _create("person", "Person")).encode()))
                answers = {"/data/amount": "317", "/data/price": price}
                run = _survey_run(core_runner, opened["app"], form, answers, restore=etree.tostring(restore))
                step = form_step(run)
                if scalar and len(numeric_ids) > 1:
                    assert run["end"] == "form-error", run
                    error = step["error"]
                    assert error["class"] == "org.javarosa.xpath.XPathTypeMismatchException", error
                    assert "XPath nodeset has more than one node" in error["message"], error
                    continue
                assert run["end"] == "submitted", (people, run)
                data = etree.fromstring(step["submission"].encode())
                case = data.find("{*}a/{*}case")
                key = case.get("case_id")
                [device] = etree.fromstring(step["caseDb"].encode()).xpath("case[@case_id=$key]", key=key)
                assert data.findtext("{*}amount") == case.findtext("{*}update/{*}total") == "317"
                assert data.findtext("{*}price") == (price or "")
                # A blank Decimal makes the product NaN. Core keeps the cost leaf empty.
                assert case.findtext("{*}update/{*}cost") == device.findtext("cost") == cost
                if scalar:
                    [expected] = numeric_ids
                    assert case.findtext("{*}index/{*}parent") == expected
                    [parent] = device.findall("index/parent")
                    assert (parent.text, parent.get("case_type")) == (expected, "person")
                else:
                    assert sorted(data.findtext("{*}numeric_ids").split()) == numeric_ids, people
                    assert data.findtext("{*}text_ids").split() == text_ids, people
                    submission, generated = unmarked_submission(run)
                    applied = operations.process_case_blocks(state, submission)
                    assert applied.refusal is None, applied.refusal
                    assert applied.touched[generated.get(key, key)].case.case_json == {"total": "317", "cost": cost}
