"""A repeated create can take a number from its row's previous Save to Case block."""

from dataclasses import replace

from lxml import etree

from proof.core.artifacts import XFORMS
from proof.core.test_session import form_step
from proof.editors import vellum
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_type_expression import (
    CASE, CONFIGURATION, VELLUM, _built_archive, _publish_one_form_app,
)
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_questions import BASE
from proof.matrix.variants.questions import _block
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

TOTAL = "/data/rows/a/case/update/total"
VISIT_ID = "/data/rows/b/case/@case_id"
EXPECTED = {
    "317": {"matched": "yes", "label": "ID-317"},
    "3000000000": {"matched": "no", "label": "ID-3.0E9"},
}


def _create(name, kind, case_id, writes):
    fields = "".join(f"<{key}/>" for key in writes)
    calculations = {
        "create/case_type": f"'{kind}'",
        "create/case_name": f"'{kind.title()}'",
        "create/owner_id": "/data/meta/userID",
        **{f"update/{key}": value for key, value in writes.items()},
    }
    return _block(
        name, kind, f"<create><case_type/><case_name/><owner_id/></create><update>{fields}</update>",
        case_id, [(path, f'calculate="{value}"') for path, value in calculations.items()], group="/data/rows",
    )


def _source(xmlns):
    a, first = _create("a", "household", "uuid()", {"total": "number(/data/rows/amount)"})
    b, second = _create("b", "visit", TOTAL, {
        "matched": "if(/data/rows/copy = '0317', 'yes', 'no')",
        "label": "concat('ID-', /data/rows/copy)",
    })
    return f"""<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="{XFORMS}"
      xmlns:jr="http://openrosa.org/javarosa" xmlns:vellum="{VELLUM}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
      <h:head><h:title>Visits</h:title><model>
        <instance><data xmlns="{xmlns}" name="Visits" uiVersion="1" version="1">
          <count/><rows jr:template=""><note/><amount/><copy/>{a}{b}</rows>
        </data></instance>
        <bind nodeset="/data/count" type="xsd:int"/>
        <bind nodeset="/data/rows/note" type="xsd:string"/>
        <bind nodeset="/data/rows/amount" type="xsd:string" calculate="if(position(..) = 0, '317', '3000000000')"/>
        <bind nodeset="/data/rows/copy" type="xsd:string" calculate="{VISIT_ID}"/>
        {first}{second}
        <itext><translation lang="en" default="">
          <text id="count-label"><value>Number of visits</value></text>
          <text id="rows-label"><value>Visits</value></text>
          <text id="note-label"><value>Note</value></text>
        </translation></itext>
      </model></h:head>
      <h:body><input ref="/data/count"><label ref="jr:itext('count-label')"/></input>
        <group ref="/data/rows"><label ref="jr:itext('rows-label')"/>
          <repeat nodeset="/data/rows" jr:count="/data/count" jr:noAddRemove="true()">
            <input ref="/data/rows/note"><label ref="jr:itext('note-label')"/></input>
          </repeat>
        </group>
      </h:body>
    </h:html>"""


def test_repeated_create_copies_a_numeric_case_id(hq, core_runner, editor_driver, tmp_path):
    from corehq.apps.receiverwrapper.util import submit_form_locally
    from corehq.form_processor.models import CommCareCase

    config = replace(CONFIGURATION, flags=BASE.configuration.flags)
    with hq_check(config) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, _source(form.xmlns), "copy each visit's calculated case ID")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        source = etree.fromstring(saved.stored_source.encode())
        for path, kind, formula in (
            (TOTAL, None, "number(/data/rows/amount)"),
            (VISIT_ID, None, TOTAL),
            ("/data/rows/copy", "xsd:string", VISIT_ID),
        ):
            [bind] = source.xpath("//*[local-name()='bind' and @nodeset=$path]", path=path)
            assert (bind.get("type"), bind.get("calculate")) == (kind, formula), bind.attrib

        def observe(stage):
            current = operations.held_app(state, app_id).get_form(form.unique_id)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                run = _survey_run(core_runner, opened["app"], current, {"/data/count": "2"})
            assert run["end"] == "submitted", (stage, run)
            submission, _ = unmarked_submission(run)
            rows = etree.fromstring(submission).findall("{*}rows")
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            for row, (digits, values) in zip(rows, EXPECTED.items(), strict=True):
                [household, visit] = row.iter(f"{{{CASE}}}case")
                assert row.findtext("{*}amount") == household.findtext("{*}update/{*}total") == digits
                assert visit.get("case_id") == row.findtext("{*}copy") == digits
                # Core submits digits but uses the number for equality and concat().
                assert {key: visit.findtext(f"{{*}}update/{{*}}{key}") for key in values} == values
                [case] = device.xpath("case[@case_id=$key]", key=digits)
                assert {key: case.findtext(key) for key in values} == values
            return submission

        observe("hq-source")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        review = republish_linked_form(
            author, replace(BASE, configuration=config, declaration=None), app_id, 0, 0,
            "/data/count", "repeated-numeric-id-copy",
        )
        observe("nova-published")
        doc = review()
        [held] = doc["forms"].values()
        [household, visit] = held["caseOperations"]
        assert household["forEach"] == visit["forEach"]
        assert visit["target"]["kind"] == "new"
        assert visit["target"]["expr"]["term"]["node"] == {
            "kind": "form-case-effect", "operation": household["uuid"], "facet": {"role": "property", "name": "total"},
        }
        [copy] = [field for field in doc["fields"].values() if field["id"] == "copy"]
        assert copy["kind"] == "hidden" and copy["calculate"]["term"]["node"] == {
            "kind": "form-case-effect", "operation": visit["uuid"], "facet": {"role": "case-id"},
        }
        submission = observe("reopened")
        with hq_redis.shared(None), state.committing(), state.operation("submit-repeated-numeric-id-copy", submission):
            submit_form_locally(instance=submission, domain=state.domain)
            for digits, values in EXPECTED.items():
                stored = CommCareCase.objects.get_case(digits, state.domain)
                assert (stored.type, stored.name, stored.case_json) == ("visit", "Visit", values)
