"""A link to Finish carries a clinic into a menu that only takes visits.

HQ's WorkflowHelper.get_frame_children puts the common visit before Finish
even with Browse, which _get_entries_datums excludes. Core's CommCareSession
checks every command in getDataNeededByAllEntries. Browse needs a different
datum, so MenuSessionFactory.rebuildSessionFromFrame can select Finish before
it rejects the clinic. Without Browse, CommCareSession.getNeededData still
asks for a command when Finish is the only form. The menu ID names no entry
and FormplayerPropertyManager.isAutoAdvanceMenu defaults to false. Two
eligible visits keep auto-selection from masking what the worker sees.
"""

from lxml import etree

from proof.formplayer import test_shared_entry_carried_case as carried
from proof.formplayer.hq import serve
from proof.formplayer.test_form_link_unhanded_create import SESSION
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source, new_advanced_module
from proof.webapps import steps
from proof.webapps.session import Session

FINISH = "Finish visit"
INSPECT = "Inspect visit"
VISIT_LIST = ["1"]


def _author(state, *, browse, single):
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, LoadUpdateAction

    author = Authoring(state, {}, "implicit-case-retry", operation=state.operation)
    app_id = _pages.new_app(author)
    _pages.turn_web_apps_on(author, app_id)
    _pages.new_case_module(author, app_id, name="Visits and clinics", case_type="visit")
    _pages.delete_form(author, app_id, 0, 0)
    ops.upload_form_source(author, app_id, 0, 0, _source(("note", "Opening note", "string")), "opening note")
    _pages.save_case_actions(author, app_id, 0, 0, updates={"opening_note": "/data/note"})
    _pages.save_module_attributes(author, app_id, 0, [("additional_case_types", "clinic")], "include clinics")

    new_advanced_module(author, app_id, "Completion")
    forms = [(FINISH, "final_note")]
    if not single:
        _pages.new_form(author, app_id, 1)
        forms.append((INSPECT, "comment"))
    for index, (title, field) in enumerate(forms):
        _pages.save_form_attributes(author, app_id, 1, index, [("name", title)], title)
        ops.upload_form_source(author, app_id, 1, index, _source((field, title, "string")), field)

    def configure(app):
        visits = app.get_module(1)
        visits.case_type = "visit"
        visits.auto_select_case = True
        visits.case_details.long.columns = []
        for form in visits.get_forms():
            form.actions.load_update_cases = [LoadUpdateAction(
                case_type="visit", case_tag="load_visit0", details_module=visits.unique_id,
            )]
        [load] = visits.get_form(0).actions.load_update_cases
        load.case_properties = {"final_note": ConditionalCaseUpdate(question_path="/data/final_note")}

    _pages.change_app_model(author, app_id, "use the same visit selection for every form", configure)
    if browse:
        _pages.save_module_attributes(author, app_id, 1, [
            ("case_list-show", "true"), ("case_list-label", "Browse"),
        ], "offer Browse beside Finish and Inspect")
    target = operations.held_app(state, app_id).get_module(1)
    _pages.save_form_attributes(author, app_id, 0, 0, [
        ("name", carried.START), ("post_form_workflow", "form"),
        ("form_links_xpath_expressions", f"{SESSION}case_id = '{carried.CLINIC}'"),
        ("form_links_form_ids", f"{target.unique_id}.{target.get_form(0).unique_id}"),
        ("datums_json", "[]"), ("post_form_workflow_fallback", "default"),
    ], "link the clinic to Finish without specifying any case")
    return app_id


def test_replacing_a_clinic_offers_both_visit_forms(hq, formplayer_runner, editor_driver, evidence):
    _check_retry(formplayer_runner, editor_driver, evidence, browse=False)


def test_replacing_a_clinic_still_offers_finish_when_it_is_the_only_form(
    hq, formplayer_runner, editor_driver, evidence,
):
    _check_retry(formplayer_runner, editor_driver, evidence, browse=False, single=True)


def test_browse_keeps_finish_selected_when_replacing_a_clinic(hq, formplayer_runner, editor_driver, evidence):
    _check_retry(formplayer_runner, editor_driver, evidence, browse=True)


