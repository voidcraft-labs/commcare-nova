"""Root Advanced form openings skip the inline Search query even with automatic start."""

import pytest
from lxml import etree

from proof.editors import compare
from proof.editors.conftest import corpus_document, write_evidence
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.webapps.hq import authored_project


def test_retained_root_advanced_automatic_search_has_no_opening_query(hq):
    document = corpus_document("hq-advanced")
    advanced_menu = 1
    basic_menu = 0
    retained = next(
        row for row in registry.load_variants()
        if row.id == "hq-advanced/advanced-menu-whose-forms-read-the-search"
    )
    with authored_project(document, "A") as project:
        unit = project.unit
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        change = registry.named_change("advanced_inline_search_with_automatic_start")
        change(author, project.app_id)
        ops.set_json(
            author, project.app_id, f"/modules/{basic_menu}/search_config",
            {**retained.change["value"], "default_search": True},
        )
        built = compare.build(unit, project.app_id, unit.record)
        assert not built.errors, built.errors
        advanced = built.app.modules[advanced_menu]
        assert advanced.search_config.default_search and advanced.search_config.inline_search
        assert advanced.search_config.auto_launch
        suite = etree.fromstring(built.files["suite.xml"])
        advanced_entry, = suite.xpath(".//entry[form=$xmlns]", xmlns=advanced.forms[0].xmlns)
        basic_entry, = suite.xpath(".//entry[form=$xmlns]", xmlns=built.app.modules[basic_menu].forms[1].xmlns)
        evidence = {
            "advanced": etree.tostring(advanced_entry, encoding="unicode"),
            "basic": etree.tostring(basic_entry, encoding="unicode"),
        }
        write_evidence("advanced-automatic-inline-search", evidence)
        assert basic_entry.xpath("./session/query[@default_search='true']"), evidence
        assert not advanced_entry.xpath("./session/query"), evidence
        assert advanced_entry.xpath("./session/datum[contains(@nodeset, 'casedb')]"), evidence


