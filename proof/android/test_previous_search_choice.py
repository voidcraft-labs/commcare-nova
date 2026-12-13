"""Previous drops only the visit being reviewed after a standalone Search.

SessionFrame.java::rewindToMarkAndSet supplies the clinic for the first choice.
HQ's workflow.py::EndOfFormNavigationWorkflow._get_static_stack_frame keeps
that choice and the prior visit. Read both IDs from the next form's own write
so returning to a similar-looking list with the wrong choices cannot pass.
"""

import pytest
from lxml import etree

from proof.android import observe
from proof.android.navigation import nav
from proof.editors.test_advanced_index_identifier import _worker_case, _worker_database
from proof.formplayer import hq as formplayer
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops, registry  # noqa: F401 (load the bases through the registry)
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source, new_advanced_module
from proof.matrix.bases.hq_expressions import declare_instances
from proof.matrix.bases.search import field, save_search
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

VISITS = ["visit-1", "visit-2", "visit-3"]
CLINICS = ["clinic-1", "clinic-2"]
CASE = "{http://commcarehq.org/case/transaction/v2}"


def _review(name):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(name)
    form.new_question("note", "Review note")
    for tag in ("searched", "prior"):
        form.new_question(f"{tag}_id", None, None, calculate=f"instance('commcaresession')/session/data/case_id_{tag}")
    declare_instances(form, (("commcaresession", "jr://instance/session"),))
    return form.tostring(xml_declaration=True).decode()


def _author(state):
    from corehq.apps.app_manager.const import WORKFLOW_PREVIOUS
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, LoadUpdateAction

    author = Authoring(state, {}, "previous-search", operation=state.operation)
    app_id = _pages.new_app(author)
    new_advanced_module(author, app_id, "Visits")
    ops.upload_form_source(author, app_id, 0, 0, _review, "review")
    # A sibling with no case choice puts the form command before all three choices.
    _pages.new_form(author, app_id, 0)
    ops.upload_form_source(author, app_id, 0, 1, _source(("note", "Other note", "string")), "other")

    def configure(app):
        menu = app.get_module(0)
        menu.case_type = "visit"
        review = menu.get_form(0)
        review.post_form_workflow = WORKFLOW_PREVIOUS
        review.actions.load_update_cases = [
            LoadUpdateAction(case_tag=tag, case_type="visit", details_module=menu.unique_id)
            for tag in ("searched", "prior", "review")
        ]
        review.actions.load_update_cases[-1].case_properties = {
            key: ConditionalCaseUpdate(question_path=f"/data/{key}") for key in ("searched_id", "prior_id")
        }

    _pages.change_app_model(author, app_id, "review a third choice", configure)
    _pages.save_module_attributes(author, app_id, 0, [("additional_case_types", "clinic")], "include clinics")
    save_search(author, app_id, 0, fields=[field("case_name", "Name", default_value="'Visit'")])
    return app_id


def test_previous_keeps_the_searched_clinic_and_prior_visit(hq, android_walk_evidence):
    config = Configuration(case_search_enabled=True, flags={"SYNC_SEARCH_CASE_CLAIM", "CASE_SEARCH_ADVANCED"})
    database = _worker_database(
        *(_worker_case(key, "visit", "Visit") for key in VISITS),
        *(_worker_case(key, "clinic", "Visit") for key in CLINICS),
    )
    local = ["m0", "m0-f0"]
    results = [*local, "@action:0"]
    path = [*results, "@case:clinic-2", "@case:visit-1", "@case:visit-2"]
    blobs, sent = Blobs(), []
    with hq_check(config) as (state, _):
        with formplayer.serve(state, None, _author(state), database=database, platforms={"android"}) as served:
            record = nav(served, blobs, label="previous-search", archive=observe.release_archive(served),
                         paths=[local, results, path], sent=sent)
    worker, exchanges = blobs.get_json(record["answer"]), blobs.get_json(record["hq"])
    android_walk_evidence({"worker": worker, "hq": exchanges, "sent": [xml.decode() for xml in sent]})
    assert worker["install"] == "Installed" and worker["signIn"].startswith("Success("), worker
    walks = worker["navs"]
    for walk in walks.values():
        assert "raised" not in walk, walk
    assert sorted(walks["path:" + "/".join(local)]["steps"][-1]["list"]["order"]) == VISITS
    assert sorted(walks["path:" + "/".join(results)]["steps"][-1]["list"]["order"]) == CLINICS + VISITS
    name = "path:" + "/".join(path)
    [request] = [item for item in exchanges if item["walk"] == name and item["url_name"] in formplayer.SEARCHES]
    assert request["status"] == 200, request
    steps = walks[name]["steps"]
    forms = [i for i, step in enumerate(steps) if "form" in step]
    assert len(forms) >= 2, steps
    action, searched, prior, review = [step for step in steps[:forms[0]] if "list" in step]
    assert action["session"]["datum"] == "case_id_searched" and action["list"]["took"] == 0, action
    assert [step["list"]["chose"] for step in (searched, prior, review)] == ["clinic-2", "visit-1", "visit-2"]
    assert [step["session"]["datum"] for step in (prior, review)] == ["case_id_prior", "case_id_review"]

    expected = {"searched_id": "clinic-2", "prior_id": "visit-1"}
    for index, xml in zip(forms, sent, strict=True):
        opened, again = steps[index:index + 2]
        assert opened["session"]["command"] == "m0-f0" and opened["form"]["loaded"], opened
        saved = opened["form"]["saved"]
        assert saved["finishing"] and saved["resultCode"] == -1, saved
        assert again["session"]["datum"] == "case_id_review", again
        assert sorted(again["list"]["order"]) == VISITS and again["list"]["chose"] == "visit-2", again
        [block] = etree.fromstring(xml).iter(f"{CASE}case")
        assert block.get("case_id") == "visit-2", xml
        assert {etree.QName(node).localname: node.text for node in block.find(f"{CASE}update")} == expected, xml
        cases = {case["id"]: case for case in saved["cases"]}
        for row in database.cases:
            case = cases[row.case_id]
            assert case["type"] == row.case_type and case["name"] == row.name and not case["closed"], case
            assert case["owner"] == row.owner_id and not case["indices"], case
            # Case.java::getProperties also holds the owner and last-modified timestamp.
            for key, value in expected.items():
                assert case["properties"].get(key) == (value if row.case_id == "visit-2" else None), case
