"""A number copied through a Save to Case name and a Hidden Value stays numeric in Core."""

from copy import deepcopy
from dataclasses import replace

from lxml import etree

from proof.core.artifacts import XFORMS
from proof.core.test_session import form_step
from proof.editors import vellum
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_remaining_save_to_case import _survey_run
from proof.editors.test_save_to_case_type_expression import (
    CASE, CONFIGURATION, VELLUM, _built_archive, _publish_one_form_app, _source,
)
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_questions import BASE
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

HOUSEHOLD = "/data/open_household/case"
VISIT = "/data/make_case/case"
DIGITS = "3000000000"
CALCULATIONS = {
    f"{HOUSEHOLD}/update/total": "number(/data/selection)",
    f"{VISIT}/create/case_name": f"{HOUSEHOLD}/update/total",
    "/data/copy": f"{VISIT}/create/case_name",
    f"{VISIT}/update/label": "concat('ID-', /data/copy)",
    f"{VISIT}/update/matched": "if(/data/copy = '03000000000', 'yes', 'no')",
}


def _copy_source(xmlns):
    root = etree.fromstring(_source(xmlns, "'visit'").encode())
    model = root.find(f".//{{{XFORMS}}}model")
    [data] = model.find(f"{{{XFORMS}}}instance")
    visit = data.find(f"{{{xmlns}}}make_case")
    household = deepcopy(visit)
    household.tag = f"{{{xmlns}}}open_household"
    household.set(f"{{{VELLUM}}}case_type", "household")
    visit.addprevious(household)
    for node in list(model):
        attr = "ref" if node.tag == f"{{{XFORMS}}}setvalue" else "nodeset"
        path = node.get(attr, "")
        if path.startswith(VISIT + "/"):
            first = deepcopy(node)
            first.set(attr, HOUSEHOLD + path.removeprefix(VISIT))
            if path.endswith("/case_type"):
                first.set("calculate", "'household'")
            node.addprevious(first)
    data.insert(1, etree.Element(f"{{{xmlns}}}copy"))
    for block, keys in ((household, ["total"]), (visit, ["label", "matched"])):
        [case] = block
        update = etree.SubElement(case, f"{{{CASE}}}update")
        for key in keys:
            etree.SubElement(update, f"{{{CASE}}}{key}")
    for path, expression in CALCULATIONS.items():
        if path.endswith("/case_name"):
            [bind] = model.xpath("./*[@nodeset=$path]", path=path)
        else:
            bind = etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=path)
        if path == "/data/copy":
            bind.set("type", "xsd:string")
        bind.set("calculate", expression)
    return etree.tostring(root, encoding="unicode")


def test_raw_create_name_carries_the_number_into_the_next_calculation(hq, core_runner, editor_driver, tmp_path):
    from corehq.apps.receiverwrapper.util import submit_form_locally
    from corehq.form_processor.models import CommCareCase

    config = replace(CONFIGURATION, flags=BASE.configuration.flags)
    base = replace(BASE, configuration=config, declaration=None)
    with hq_check(config) as (state, record):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, _copy_source(form.xmlns), "copy a numeric case name")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved

        def observe(stage):
            current = operations.held_app(state, app_id).get_form(form.unique_id)
            source = etree.fromstring(current.source.encode())
            for path, calculation in CALCULATIONS.items():
                [bind] = source.xpath("//*[local-name()='bind' and @nodeset=$path]", path=path)
                assert bind.get("calculate") == calculation, (stage, path, bind.attrib)
                assert bind.get("type") == ("xsd:string" if path == "/data/copy" else None)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                run = _survey_run(core_runner, opened["app"], current, {"/data/selection": DIGITS})
            assert run["end"] == "submitted", (stage, run)
            step = form_step(run)
            root = etree.fromstring(step["submission"].encode())
            assert root.findtext("{*}selection") == root.findtext("{*}copy") == DIGITS
            device = etree.fromstring(step["caseDb"].encode())
            submission, generated = unmarked_submission(run)
            applied = operations.process_case_blocks(state, submission)
            assert applied.refusal is None, applied.refusal
            # Recalculate.wrapData keeps LongData through both copies. The submission uses digits,
            # but XPathPathExpr reads a Double for concat() and for equality with the padded text.
            expected = {}
            for block, kind, name, properties in (
                ("open_household", "household", "Case from calculation", {"total": DIGITS}),
                ("make_case", "visit", DIGITS, {"label": "ID-3.0E9", "matched": "yes"}),
            ):
                [transaction] = root.findall(f"{{*}}{block}/{{{CASE}}}case")
                key = transaction.attrib["case_id"]
                assert transaction.findtext(f"{{{CASE}}}create/{{{CASE}}}case_name") == name
                [update] = transaction.findall(f"{{{CASE}}}update")
                assert {leaf.tag: leaf.text for leaf in update} == {f"{{{CASE}}}{k}": v for k, v in properties.items()}
                [row] = device.xpath("case[@case_id=$key]", key=key)
                assert (row.get("case_type"), row.findtext("case_name")) == (kind, name)
                assert {k: row.findtext(k) for k in properties} == properties
                expected[generated.get(key, key)] = (kind, name, properties)
            assert len(expected) == 2
            assert {key: (row.case.type, row.case.name, row.case.case_json)
                    for key, row in applied.touched.items()} == expected
            return submission, expected

        observe("hq-source")
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        review = republish_linked_form(author, base, app_id, 0, 0, "/data/selection", "numeric-name-copy")
        observe("nova-published")
        doc = review()
        [held] = doc["forms"].values()
        [household, visit] = held["caseOperations"]
        assert visit["placement"]["createScalars"]["rawName"] is True
        assert visit["name"]["term"]["node"] == {
            "kind": "form-case-effect", "operation": household["uuid"], "facet": {"role": "property", "name": "total"},
        }
        [copy] = [field for field in doc["fields"].values() if field["id"] == "copy"]
        assert copy["kind"] == "hidden" and copy["calculate"]["term"]["node"] == {
            "kind": "form-case-effect", "operation": visit["uuid"], "facet": {"role": "case-name"},
        }
        submission, expected = observe("hq-edited")
        # Core reuses the same generated IDs across runs. Persist the final instance once.
        with hq_redis.shared(None), state.committing(), state.operation("submit-numeric-name-copy", submission):
            submit_form_locally(instance=submission, domain=state.domain)
            for key, values in expected.items():
                stored = CommCareCase.objects.get_case(key, state.domain)
                assert (stored.type, stored.name, stored.case_json) == values
