"""A Basic form links to Add note in another Basic menu, carrying the job implicitly.

HQ's WorkflowHelper.get_frame_children puts case_id before the form command.
MenuSessionFactory.rebuildSessionFromFrame checks the job after submission.
If it just closed, the replay stops before Add note. Choosing another job
then needs a command even though Notes has only one form.
"""

import pytest
from lxml import etree

from proof.editors.test_advanced_index_identifier import _worker_case, _worker_database
from proof.formplayer.hq import serve
from proof.formplayer.test_form_link_unhanded_create import CASE_NS, SESSION
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source
from proof.webapps import steps
from proof.webapps.session import Session

CHECK = "Check job"
NOTE = "Add note"
JOBS = ("valve", "pipe")


def _author(state):
    author = Authoring(state, {}, "basic-job-link", operation=state.operation)
    app_id = _pages.new_app(author)
    _pages.turn_web_apps_on(author, app_id)
    for menu, name in enumerate(("Jobs", "Notes")):
        _pages.new_case_module(author, app_id, name=name, case_type="job")
        _pages.delete_form(author, app_id, menu, 0)  # Remove Registration to make each menu case-first.
    _pages.new_form(author, app_id, 0, case_action="update")
    for menu, index, title, field in ((0, 0, CHECK, "done"), (0, 1, "Inspect", "inspection"), (1, 0, NOTE, "note")):
        _pages.save_form_attributes(author, app_id, menu, index, [("name", title)], title)
        ops.upload_form_source(author, app_id, menu, index, _source((field, title, "string")), field)

    def close_if_done(actions):
        actions["close_case"]["condition"] = {
            "type": "if", "question": "/data/done", "operator": "=", "answer": "yes",
        }

    _pages.save_case_management(author, app_id, 0, 0, change=close_if_done, what="close completed jobs")
    _pages.save_case_actions(author, app_id, 1, 0, updates={"note": "/data/note"})
    notes = operations.held_app(state, app_id).get_module(1)
    _pages.save_form_attributes(author, app_id, 0, 0, [
        ("post_form_workflow", "form"), ("form_links_xpath_expressions", "true()"),
        ("form_links_form_ids", f"{notes.unique_id}.{notes.get_form(0).unique_id}"),
        ("datums_json", "[]"), ("post_form_workflow_fallback", "default"),
    ], "link directly to Add note")
    return app_id