@pytest.mark.parametrize(
    ("variant_id", "basic_parent_search"),
    [
        ("advanced-menu-whose-forms-read-the-search", False),
        ("advanced-inline-search-with-an-excluded-prompt", False),
        ("advanced-menu-whose-forms-read-the-search", True),
    ],
)
def test_advanced_inline_flag_keeps_the_restored_selection_and_case_update(
    hq, editor_driver, formplayer_runner, variant_id, basic_parent_search,
):
    from dataclasses import replace

    from corehq.form_processor.models import CommCareCase

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer import apps
    from proof.formplayer.hq import serve
    from proof.formplayer.test_advanced_index_unicode import _open_command
    from proof.formplayer.walk import questions, screen_kind
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix.bases.hq_advanced import BASE
    from proof.observe import casedata

    variant = next(row for row in registry.load_variants()
                   if row.id == f"hq-advanced/{variant_id}")
    configuration = replace(BASE.configuration, flags={*BASE.configuration.flags, "CASE_SEARCH_ADVANCED"},
                            privileges={*BASE.configuration.privileges, "CLOUDCARE"}, case_search_enabled=True)
    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        casedata.CaseRecord("home", "household", "The selected home", casedata.USER_ID, stamp, stamp, None, ()),
        casedata.CaseRecord("member", "member", "The selected member", casedata.USER_ID, stamp, stamp, None,
                            (("age", "9"),), (("parent", "household", "home", "child"),)),
    ))
    with hq_check(configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        for position in BASE.vellum:
            ops.builder_save(author, app_id, *position)
        ops.set_json(author, app_id, "/cloudcare_enabled", True)
        ops.set_json(author, app_id, variant.change["pointer"], variant.change["value"])
        if basic_parent_search:
            # Both menus use the default instance name. The Advanced form's
            # household choice is not a Basic parent_select setting.
            ops.set_json(author, app_id, "/modules/0/search_config", variant.change["value"])
            variant_id += "-with-basic-search"
        menu, form_index = 1, 0
        module_id = operations.held_app(unit, app_id).get_module(menu).unique_id
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(author, BASE, app_id, menu, form_index, "/data/notes",
                                                     f"advanced-inline-{variant_id}")
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            module = operations.held_app(unit, app_id).get_module(menu)
            form = module.get_form(form_index)
            assert module.search_config.inline_search and module.search_config.auto_launch
            assert module.search_config.properties[0].exclude == variant.change["value"]["properties"][0]["exclude"]
            built = compare.build(unit, app_id, unit.record)
            assert not built.errors, built.errors
            suite = etree.fromstring(built.files["suite.xml"])
            entry, = suite.xpath("./entry[form=$xmlns]", xmlns=form.xmlns)
            assert not entry.xpath("./session/query")
            assert len(entry.xpath("./session/datum[contains(@nodeset, 'casedb')]")) == 2
            [last_case] = entry.xpath("./session/datum[contains(@nodeset, 'casedb')][last()]/@id")
            claim, = entry.xpath("./post/data[@key='case_id']/@ref")
            assert claim.endswith(f"/{last_case}")
            with serve(unit, None, app_id, runner=formplayer_runner, database=database, label=phase) as served:
                with served.run(f"{variant_id}-{phase}"):
                    web = apps.web(formplayer_runner, served)
                    houses = web.navigate([str(menu)])
                    if screen_kind(houses) == "commands":
                        assert len(houses["commands"]) == 1
                        houses = web.navigate([*houses["selections"], "0"])
                    assert screen_kind(houses) == "entities", houses
                    assert [row["id"] for row in houses["entities"]] == ["home"]
                    members = web.navigate([*houses["selections"], "home"])
                    assert screen_kind(members) == "entities", members
                    assert [row["id"] for row in members["entities"]] == ["member"]
                    selected = web.navigate([*members["selections"], "member"])
                    opened = _open_command(web, selected, form.default_name()) if screen_kind(selected) == "commands" else selected
                    assert screen_kind(opened) == "form", opened
                    notes = next(q for q in questions(opened["tree"]) if q.get("binding") == "/data/notes")
                    expected = "Notes" if phase == "source" else "Record the visit for the linked case"
                    assert notes["caption"] == expected, notes
                    date_question = next(q for q in questions(opened["tree"]) if q.get("binding") == "/data/visited_on")
                    submitted = web.submit(opened["session_id"], {notes["ix"]: "Visited", date_question["ix"]: "2026-01-30"})
                    assert submitted["status"] == "success", submitted
                    member = CommCareCase.objects.get_case("member", unit.domain)
                    home = CommCareCase.objects.get_case("home", unit.domain)
                    assert member.case_json["notes"] == "Visited" and member.case_json["age"] == "9"
                    assert home.case_json["last_member_visit"] == "2026-01-30"
                    assert not served.hq.searches and not served.hq.claims and not served.hq.failures()
                    write_evidence(f"advanced-inline-{variant_id}-{phase}", {
                        "appId": app_id, "formId": form.unique_id, "xmlns": form.xmlns,
                        "entry": etree.tostring(entry, encoding="unicode"), "houses": houses,
                        "members": members, "opened": opened,
                    })
        later_review()


@pytest.mark.reader("android")
@pytest.mark.parametrize(
    ("prompt", "automatic"),
    [("plain", True), ("date", True), ("plain", False), ("removed", False), ("removed", True)],
)
def test_advanced_inline_settings_keep_the_android_case_entry(hq, editor_driver, prompt, automatic):
    from dataclasses import replace

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.hq import serve
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix.bases.hq_advanced import BASE
    from proof.observe import casedata
    from proof.observe.record import Blobs

    configuration = replace(BASE.configuration, flags={*BASE.configuration.flags, "CASE_SEARCH_ADVANCED"},
                            case_search_enabled=True)
    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        casedata.CaseRecord("home", "household", "The selected home", casedata.USER_ID, stamp, stamp, None, ()),
        casedata.CaseRecord("member", "member", "The selected member", casedata.USER_ID, stamp, stamp, None,
                            (("age", "9"),), (("parent", "household", "home", "child"),)),
    ))
    with hq_check(configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        for position in BASE.vellum:
            ops.builder_save(author, app_id, *position)
        registry.named_change("advanced_inline_search_with_automatic_start")(author, app_id)
        app = operations.held_app(unit, app_id)
        search = app.get_module(1).search_config
        if prompt == "date":
            search.properties[0].input_ = "date"
        if prompt == "removed":
            search.properties = []
            search.default_properties = []
            search.default_search = True
        search.auto_launch = automatic
        app.save()
        module = operations.held_app(unit, app_id).get_module(1)
        assert not module.get_app().cloudcare_enabled
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    author, BASE, app_id, 1, 0, "/data/notes", f"advanced-inline-android-{prompt}-{automatic}",
                )
            before_save = operations.held_app(unit, app_id).get_module(1).search_config
            if prompt == "removed":
                # The JS workflow selector canonicalizes the launch mode when the Case List is saved.
                # The inline preference itself still survives the save and runs no query.
                assert before_save.inline_search
                if phase == "source":
                    assert before_save.auto_launch == automatic and before_save.default_search
                else:
                    assert not before_save.auto_launch and not before_save.default_search
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, module.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            search = operations.held_app(unit, app_id).get_module(1).search_config
            assert search.auto_launch == (automatic if prompt != "removed" else False) and search.inline_search
            if prompt == "date":
                assert search.properties[0].input_ == "date"
            if prompt == "removed":
                assert not search.properties and not search.default_properties
                assert not search.default_search
            with serve(unit, None, app_id, database=database, label=phase) as served:
                built = observe.release_archive(served)
                path = ["m1", "m1-f0", "@case:home", "@case:member"]
                blobs, sent = Blobs(), []
                observation = nav(served, blobs, label=f"advanced-inline-android-{prompt}-{automatic}-{phase}", archive=built, paths=[path], sent=sent)
                walked = blobs.get_json(observation["answer"])["navs"]["path:" + "/".join(path)]
                write_evidence(f"advanced-inline-android-worker-{prompt}-{automatic}-{phase}", walked)
                assert "raised" not in walked, walked
                cases = [step["list"]["order"] for step in walked["steps"] if step.get("list")]
                assert cases[:2] == [["home"], ["member"]], walked
                assert sent
                assert {
                    block.get("case_id") for body in sent for block in etree.fromstring(body).xpath(
                        "//*[local-name()='case'][@case_id]"
                    )
                } >= {"home", "member"}, walked
        later_review()


