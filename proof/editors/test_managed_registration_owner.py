"""A Save to Case calculation reads the registration's owner update, even before case processing."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.artifacts import XFORMS
from proof.core.test_session import form_step
from proof.editors import pages
from proof.editors.conftest import write_evidence
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_remaining_save_to_case import CASE, _survey_run
from proof.editors.test_save_to_case_type_expression import CONFIGURATION, _built_archive, _source
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import BASE
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission

OWNER = "/data/proposed_owner"
MATCH = "if(selected(/data/codes, if(/data/note = 'yes', /data/choice, /data/case/update/owner_id)), 'yes', 'no')"


def _registration(xmlns):
    # Only the visit is in the authored instance. HQ's XForm._create_casexml
    # appends the person's /data/case when building the registration.
    root = etree.fromstring(_source(xmlns, "'visit'").encode())
    [model] = root.iter(f"{{{XFORMS}}}model")
    [data] = root.iter(f"{{{xmlns}}}data")
    [body] = root.xpath("//*[local-name()='body']")
    [visit] = data.findall(f"{{{xmlns}}}make_case")
    etree.cleanup_namespaces(
        data, top_nsmap={"jrm": "http://dev.commcarehq.org/jr/xforms"}, keep_ns_prefixes=["jrm"],
    )
    for tag, name, title in (
        ("input", "note", "Use the chosen code?"),
        ("input", "proposed_owner", "Proposed owner"),
        ("select1", "choice", "Chosen code"),
        ("select", "codes", "Eligible codes"),
    ):
        path = f"/data/{name}"
        visit.addprevious(etree.Element(f"{{{xmlns}}}{name}"))
        control = etree.SubElement(body, f"{{{XFORMS}}}{tag}", ref=path)
        etree.SubElement(control, f"{{{XFORMS}}}label").text = title
        if tag == "input":
            bind = etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=path, type="xsd:string")
            if path == OWNER:
                bind.set("relevant", "/data/note != 'hide'")
        else:
            for value in ("red", "blue"):
                item = etree.SubElement(control, f"{{{XFORMS}}}item")
                etree.SubElement(item, f"{{{XFORMS}}}label").text = value.title()
                etree.SubElement(item, f"{{{XFORMS}}}value").text = value
    return etree.tostring(root, encoding="unicode")


def _submissions(state, core_runner, app, form, mode, stage):
    evidence = []
    # A select answer is a one-based position. The single choice is always blue.
    # XPathSelectedFunc.multiSelected matches two blank strings. An absent
    # owner update also reads as blank, even when the created owner stays '-'.
    # XFormCaseBlock.add_case_updates compares the answer with the absent
    # property of the newly allocated ID in edit mode.
    blank = "" if mode == "always" else None
    for note, owner, positions, codes, update, matched in (
        ("no", "red", "1", "red", "red", "yes"),
        ("no", "red", "2", "blue", "red", "no"),
        ("yes", "red", "2", "blue", "red", "yes"),
        ("no", None, None, "", blank, "yes"),
        ("hide", None, None, "", None, "yes"),
    ):
        answers = {
            "/data/selection": "Alex", "/data/note": note, OWNER: owner,
            "/data/choice": "2", "/data/codes": positions,
        }
        run = _survey_run(core_runner, app, form, answers)
        assert run["end"] == "submitted", (stage, answers, run)
        step = form_step(run)
        submission, generated = unmarked_submission(run)
        root = etree.fromstring(submission)
        [person] = root.findall(f"{CASE}case")
        [visit] = root.findall(f"{{*}}make_case/{CASE}case")
        assert tuple(root.findtext(f"{{*}}{field}") for field in ("note", "proposed_owner", "choice", "codes")) == (
            note, None if note == "hide" else owner or "", "blue", codes,
        ), (stage, answers, submission)
        assert person.findtext(f"{CASE}create/{CASE}case_name") == "Alex"
        assert person.findtext(f"{CASE}create/{CASE}owner_id") == "-"
        assert person.findtext(f"{CASE}update/{CASE}owner_id") == update, (stage, answers, submission)
        assert visit.findtext(f"{CASE}update/{CASE}matched") == matched, (stage, answers, submission)

        marked = etree.fromstring(step["submission"].encode())
        device = etree.fromstring(step["caseDb"].encode())
        applied = operations.process_case_blocks(state, submission)
        assert applied.refusal is None and len(applied.touched) == 2, applied

        def records(path, block, case_type):
            [transaction] = marked.findall(path)
            key = transaction.attrib["case_id"]
            assert generated.get(key, key) == block.attrib["case_id"]
            [row] = device.xpath("case[@case_id=$key]", key=key)
            received = applied.touched[block.attrib["case_id"]].case
            assert row.get("case_type") == received.type == case_type
            return row, received

        local, server = records(f"{CASE}case", person, "person")
        # CaseXmlParser.updateCase keeps an explicit blank. HQ's
        # SqlCaseUpdateStrategy falls back to the submitter only for that blank.
        assert person.attrib["user_id"] == "test_uuid"
        assert local.get("owner_id") == ("-" if update is None else update)
        assert server.owner_id == (person.attrib["user_id"] if update == "" else update or "-")
        local_visit, server_visit = records(f"{{*}}make_case/{CASE}case", visit, "visit")
        assert local_visit.findtext("matched") == server_visit.case_json["matched"] == matched
        evidence.append({
            "submission": submission.decode(), "deviceOwner": local.get("owner_id"),
            "hqOwner": server.owner_id, "matched": server_visit.case_json["matched"],
        })
    write_evidence(f"managed-registration-owner-{mode}-{stage}", evidence)


@pytest.mark.parametrize("mode", ["always", "edit"])
def test_registration_owner_update_supplies_a_save_to_case_choice(hq, core_runner, editor_driver, tmp_path, mode):
    config = replace(CONFIGURATION, flags=BASE.configuration.flags)
    base = replace(BASE, configuration=config)
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Visit assignments")
        _pages.new_case_module(author, app_id, name="People", case_type="person")
        _pages.delete_form(author, app_id, 0, 1)
        original = operations.held_app(state, app_id).get_module(0).get_form(0)
        _patched(state, app_id, original.unique_id, _registration(original.xmlns), "owner and visit codes")
        _pages.save_case_management(author, app_id, 0, 0, diff={
            "open_case": {"add": [{"question_path": "/data/selection", "update_mode": "always"}]},
            "update_case": {"add": {"owner_id": [{"question_path": OWNER, "update_mode": mode}]}},
        })
        saved = ops.builder_save(author, app_id, 0, 0, edit={
            "way": "builder-model", "path": "/data/make_case", "property": "createProperty",
            "value": {"matched": {"calculate": MATCH}},
        })
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        assert not saved.question_errors() and not saved.form_errors, saved
        source = etree.fromstring(saved.stored_source.encode())
        [bind] = source.xpath("//*[local-name()='bind' and @nodeset='/data/make_case/case/update/matched']")
        assert bind.get("calculate") == MATCH

        def observe(stage):
            page = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, original.unique_id)
            assert page.save and page.save.status == 200 and not page.refused, page
            form = operations.held_app(state, app_id).get_form(original.unique_id)
            assert form.xmlns == original.xmlns
            mapping = form.actions.update_case.update["owner_id"]
            assert (mapping.question_path, mapping.update_mode) == (OWNER, mode)
            with admitted(core_runner, _built_archive(state, app_id, record, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                _submissions(state, core_runner, opened["app"], form, mode, stage)

        observe("source")
        review = republish_linked_form(author, base, app_id, 0, 0, "/data/note", f"registration-owner-{mode}")
        observe("published")
        doc = review()
        [registration] = doc["forms"].values()
        [own] = [change for change in registration["caseOperations"] if change["action"] == "own"]
        assert own["placement"] == {"kind": "basic", "slot": "own"}
        assert own.get("ownerOnlyIfChanged", False) is (mode == "edit")
        [visit] = [change for change in registration["caseOperations"] if change["action"] == "create"]
        [write] = visit["writes"]
        assert write["property"] == "matched"
        condition = write["value"]["cond"]
        assert condition["kind"] == "multi-select-contains"
        [token] = condition["values"]
        assert token["kind"] == "if"
        assert token["else"]["term"]["node"] == {
            "kind": "form-case-effect", "operation": own["uuid"], "facet": {"role": "property", "name": "owner_id"},
        }
        observe("edited")