def _replace_job():
    # Keep the actual landing and the replacement screen if the client takes a different path.
    return [
        {"mark": True},
        *steps.click("#case-list-search-button", visible=True, within=steps.WITHIN_MS, or_skip_to="end"),
        {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
        *steps.arrive(any_screen=True), steps.SCREEN,
        *steps.click("#menu-region [id='row-pipe']", within=steps.WITHIN_MS, or_skip_to="end"),
        {"mark": True},
        *steps.click(steps.CONTINUE, visible=True, within=steps.WITHIN_MS, or_skip_to="end"),
        {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
        *steps.arrive(any_screen=True), steps.SCREEN,
        *steps.click(steps.MENU_ROW, NOTE, within=steps.WITHIN_MS, or_skip_to="end"),
    ]


@pytest.mark.parametrize("done", ["no", "yes"], ids=["open", "closed"])
def test_basic_link_rechecks_the_job_before_opening_add_note(hq, formplayer_runner, editor_driver, evidence, done):
    from corehq.form_processor.models import CommCareCase

    closed = done == "yes"
    database = _worker_database(*(_worker_case(key, "job", key) for key in JOBS))
    with hq_check(Configuration(privileges={"CLOUDCARE", "FORM_LINK_WORKFLOW"})) as (state, _):
        app_id = _author(state)
        app = operations.held_app(state, app_id)
        suite = etree.fromstring(app.create_suite())
        [link] = app.get_module(0).get_form(0).form_links
        assert not link.datums
        [frame] = suite.xpath("./entry[command/@id='m0-f0']/stack/create")
        assert [(node.tag, node.get("id"), node.get("value")) for node in frame] == [
            ("command", None, "'m1'"), ("datum", "case_id", SESSION + "case_id"), ("command", None, "'m1-f0'"),
        ], etree.tostring(frame)
        [choice] = suite.xpath("./entry[command/@id='m1-f0']/session/datum[@nodeset]")
        assert choice.get("id") == "case_id" and choice.get("autoselect") != "true", etree.tostring(choice)
        assert choice.get("detail-select") and choice.get("detail-confirm"), etree.tostring(choice)

        with (
            serve(state, None, app_id, runner=formplayer_runner, database=database) as release,
            release.run("basic-job-link"),
        ):
            form, settle = steps.arrive(form=True)
            run = Session(release, editor_driver)._run([
                *steps.open_app(app.name), *steps.choose("Jobs"), *steps.arrive(["0"]), steps.SCREEN,
                *steps.select_case("valve"), *steps.arrive(["0", "valve"]),
                *steps.choose(CHECK), *steps.arrive(form=True),
                *steps.answer("0", done), *steps.submit_and_land(), steps.SCREEN,
                *(_replace_job() if closed else []),
                {**form, "within": steps.WITHIN_MS, "orSkipTo": "end"}, settle, steps.SCREEN,
                *steps.answer("0", "Reviewed"), *steps.submit_and_land(), {"label": "end"},
            ], release.acting, deadline=180)
            answers = [exchange.json() for exchange in run.answered("submit-all")]
            navigation = []
            for exchange in run.answered("navigate_menu"):
                request = exchange.request_json()
                if (request.get("selections") or [])[:1] == ["1"]:
                    navigation.append((request, exchange.json()))
            sent = [receipt.instance for receipt in release.hq.submissions]
            saved = {}
            for key in JOBS:
                case = CommCareCase.objects.get_case(key, release.domain)
                saved[key] = (case.closed, case.case_json.get("note"))
            evidence("basic-job-link", {
                "suite": etree.tostring(suite, encoding="unicode"), "screens": run.screens,
                "answers": answers, "navigation": navigation, "sent": [xml.decode() for xml in sent], "saved": saved,
            })

    assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
    assert len(run.screens) == (5 if closed else 3), (run.screens, answers)
    before, linked, *retry, opened = run.screens
    assert {row["id"] for row in before["list"]["rows"]} == {f"row-{key}" for key in JOBS}
    landing = answers[0]["nextScreen"]
    if closed:
        assert screen_kind(landing) == "entities" and landing["entities"] == [], landing
        assert landing["selections"] == linked["route"]["selections"] == ["1"], linked
        assert linked["list"]["rows"] == [] and linked["list"]["empty"]["visible"], linked
        listed, replaced = retry
        (search, results), (selection, commands), *_ = navigation
        assert search["selections"] == listed["route"]["selections"] == ["1"] and search["search_text"] == ""
        assert [row["id"] for row in results["entities"]] == ["pipe"], results
        assert [row["id"] for row in listed["list"]["rows"]] == ["row-pipe"], listed
        assert selection["selections"] == replaced["route"]["selections"] == ["1", "pipe"], replaced
        assert screen_kind(commands) == "commands", commands
        assert [item["displayText"] for item in commands["commands"]] == [NOTE], commands
        assert [item["text"] for item in replaced["commands"]] == [NOTE], replaced
    else:
        assert screen_kind(landing) == "form" and linked["form"]["title"] == NOTE, linked
    assert opened["form"]["title"] == NOTE, opened
    assert [answer["status"] for answer in answers] == ["success", "success"], answers
    check, note = sent
    source = etree.fromstring(check)
    assert source.findtext("{*}done") == done
    closed_ids = [
        case.get("case_id") for case in source.iter(f"{CASE_NS}case") if case.find(f"{CASE_NS}close") is not None
    ]
    assert closed_ids == (["valve"] if closed else []), check
    [update] = etree.fromstring(note).iter(f"{CASE_NS}case")
    assert update.get("case_id") == ("pipe" if closed else "valve"), note
    assert saved == {
        "valve": (closed, None if closed else "Reviewed"),
        "pipe": (False, "Reviewed" if closed else None),
    }