def _check_retry(formplayer_runner, editor_driver, evidence, *, browse, single=False):
    visit_list = [*VISIT_LIST, "0"] if browse else VISIT_LIST
    followup_title = FINISH if single or browse else INSPECT
    choose_form = [] if browse else steps.click(
        steps.MENU_ROW, followup_title, within=steps.WITHIN_MS, or_skip_to="end",
    )
    # Keep the observed screen if a menu appears where the link should open a form.
    form, settle = steps.arrive(form=True)
    with hq_check(carried.BASE.configuration) as (state, _):
        app_id = _author(state, browse=browse, single=single)
        app = operations.held_app(state, app_id)
        mixed, completion = app.get_modules()
        opening_xmlns = mixed.get_form(0).xmlns
        followup_xmlns = completion.get_form(0 if followup_title == FINISH else 1).xmlns
        suite = etree.fromstring(app.create_suite())
        with (
            serve(state, None, app_id, runner=formplayer_runner, database=carried._database()) as release,
            release.run("implicit-case-retry"),
        ):
            run = Session(release, editor_driver)._run([
                *steps.open_app(app.name), *steps.choose(mixed.name["en"]), *steps.arrive(["0"]), steps.SCREEN,
                *steps.select_case(carried.CLINIC), *steps.arrive(["0", carried.CLINIC]),
                *steps.choose(carried.START), *steps.arrive(form=True),
                *steps.answer("0", "Ready"), *steps.submit_and_land(), steps.SCREEN,
                {"mark": True},
                *steps.click("#case-list-search-button", visible=True, within=steps.WITHIN_MS, or_skip_to="end"),
                {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
                *steps.arrive(any_screen=True), steps.SCREEN,
                {"mark": True},
                *steps.click(f"#menu-region [id='row-{carried.OTHER}']", within=steps.WITHIN_MS, or_skip_to="end"),
                {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
                *steps.arrive(any_screen=True), steps.SCREEN,
                *choose_form, {**form, "within": steps.WITHIN_MS, "orSkipTo": "end"}, settle,
                *steps.answer("0", "Reviewed"), *steps.submit_and_land(),
                {"label": "end"},
            ], release.acting, deadline=180)
            answers = [exchange.json() for exchange in run.answered("submit-all")]
            navigation = []
            for exchange in run.answered("navigate_menu"):
                request = exchange.request_json()
                if (request.get("selections") or [])[:1] == VISIT_LIST:
                    navigation.append({
                        "selections": request["selections"], "search": request.get("search_text"),
                        "screen": exchange.json(),
                    })
            sent = [receipt.instance for receipt in release.hq.submissions]
            evidence("implicit-case-retry", {
                "suite": etree.tostring(suite, encoding="unicode"), "screens": run.screens,
                "answers": answers, "navigation": navigation, "sent": [xml.decode() for xml in sent],
            })

    [frame] = suite.xpath("./entry[command/@id='m0-f0']/stack/create")
    assert [(node.tag, node.get("id"), node.get("value")) for node in frame] == [
        ("command", None, "'m1'"),
        ("datum", "case_id_load_visit0", SESSION + "case_id"),
        ("command", None, "'m1-f0'"),
    ], etree.tostring(frame)
    forms = ["m1-f0"] if single else ["m1-f0", "m1-f1"]
    assert suite.xpath("./menu[@id='m1']/command/@id") == (forms + ["m1-case-list"] if browse else forms)
    for command in forms:
        [choice] = suite.xpath(f"./entry[command/@id='{command}']/session/datum[@nodeset]")
        assert choice.get("id") == "case_id_load_visit0" and choice.get("autoselect") == "true"
        assert choice.get("detail-select") and not choice.get("detail-confirm"), etree.tostring(choice)
    browse_ids = suite.xpath("./entry[command/@id='m1-case-list']/session/datum/@id")
    assert browse_ids == (["case_id_case_visit"] if browse else [])

    assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
    assert len(run.screens) == 4, (run.screens, answers)
    before, linked, listed, replaced = run.screens
    assert {row["id"] for row in before["list"]["rows"]} == {f"row-{key}" for key in carried.MIXED}
    landing = answers[0]["nextScreen"]
    assert screen_kind(landing) == "entities" and landing["entities"] == [], landing
    assert landing["selections"] == linked["route"]["selections"] == visit_list, linked
    assert linked["list"]["rows"] == [] and linked["list"]["empty"]["visible"], linked
    search, selection, *_ = navigation
    assert search["selections"] == listed["route"]["selections"] == visit_list, search
    ids = [row["id"] for row in search["screen"]["entities"]]
    assert search["search"] == "" and sorted(ids) == sorted(carried.VISITS), search
    assert [row["id"] for row in listed["list"]["rows"]] == [f"row-{key}" for key in ids], listed
    assert replaced["route"]["selections"] == selection["selections"] == [*visit_list, carried.OTHER], replaced
    if browse:
        assert screen_kind(selection["screen"]) == "form", selection
        assert replaced["form"]["title"] == FINISH, replaced
    else:
        expected = [FINISH] if single else [FINISH, INSPECT]
        assert screen_kind(selection["screen"]) == "commands", selection
        assert [row["displayText"] for row in selection["screen"]["commands"]] == expected, selection
        assert [item["text"] for item in replaced["commands"]] == expected, replaced
    assert [answer["status"] for answer in answers] == ["success", "success"], answers
    opening, followup = sent
    assert carried._submission(opening, opening_xmlns, "opening_note", "Ready")[0] == carried.CLINIC
    if followup_title == FINISH:
        assert carried._submission(followup, followup_xmlns, "final_note", "Reviewed")[0] == carried.OTHER
    else:
        root = etree.fromstring(followup)
        assert etree.QName(root).namespace == followup_xmlns
        assert root.findtext("{*}comment") == "Reviewed", followup