def test_advanced_inline_registration_claims_its_selected_household(
    hq, editor_driver, formplayer_runner,
):
    from dataclasses import replace

    from corehq.apps.app_manager.models import AdvancedOpenCaseAction, CaseIndex, ConditionalCaseUpdate, FormActionCondition
    from corehq.form_processor.models import CommCareCase

    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer import apps
    from proof.formplayer.hq import serve
    from proof.formplayer.test_advanced_index_unicode import _open_command
    from proof.formplayer.walk import questions, screen_kind
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_advanced import BASE
    from proof.observe import casedata

    configuration = replace(BASE.configuration, flags={*BASE.configuration.flags, "CASE_SEARCH_ADVANCED"},
                            privileges={*BASE.configuration.privileges, "CLOUDCARE"}, case_search_enabled=True)
    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        casedata.CaseRecord("home", "household", "The selected home", casedata.USER_ID, stamp, stamp, None, ()),
    ))
    with hq_check(configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        for position in BASE.vellum:
            ops.builder_save(author, app_id, *position)
        ops.set_json(author, app_id, "/cloudcare_enabled", True)
        registry.named_change("advanced_inline_search_with_automatic_start")(author, app_id)

        def register_in_household(app):
            actions = app.get_module(1).get_form(0).actions
            household = actions.load_update_cases[0]
            actions.load_update_cases = [household]
            actions.open_cases = [AdvancedOpenCaseAction(
                case_type="member", case_tag="open_member2",
                name_update=ConditionalCaseUpdate(question_path="/data/notes", update_mode="always"),
                case_indices=[CaseIndex(tag=household.case_tag, reference_id="parent", relationship="child")],
                open_condition=FormActionCondition(type="always"),
            )]

        _pages.change_app_model(author, app_id, "register-member-in-chosen-home", register_in_household)
        form_id = operations.held_app(unit, app_id).get_module(1).get_form(0).unique_id
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(author, BASE, app_id, 1, 0, "/data/notes", "advanced-inline-registration")
            saved = pages.fresh_section_save(editor_driver, unit, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            built = compare.build(unit, app_id, unit.record)
            form = built.app.get_module(1).get_form(0)
            assert not built.errors, built.errors
            suite = etree.fromstring(built.files["suite.xml"])
            [entry] = suite.xpath("./entry[form=$xmlns]", xmlns=form.xmlns)
            assert not entry.xpath("./session/query")
            [selected] = entry.xpath("./session/datum[@detail-select]/@id")
            assert entry.xpath("./post/data[@key='case_id']/@ref")[0].endswith(f"/{selected}")
            with serve(unit, None, app_id, runner=formplayer_runner, database=database, label=phase) as served:
                with served.run(f"advanced-inline-registration-{phase}"):
                    web = apps.web(formplayer_runner, served)
                    screen = web.navigate(["1"])
                    if screen_kind(screen) == "commands":
                        screen = web.navigate([*screen["selections"], "0"])
                    assert screen_kind(screen) == "entities", screen
                    assert [row["id"] for row in screen["entities"]] == ["home"]
                    selected = web.navigate([*screen["selections"], "home"])
                    opened = _open_command(web, selected, form.default_name()) if screen_kind(selected) == "commands" else selected
                    assert screen_kind(opened) == "form", opened
                    name = next(q for q in questions(opened["tree"]) if q.get("binding") == "/data/notes")
                    date = next(q for q in questions(opened["tree"]) if q.get("binding") == "/data/visited_on")
                    text = f"New member {phase}"
                    start = len(served.hq.submissions)
                    result = web.submit(opened["session_id"], {name["ix"]: text, date["ix"]: "2026-01-30"})
                    assert result["status"] == "success", result
                    [submitted] = served.hq.submissions[start:]
                    [created] = etree.fromstring(submitted.instance).xpath(
                        "//*[local-name()='case'][*[local-name()='create']]/@case_id",
                    )
                    registered = CommCareCase.objects.get_case(created, unit.domain)
                    assert registered.type == "member" and registered.name == text
                    assert any(link.identifier == "parent" and link.referenced_id == "home"
                               for link in registered.indices)
                    assert not served.hq.searches and not served.hq.claims and not served.hq.failures()
                    write_evidence(f"advanced-inline-registration-{phase}", {
                        "entry": etree.tostring(entry, encoding="unicode"), "opened": opened,
                        "createdCase": registered.case_id,
                    })
        later_review()


def test_hq_survey_republish_keeps_the_dormant_inline_preference(hq, core_runner, editor_driver, tmp_path):
    from proof.core.artifacts import TEMPLATE_RESTORE
    from proof.core.test_session import form_step
    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix.bases import _pages
    from proof.matrix.bases.case_lists import one_question_source
    from proof.matrix.bases.hq_advanced import BASE
    from proof.observe.build import arrange
    from proof.observe.sessions import admitted

    with hq_check(BASE.configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Visit surveys")
        _pages.new_survey_module(author, app_id, name="Surveys")
        ops.upload_form_source(author, app_id, 0, 0, one_question_source("notes", "Notes"), "survey-notes")
        ops.builder_save(author, app_id, 0, 0)

        def set_the_saved_preference(app):
            search = app.get_module(0).search_config
            search.inline_search = True
            search.auto_launch = False
            search.default_search = False

        _pages.change_app_model(author, app_id, "save the inactive preference alongside a survey", set_the_saved_preference)
        held = operations.held_app(unit, app_id).get_module(0)
        form = held.get_form(0)
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(author, BASE, app_id, 0, 0, "/data/notes", "inactive-survey-search")
            saved = pages.fresh_section_save(editor_driver, unit, pages.MODULE_SETTINGS, app_id, held.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            module = operations.held_app(unit, app_id).get_module(0)
            flags = module.search_config
            assert not module.case_type and flags.inline_search and not flags.auto_launch and not flags.default_search
            assert not flags.properties and not flags.default_properties
            built = compare.build(unit, app_id, unit.record)
            assert not built.errors, built.errors
            [entry] = etree.fromstring(built.files["suite.xml"]).xpath("./entry[form=$xmlns]", xmlns=form.xmlns)
            assert not entry.xpath("./session/query | ./session/datum[@nodeset]")
            with admitted(core_runner, arrange(built.files, tmp_path / phase)) as loaded:
                assert loaded["admitted"], loaded["problems"]
                result = core_runner.session(loaded["app"], restore=TEMPLATE_RESTORE.read_bytes())
            submissions = [run for run in result["runs"] if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
            assert submissions and all(run["end"] == "submitted" for run in submissions), result
            write_evidence(f"inactive-survey-search-{phase}", {"menu": module.unique_id, "form": form.unique_id,
                                                            "xmlns": form.xmlns, "worker": submissions})
        later_review()
