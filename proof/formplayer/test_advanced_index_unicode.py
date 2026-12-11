"""Formplayer reads existing Advanced links and submits links from HQ-built open actions."""

import io
from dataclasses import replace
from zipfile import ZipFile

import pytest

from proof.editors import pages
from proof.editors.conftest import ADVANCED_APP, publish_hq_app
from proof.editors.test_advanced_index_identifier import PARENT, _edit_connections, _worker_case, _worker_database
from proof.editors.test_advanced_unicode_transport import _profiles
from proof.formplayer import apps
from proof.formplayer.hq import serve
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration


def _open_command(web, screen, label):
    assert screen_kind(screen) == "commands", screen
    selected, = [
        str(index) for index, item in enumerate(screen["commands"])
        if item["displayText"] == label
    ]
    return web.navigate([*map(str, screen.get("selections", ())), selected])


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize(("reference", "route"), [
    pytest.param("external.enrollment", "members", id="external"),
    pytest.param("métrique", "members", id="unicode"),
    pytest.param("external.enrollment", "visits-from-household", id="independent-intermediate"),
    pytest.param("external.enrollment", "visits-from-member", id="independent-first-list"),
])
def test_advanced_list_follows_a_restored_connection_this_app_does_not_write(
    hq, formplayer_runner, editor_driver, evidence, reference, route,
):
    from corehq.apps.app_manager.models import CaseIndex, ConditionalCaseUpdate, LoadUpdateAction
    from corehq.form_processor.models import CommCareCase

    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.test_receiving_answers import _questions
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_advanced import BASE, HOUSEHOLD_LOAD, MEMBER_VISIT, new_advanced_module

    nested = route != "members"
    starts_at_member = route == "visits-from-member"
    chosen, child = "selected-household", "selected-member"
    visit, visit_link = "selected-visit", "external.referral"
    records = [
        _worker_case(chosen, "household", "Selected household"),
        _worker_case(child, "member", "Selected member", indices=((reference, "household", chosen, "child"),)),
        _worker_case("different-connection", "member", "Different connection",
                     indices=(("parent", "household", chosen, "child"),)),
    ]
    if nested:
        records += [
            _worker_case(visit, "visit", "Selected visit", indices=((visit_link, "member", child, "child"),)),
            _worker_case("different-member-visit", "visit", "Other visit",
                         indices=((visit_link, "member", "different-connection", "child"),)),
        ]
    database = _worker_database(*records)
    menu_index, menu_title = (3, "Visits by referral") if nested else (1, "Member visits")
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"CLOUDCARE"})
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        for menu, form in BASE.vellum:
            ops.builder_save(author, app_id, menu, form)
        if nested:
            new_advanced_module(author, app_id, menu_title)
            ops.upload_form_source(author, app_id, menu_index, 0, MEMBER_VISIT, "referral-visit")
            ops.builder_save(author, app_id, menu_index, 0)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        if nested:
            own = app.modules[menu_index]
            own.case_type = "visit"
            from copy import deepcopy

            first, second = deepcopy(app.modules[1].forms[0].actions.load_update_cases)
            first.case_properties = {}
            second.case_properties = {}
            second.preload = {}
            second.details_module = app.modules[1].unique_id
            second.case_index = CaseIndex(tag=HOUSEHOLD_LOAD, reference_id=reference, relationship="child")
            if starts_at_member:
                second.case_tag = "load_member0"
                second.case_index = CaseIndex()
            own.forms[0].actions.load_update_cases = [*([] if starts_at_member else [first]), second, LoadUpdateAction(
                case_type="visit", case_tag="load_visit1" if starts_at_member else "load_visit2", details_module=own.unique_id,
                case_index=CaseIndex(tag=second.case_tag, reference_id=visit_link, relationship="child"),
                case_properties={"notes": ConditionalCaseUpdate(question_path="/data/notes")},
            )]
        form_id = app.modules[menu_index].forms[0].unique_id
        app.save()
        if nested:
            saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
            assert saved.save is not None and not saved.refused, (saved.unsent, saved.alerts)
        else:
            _edit_connections(editor_driver, state, app_id, form_id, reference, ["case_index.reference_id"])

        def observe(phase, label):
            kept = operations.held_app(state, app_id).get_form(form_id)
            if starts_at_member:
                assert len(kept.actions.load_update_cases) == 2
                assert not kept.actions.load_update_cases[0].case_index.tag
                assert kept.actions.load_update_cases[1].case_index.reference_id == visit_link
            else:
                assert kept.actions.load_update_cases[1].case_index.reference_id == reference
                if nested:
                    assert kept.actions.load_update_cases[2].case_index.reference_id == visit_link
            with serve(state, None, app_id, runner=formplayer_runner, database=database) as served:
                with served.run(phase):
                    web = apps.web(formplayer_runner, served)
                    menu = _open_command(web, web.navigate(), menu_title)
                    assert screen_kind(menu) == "entities", menu
                    members = menu if starts_at_member else web.navigate([*map(str, menu["selections"]), chosen])
                    assert screen_kind(members) == "entities", members
                    expected_members = {child, "different-connection"} if starts_at_member else {child}
                    assert {row["id"] for row in members["entities"]} == expected_members, members
                    current = web.navigate([*map(str, members["selections"]), child])
                    if nested:
                        assert screen_kind(current) == "entities", current
                        assert [row["id"] for row in current["entities"]] == [visit], current
                        current = web.navigate([*map(str, current["selections"]), visit])
                    if screen_kind(current) == "commands":
                        current = _open_command(web, current, kept.name["en"])
                    assert screen_kind(current) == "form", current
                    questions = {question["caption"]: question for question in _questions(current["tree"])}
                    submitted = web.submit(current["session_id"], {
                        questions["Visited on"]["ix"]: "2026-01-30",
                        questions[label]["ix"]: phase,
                    })
                    assert submitted["status"] == "success", submitted
                    assert len(served.hq.submissions) == 1
                    selected_id = visit if nested else child
                    selected = CommCareCase.objects.get_case(selected_id, state.domain)
                    neighbor_id = "different-member-visit" if nested else "different-connection"
                    neighbor = CommCareCase.objects.get_case(neighbor_id, state.domain)
                    assert selected.case_json["notes"] == phase
                    assert "notes" not in neighbor.case_json
                    connection = (visit_link, child) if nested else (reference, chosen)
                    assert [(row.identifier, row.referenced_id) for row in selected.indices] == [connection]
                    evidence(phase, {"connection": connection, "record": selected_id, "notes": phase})

        observe("hq-source", "Notes")
        later_review = republish_linked_form(author, BASE, app_id, menu_index, 0, "/data/notes", reference)
        observe("nova-reopened", "Record the visit for the linked case")
        later_review()


def test_web_only_georgian_advanced_connection_resolves_the_signed_worker_route(hq, formplayer_runner, evidence):
    from corehq.apps.app_manager.models import AutoSelectCase, LoadUpdateAction

    name = "აprobe"
    web_names, android_names = _profiles()
    assert ord(name[0]) in web_names["initial"]
    assert ord(name[0]) not in android_names["initial"]
    witness = "georgian-requisition"
    database = _worker_database(
        _worker_case(PARENT, "clinic", "Selected clinic"),
        _worker_case(witness, "requisition", "Georgian connection", indices=((name, "clinic", PARENT, "child"),)),
        _worker_case("ascii-requisition", "requisition", "Unaccented neighbor", indices=(("aprobe", "clinic", PARENT, "child"),)),
        _worker_case(
            "unshared-requisition", "requisition", "Other worker",
            owner="another-worker", indices=((name, "clinic", PARENT, "child"),),
        ),
    )
    with hq_check(Configuration(privileges={"CHILD_CASES", "CLOUDCARE"})) as (state, _):
        app_id = publish_hq_app(state, ADVANCED_APP)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        forms = app.modules[1].forms
        forms[1].actions.open_cases[0].case_indices[0].reference_id = name
        receive = forms[2]
        receive.actions.load_update_cases[-1].case_index.reference_id = name
        receive.actions.load_update_cases.append(LoadUpdateAction(
            case_type="clinic",
            case_tag="return_clinic",
            auto_select=AutoSelectCase(mode="case", value_source="case_requisition", value_key=name),
        ))
        app.save()
        with serve(
            state, None, app_id, runner=formplayer_runner, database=database, platforms={"web-apps"},
        ) as served, served.run("web-only-georgian"):
            web = apps.web(formplayer_runner, served)
            menu = _open_command(web, web.navigate(), "Manage Supply Points")
            clinic = _open_command(web, menu, "Receive Requisition")
            assert screen_kind(clinic) == "entities", clinic
            assert [row["id"] for row in clinic["entities"]] == [PARENT], clinic
            requisition = web.navigate([*map(str, clinic["selections"]), PARENT])
            assert screen_kind(requisition) == "entities", requisition
            assert [row["id"] for row in requisition["entities"]] == [witness], requisition
            form = web.navigate([*map(str, requisition["selections"]), witness])
            assert screen_kind(form) == "form", form
            assert not served.hq.failures(), served.hq.failures()
            evidence("web-only-georgian-index", {"selected": witness, "form": form["title"]})


# A load's ``case_index.reference_id`` reaches no form: HQ's build writes it only in the list's filter,
# ``[index/<name>=<the previous load's case>]`` (``entries.py::EntriesHelper.get_parent_filter_by_ref_id``, which
# writes the name as stored, a blank or padded name included), and Core parses that filter when it reads the suite,
# before any menu shows (``EntityDatum``'s constructor, ``XPathReference.getPathExpr``). So what a name does is what
# the filter it makes does. A filter that cannot parse stops the install on both workers. One that parses as
# ``index/*`` stops the list on both: Core's case index lookup reads the step's name, which a wildcard has none of
# (``CaseInstanceTreeElement.translateFilterExpr``). A filter whose path goes past an index, or to an attribute of
# the index element, names a node no case holds, and the list stops there (``XPathPathExpr.eval``,
# ``hasTemplatePath``). A filter that names one index, with spaces around the name or a predicate on it, lists the
# chosen case's linked cases (the lexer skips the spaces; a step with a predicate is evaluated case by case), and a
# filter that is an ``or`` of the index and a comparison lists every case the comparison or the index admits.
LOAD_INDEX_NAMES = (
    pytest.param("me\u0301trique", "install-stops", id="decomposed-accent"),
    pytest.param("1parent", "install-stops", id="digit-first"),
    pytest.param("", "install-stops", id="blank"),
    pytest.param("*", "lookup-stops", id="any-connection"),
    pytest.param("my/parent", "list-stops", id="longer-path"),
    pytest.param("@relationship", "list-stops", id="index-attribute"),
    pytest.param("parent ", "lists-linked", id="padded"),
    pytest.param("parent[1]", "lists-linked", id="predicate"),
    pytest.param("parent or true()", "lists-every-linked", id="or-operator"),
)
LINKED_REQUISITION = "linked-requisition"
OTHER_REQUISITION = "other-requisition"
# Each clinic's requisition, linked to it by ``parent``.
REQUISITION_OF = {PARENT: LINKED_REQUISITION, "other-clinic": OTHER_REQUISITION}
WILDCARD_LOOKUP = 'Cannot read field "name" because "matchingExpr.steps[1].name" is null'
NOT_A_NODE = "which is not a valid question or value"


def _stopped_at(name):
    """The words Core's message names the node a list stopped at with."""
    return f"Logic references index/{name}"


def _listed(outcome, chosen):
    """The requisitions a list that runs shows after ``chosen``'s clinic."""
    return [REQUISITION_OF[chosen]] if outcome == "lists-linked" else sorted(REQUISITION_OF.values())


def _load_index_app(state, name, *, web_apps):
    app_id = publish_hq_app(state, ADVANCED_APP)
    app = operations.held_app(state, app_id)
    app.cloudcare_enabled = web_apps
    receive = app.modules[1].forms[2]
    assert receive.actions.load_update_cases[-1].case_index.tag == "load_clinic0"
    receive.actions.load_update_cases[-1].case_index.reference_id = name
    app.save()
    return app_id


def _load_index_database():
    return _worker_database(
        _worker_case(PARENT, "clinic", "Selected clinic"),
        _worker_case("other-clinic", "clinic", "Other clinic"),
        _worker_case(LINKED_REQUISITION, "requisition", "Linked requisition",
                     indices=(("parent", "clinic", PARENT, "child"),)),
        _worker_case(OTHER_REQUISITION, "requisition", "Other requisition",
                     indices=(("parent", "clinic", "other-clinic", "child"),)),
    )


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize(("name", "outcome"), LOAD_INDEX_NAMES)
def test_formplayer_runs_a_load_index_name_as_its_list_filter_does(
    hq, formplayer_runner, evidence, name, outcome,
):
    from proof.formplayer.webapps import FormplayerRefused

    with hq_check(Configuration(privileges={"CHILD_CASES", "CLOUDCARE"})) as (state, _):
        app_id = _load_index_app(state, name, web_apps=True)
        with serve(
            state, None, app_id, runner=formplayer_runner, database=_load_index_database(), platforms={"web-apps"},
        ) as served, served.run("load-index-name"):
            web = apps.web(formplayer_runner, served)
            try:
                home = web.navigate()
            except FormplayerRefused as refused:
                home = {"status": "error", "exception": refused.exchange.response.body.decode("utf-8", "replace")}
            if outcome == "install-stops":
                failure = home.get("exception") or ""
                evidence("load-index-name-stops-the-install", {"name": name, "reply": home})
                assert screen_kind(home) != "commands", home
                assert "Parse error in XPath path" in failure, home
                assert f"[index/{name}=" in failure, home
                return
            menu = _open_command(web, home, "Manage Supply Points")
            clinic = _open_command(web, menu, "Receive Requisition")
            assert screen_kind(clinic) == "entities", clinic
            requisition = web.navigate([*map(str, clinic["selections"]), PARENT])
            evidence("load-index-name-list", {"name": name, "reply": requisition})
            if outcome.startswith("lists"):
                assert screen_kind(requisition) == "entities", requisition
                assert sorted(row["id"] for row in requisition["entities"]) == _listed(outcome, PARENT), requisition
                return
            assert requisition.get("status") == "error", requisition
            failure = requisition.get("exception", "")
            if outcome == "lookup-stops":
                assert WILDCARD_LOOKUP in failure, requisition
            else:
                assert _stopped_at(name) in failure and NOT_A_NODE in failure, requisition


@pytest.mark.reader("android")
@pytest.mark.parametrize(("name", "outcome"), LOAD_INDEX_NAMES)
def test_installed_android_runs_a_load_index_name_as_its_list_filter_does(hq, evidence, name, outcome):
    from proof.android import observe
    from proof.android.client import AndroidReaderError
    from proof.observe.record import Blobs

    with hq_check(Configuration(privileges={"CHILD_CASES"})) as (state, _):
        app_id = _load_index_app(state, name, web_apps=False)
        with serve(state, None, app_id, database=_load_index_database(), platforms={"android"}) as served:
            archive = observe.release_archive(served)
            blobs = Blobs()
            try:
                result = observe.app(
                    served, blobs, label="load-index-name", archive=archive, commands=["m1-f2"],
                    installation_languages=("en",), install_diagnostics=True,
                )
            except AndroidReaderError as stopped:
                # The device's list loader runs off the main thread, and a failure there ends the reader's JVM.
                evidence("load-index-name-android-stopped", {"name": name, "error": str(stopped)[-4000:]})
                assert outcome == "lookup-stops", stopped
                assert "Loading entities failed" in str(stopped), stopped
                assert WILDCARD_LOOKUP in str(stopped), stopped
                return
            observed = blobs.get_json(result["answer"])
            evidence("load-index-name-android", {
                "name": name, "install": observed.get("install"), "invalidResource": observed.get("invalidResource"),
                "walk": observed.get("walks", {}).get("m1-f2"),
            })
            assert outcome != "lookup-stops", observed
            if outcome != "install-stops":
                assert observed["install"] == "Installed", observed
                steps = observed["walks"]["m1-f2"]["steps"]
            if outcome == "list-stops":
                alerts = [step["alert"] for step in steps if step.get("alert")]
                assert any(
                    alert["title"] == "List failed to load" and _stopped_at(name) in alert["msg"]
                    and NOT_A_NODE in alert["msg"] for alert in alerts
                ), alerts
                return
            if outcome.startswith("lists"):
                # The walk chooses the first clinic its list shows, then reads the requisitions listed after it.
                listed_at = [step for step in steps if step.get("list")][:2]
                assert not [step for step in listed_at if step.get("alert") or step["list"].get("alert")], steps
                clinic, requisitions = (step["list"] for step in listed_at)
                listed = _listed(outcome, clinic["chose"])
                assert requisitions["count"] == len(listed), requisitions
                assert requisitions["chose"] in listed, requisitions
                return
            assert observed["install"] == "InvalidResource", observed
            message = observed["invalidResource"]["message"]
            assert "Parse error in XPath path" in message, observed
            assert f"[index/{name}=" in message, observed


def _advanced_index_producer(state, name, *, web_apps):
    app_id = publish_hq_app(state, ADVANCED_APP)
    app = operations.held_app(state, app_id)
    app.cloudcare_enabled = web_apps
    app.modules[1].forms[1].actions.open_cases[0].case_indices[0].reference_id = name
    app.save()
    return app_id


def _assert_produced_index(raw, name):
    from lxml import etree
    from proof.editors.test_advanced_index_identifier import CASE

    form = etree.fromstring(raw)
    link, = form.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
    assert link.tag == f"{{{CASE}}}{name}", raw
    assert (link.text, link.get("case_type")) == (PARENT, "clinic"), raw
    return link.getparent().getparent().get("case_id")


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize("relationship", ["child", "extension"])
@pytest.mark.parametrize("condition", ["if", "never"], ids=["conditional", "never-opens"])
def test_formplayer_refuses_conditional_georgian_index_before_the_answer(
    hq, formplayer_runner, editor_driver, evidence, relationship, condition,
):
    from corehq.apps.app_manager.models.form_actions import FormActionCondition
    from lxml import etree

    from proof.editors.test_advanced_label_write import _restore, HOUSEHOLD, MEMBER
    from proof.formplayer.test_receiving_answers import _questions
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_advanced import BASE
    from proof.observe import casedata

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"CLOUDCARE"})
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        for menu, form in BASE.vellum:
            ops.builder_save(author, app_id, menu, form)
        change = "conditional_open_with_web_only_index" if relationship == "child" else "conditional_extension_with_web_only_index"
        registry.named_change(change)(author, app_id)
        database = casedata.database_of_restore(_restore())

        for name in ("აprobe", "aprobe"):
            with state.fork():
                app = operations.held_app(state, app_id)
                app.cloudcare_enabled = True
                action = app.modules[1].forms[0].actions.open_cases[0]
                assert action.open_condition.type == "if"
                assert action.open_condition.question == "/data/visit_outcome"
                assert action.case_indices[0].relationship == relationship
                action.case_indices[0].reference_id = name
                if condition == "never":
                    action.open_condition = FormActionCondition(type="never")
                app.save()
                form_id = app.modules[1].forms[0].unique_id
                saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
                held = operations.held_app(state, app_id).get_form(form_id).actions.open_cases[0]
                assert held.open_condition.type == condition
                assert held.case_indices[0].reference_id == name

                with serve(state, None, app_id, runner=formplayer_runner, database=database) as served:
                    with ZipFile(io.BytesIO(served.archive())) as archive:
                        source = etree.fromstring(archive.read("modules-1/forms-0.xml"))
                    link, = source.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
                    assert (link.get("case_type"), link.get("relationship", "child")) == ("household", relationship)
                    bindings = source.xpath("//*[local-name()='bind']/@nodeset")
                    assert any(f"/index/{name}" in path for path in bindings), bindings

                    with served.run(f"conditional-index-{name}"):
                        web = apps.web(formplayer_runner, served)
                        menu = _open_command(web, web.navigate(), "Member visits")
                        assert screen_kind(menu) == "entities", menu
                        household = web.navigate([*map(str, menu["selections"]), HOUSEHOLD])
                        assert screen_kind(household) == "entities", household
                        member = web.navigate([*map(str, household["selections"]), MEMBER])
                        form = (
                            _open_command(web, member, "Untitled Form")
                            if screen_kind(member) == "commands" else member
                        )
                        if name == "აprobe":
                            assert form.get("status") == "error", form
                            assert "SAXParseException" in form.get("exception", ""), form
                            assert not served.hq.submissions
                            evidence("conditional-index-open", {
                                "relationship": relationship, "name": name,
                                "exception": form["exception"], "submitted": False,
                            })
                            continue

                        assert screen_kind(form) == "form", form
                        inputs = {question["caption"]: question for question in _questions(form["tree"])}
                        outcome = inputs["Outcome"]
                        reply = web.submit(form["session_id"], {
                            inputs["Visited on"]["ix"]: "2026-01-30",
                            inputs["Notes"]["ix"]: "New visitor",
                            outcome["ix"]: str(outcome["choices"].index("New member") + 1),
                        })
                        assert reply["status"] == "success", reply
                        submission, = served.hq.submissions
                        produced = etree.fromstring(submission.instance).xpath(
                            "//*[local-name()='index']/*[local-name()=$name]", name=name,
                        )
                        if condition == "never":
                            assert produced == []
                        else:
                            [link] = produced
                            assert (link.text, link.get("case_type"), link.get("relationship", "child")) == (
                                HOUSEHOLD, "household", relationship,
                            )


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize("name", ["aprobe", "probeé", "Ωprobe", "აprobe"], ids=["ascii", "accented", "greek", "georgian"])
def test_formplayer_opens_and_submits_advanced_index_producer(hq, formplayer_runner, editor_driver, evidence, name):
    from corehq.form_processor.models import CommCareCase
    from lxml import etree
    from proof.formplayer.test_receiving_answers import _questions

    database = _worker_database(_worker_case(PARENT, "clinic", "Selected clinic"))
    with hq_check(Configuration(privileges={"CHILD_CASES", "CLOUDCARE"})) as (state, _):
        app_id = _advanced_index_producer(state, name, web_apps=True)
        form_id = operations.held_app(state, app_id).modules[1].forms[1].unique_id
        saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
        assert saved.save is not None and saved.save.status == 200 and not saved.refused, (saved.unsent, saved.alerts)
        app = operations.held_app(state, app_id)
        assert app.cloudcare_enabled
        index, = app.get_form(form_id).actions.open_cases[0].case_indices
        assert (index.reference_id, index.relationship) == (name, "child")

        with serve(state, None, app_id, runner=formplayer_runner, database=database, platforms={"web-apps"}) as served:
            with ZipFile(io.BytesIO(served.archive())) as archive:
                source = etree.fromstring(archive.read("modules-1/forms-1.xml"))
            [link] = source.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
            assert link.get("case_type") == "clinic"
            with served.run("advanced-index-producer"):
                web = apps.web(formplayer_runner, served)
                menu = _open_command(web, web.navigate(), "Manage Supply Points")
                clinic = _open_command(web, menu, "Create Requisition")
                assert screen_kind(clinic) == "entities", clinic
                assert [row["id"] for row in clinic["entities"]] == [PARENT], clinic
                args = [*map(str, clinic["selections"]), PARENT]
                form = web.navigate(args)
                if not name.isascii():
                    # GlobalDefaultExceptionHandler sends the error body with HTTP 200.
                    assert form.get("status") == "error", form
                    assert "SAXParseException" in form.get("exception", ""), form
                    assert not served.hq.submissions
                    evidence("advanced-index-cannot-open", {
                        "saved": index.reference_id,
                        "built": etree.QName(link).localname,
                        "error": form["exception"],
                        "submissions": len(served.hq.submissions),
                    })
                    return
                assert screen_kind(form) == "form", form
                question, = _questions(form["tree"])
                reply = web.submit(form["session_id"], {question["ix"]: "One requisition"})
                assert reply["status"] == "success", reply
                submission, = served.hq.submissions
                case_id = _assert_produced_index(submission.instance, name)
                created = CommCareCase.objects.get_case(case_id, state.domain)
                index, = created.indices
                assert (index.identifier, index.referenced_id) == (name, PARENT)
                evidence("advanced-index-submitted", {"name": name, "caseType": created.type})


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize("name", ["parent", "აprobe"], ids=["ascii", "georgian"])
def test_advanced_connection_to_a_case_opened_earlier_in_the_same_form(
    hq, formplayer_runner, editor_driver, evidence, name,
):
    from copy import deepcopy

    from corehq.form_processor.models import CommCareCase
    from lxml import etree
    from proof.formplayer.test_receiving_answers import _questions

    database = _worker_database(_worker_case(PARENT, "clinic", "Selected clinic"))
    with hq_check(Configuration(privileges={"CHILD_CASES", "CLOUDCARE"})) as (state, _):
        app_id = _advanced_index_producer(state, name, web_apps=True)
        app = operations.held_app(state, app_id)
        form = app.modules[1].forms[1]
        child, = form.actions.open_cases
        earlier = deepcopy(child)
        earlier.case_tag = "open_requisition_batch_0"
        earlier.case_indices = []
        child.case_indices[0].tag = earlier.case_tag
        form.actions.open_cases = [earlier, child]
        app.save()
        saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
        assert saved.save is not None and saved.save.status == 200 and not saved.refused, saved
        first, second = operations.held_app(state, app_id).get_form(form.unique_id).actions.open_cases
        link, = second.case_indices
        assert (first.case_type, second.case_type) == ("requisition", "requisition")
        assert (link.tag, link.reference_id, link.relationship) == (first.case_tag, name, "child")

        with serve(state, None, app_id, runner=formplayer_runner, database=database, platforms={"web-apps"}) as served:
            with ZipFile(io.BytesIO(served.archive())) as archive:
                source = etree.fromstring(archive.read("modules-1/forms-1.xml"))
            [authored_link] = source.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
            assert authored_link.get("case_type") == first.case_type
            bindings = source.xpath("//@nodeset")
            assert any(value.endswith(f"/index/{name}") for value in bindings)
            with served.run(f"advanced-index-to-new-case-{name}"):
                web = apps.web(formplayer_runner, served)
                menu = _open_command(web, web.navigate(), "Manage Supply Points")
                clinic = _open_command(web, menu, "Create Requisition")
                assert screen_kind(clinic) == "entities", clinic
                opened = web.navigate([*map(str, clinic["selections"]), PARENT])
                if not name.isascii():
                    assert opened.get("status") == "error" and "SAXParseException" in opened.get("exception", ""), opened
                    assert not served.hq.submissions
                    evidence("advanced-index-to-new-case-native-error", opened)
                    return
                assert screen_kind(opened) == "form", opened
                question, = _questions(opened["tree"])
                reply = web.submit(opened["session_id"], {question["ix"]: "One new batch and requisition"})
                assert reply["status"] == "success", reply
                submission, = served.hq.submissions
                submitted = etree.fromstring(submission.instance)
                [pointer] = submitted.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
                first_id = pointer.text
                second_id = pointer.getparent().getparent().get("case_id")
                assert first_id and second_id and len({first_id, second_id, PARENT}) == 3
                first_case = CommCareCase.objects.get_case(first_id, state.domain)
                second_case = CommCareCase.objects.get_case(second_id, state.domain)
                assert (first_case.type, second_case.type) == (first.case_type, second.case_type)
                [linked] = second_case.indices
                assert (linked.identifier, linked.referenced_id) == (name, first_id)
                evidence("advanced-index-to-new-case-submitted", {"reference": name, "target": first_case.type})


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize("relationship, guard, closes, source_target", [
    ("child", "answer", False, "selected"), ("extension", None, False, "selected"),
    ("extension", "answer", False, "selected"), ("child", "answer", True, "selected"),
    ("question", None, False, "selected"),
    ("child", None, False, "earlier-in-repeat"),
    ("extension", None, False, "earlier-at-root"),
    ("child", "never", False, "selected"),
], ids=["guarded-child", "extension", "guarded-extension", "guarded-child-close",
        "dynamic-relationship", "earlier-in-repeat", "earlier-at-root", "never-opens"])
@pytest.mark.parametrize("name", ["parent", "აprobe"], ids=["ascii", "georgian"])
def test_advanced_repeat_open_index_name_is_read_when_the_row_materializes(
    hq, formplayer_runner, editor_driver, evidence, relationship, guard, closes, source_target, name,
):
    from copy import deepcopy

    from corehq.apps.app_manager.models import ConditionalCaseUpdate, FormActionCondition
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.formplayer.test_receiving_answers import _questions
    from proof.formplayer.walk import questions as form_nodes
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring

    guarded = guard == "answer"
    never = guard == "never"

    def source(title):
        form = XFormBuilder(title)
        if relationship == "question":
            form.new_question("relationship", "Connection to use", "select1",
                              choices={"child": "Child", "extension": "Extension"})
        if source_target == "earlier-at-root":
            form.new_question("batch_name", "Batch name", "string")
        members = form.new_group("members", "New requisitions", "repeatGroup")
        members.new_question("req_name", "Requisition name", "string")
        if guarded:
            members.new_question("open_row", "Register this row", "select1", choices={"keep": "Keep", "skip": "Skip"})
        return form.tostring(xml_declaration=True).decode()

    database = _worker_database(_worker_case(PARENT, "clinic", "Selected clinic"))
    config = Configuration(privileges={"CHILD_CASES", "CLOUDCARE"})
    with hq_check(config) as (state, _):
        app_id = _advanced_index_producer(state, name, web_apps=True)
        author = Authoring(state, {}, "advanced-repeat-index-name", operation=state.operation, driver=editor_driver)
        ops.upload_form_source(author, app_id, 1, 1, source, "requisition names in a repeat")
        ops.builder_save(author, app_id, 1, 1)
        app = operations.held_app(state, app_id)
        form = app.modules[1].forms[1]
        [opened] = form.actions.open_cases
        opened.repeat_context = "/data/members"
        opened.name_update = ConditionalCaseUpdate(question_path="/data/members/req_name")
        opened.case_indices[0].relationship = relationship
        if guarded:
            opened.open_condition = FormActionCondition(
                type="if", question="/data/members/open_row", answer="keep",
            )
        if never:
            opened.open_condition = FormActionCondition(type="never")
        if relationship == "question":
            opened.case_indices[0].relationship_question = "/data/relationship"
        if closes:
            opened.close_condition = FormActionCondition(type="always")
        if source_target != "selected":
            earlier = deepcopy(opened)
            earlier.case_tag = "open_batch_0"
            if source_target == "earlier-at-root":
                earlier.repeat_context = ""
                earlier.name_update = ConditionalCaseUpdate(question_path="/data/batch_name")
                earlier.case_indices = []
            else:
                earlier.case_indices[0].relationship = "child"
                earlier.case_indices[0].reference_id = "source_clinic"
            opened.case_indices[0].tag = earlier.case_tag
            form.actions.open_cases = [earlier, opened]
        app.save()

        saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        *earlier, held = operations.held_app(state, app_id).get_form(form.unique_id).actions.open_cases
        if source_target != "selected":
            assert held.case_indices[0].tag == earlier[0].case_tag
        assert held.repeat_context == opened.repeat_context
        assert (held.case_indices[0].reference_id, held.case_indices[0].relationship) == (name, relationship)
        assert held.open_condition.type == ("never" if never else "if" if guarded else "always")
        if guarded:
            assert (held.open_condition.question, held.open_condition.answer) == ("/data/members/open_row", "keep")
        assert held.close_condition.type == ("always" if closes else "never")

        with serve(state, None, app_id, runner=formplayer_runner, database=database, platforms={"web-apps"}) as release:
            for rows in (0, 2):
                with release.run(f"{relationship}-{guard}-{closes}-{rows}-{name}"):
                    prior = len(release.hq.submissions)
                    web = apps.web(formplayer_runner, release)
                    menu = _open_command(web, web.navigate(), "Manage Supply Points")
                    clinic = _open_command(web, menu, "Create Requisition")
                    assert screen_kind(clinic) == "entities", clinic
                    current = web.navigate([*map(str, clinic["selections"]), PARENT])
                    assert screen_kind(current) == "form", current
                    session_id = current["session_id"]
                    for _ in range(rows):
                        [insert] = [node for node in form_nodes(current["tree"])
                                    if node.get("repeatable") == "true" and node.get("exists") == "false"]
                        current = web.form_request("new-repeat", session_id, ix=insert["ix"])
                        if current.get("status") == "error":
                            break
                    if rows and not name.isascii():
                        assert current["status"] == "error" and current.get("exception"), current
                        assert len(release.hq.submissions) == prior
                        evidence("advanced-repeat-index-native-stop", {"name": name, "exception": current["exception"]})
                        continue
                    questions = [node for node in _questions(current["tree"])
                                 if node["caption"] == "Requisition name"]
                    assert len(questions) == rows
                    answers = {node["ix"]: f"Requisition {i + 1}" for i, node in enumerate(questions)}
                    if relationship == "question":
                        [field] = [node for node in _questions(current["tree"]) if node["caption"] == "Connection to use"]
                        answers[field["ix"]] = str(field["choices"].index("Extension") + 1)
                    if source_target == "earlier-at-root":
                        [field] = [node for node in _questions(current["tree"]) if node["caption"] == "Batch name"]
                        answers[field["ix"]] = "New batch"
                    if guarded:
                        switches = [node for node in _questions(current["tree"]) if node["caption"] == "Register this row"]
                        assert len(switches) == rows
                        for i, node in enumerate(switches):
                            answers[node["ix"]] = str(node["choices"].index("Keep" if i == 0 else "Skip") + 1)
                    answer = web.submit(session_id, answers)
                    assert answer["status"] == "success", answer
                    [submission] = release.hq.submissions[prior:]
                    instance = etree.fromstring(submission.instance)
                    links = instance.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
                    assert len(links) == (0 if never else 1 if guarded and rows else rows), submission.instance
                    result = []
                    targets = []
                    for link in links:
                        if source_target == "selected":
                            assert link.text == PARENT
                        else:
                            parent = CommCareCase.objects.get_case(link.text, state.domain)
                            targets.append(parent.case_id)
                            if source_target == "earlier-at-root":
                                assert parent.name == "New batch"
                            else:
                                [original] = parent.indices
                                assert (original.identifier, original.referenced_id) == ("source_clinic", PARENT)
                        created = CommCareCase.objects.get_case(link.getparent().getparent().get("case_id"), state.domain)
                        [edge] = created.indices
                        assert created.closed is closes
                        received_relationship = "extension" if relationship == "question" else relationship
                        assert (edge.identifier, edge.referenced_id, edge.relationship) == (name, link.text, received_relationship)
                        result.append(created.case_id)
                    assert len(set(result)) == len(links)
                    if rows and source_target == "earlier-in-repeat":
                        assert len(set(targets)) == rows
                    if rows and source_target == "earlier-at-root":
                        assert len(set(targets)) == 1
                    evidence(f"advanced-repeat-index-{rows}-rows", {"name": name, "relationship": relationship,
                                                                   "guard": guard, "created": result})


@pytest.mark.reader("android")
def test_installed_android_submits_advanced_unicode_index(hq, evidence):
    from proof.android import observe
    from proof.observe.record import Blobs

    name = "Ωprobe"
    database = _worker_database(_worker_case(PARENT, "clinic", "Selected clinic"))
    with hq_check(Configuration(privileges={"CHILD_CASES"})) as (state, _):
        app_id = _advanced_index_producer(state, name, web_apps=False)
        with serve(state, None, app_id, database=database, platforms={"android"}) as served:
            archive = observe.release_archive(served)
            blobs, sent, stored = Blobs(), [], []
            result = observe.app(
                served, blobs, label="advanced-unicode-index", archive=archive, delivered=True,
                commands=["m1-f1"], questions={"/data/req_name": ["One requisition"]}, sent=sent, stored=stored,
            )
            assert len(sent) == 1, blobs.get_json(result["answer"])
            case_id = _assert_produced_index(sent[0], name)
            # Android's proof peer restores the DB after each walk. Its receipt
            # reads HQ's saved form and transactions before leaving that fork.
            receipt, = stored
            assert receipt["form"]["normal"], receipt
            assert _assert_produced_index(receipt["form"]["xml"].encode(), name) == case_id
            created = receipt["cases"][case_id]
            assert created["type"] == "requisition" and receipt["instanceID"] in created["forms"], receipt
            evidence("advanced-unicode-android-submitted", {"name": name, "caseType": created["type"]})


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize(("source_kind", "answer", "other_link", "mode"), [
    ("text", "child", None, "plain"),
    ("text", "extension", None, "plain"),
    ("select1", "child", None, "plain"),
    ("select1", "extension", None, "plain"),
    ("select1", "extension", "child", "plain"),
    ("select1", "extension", "question", "plain"),
    ("select1", "child", None, "conditional"),
    ("select1", "extension", None, "conditional-off"),
    ("text", "extension", None, "close"),
    ("select1", "extension", "child", "repeat"),
    ("select1", "mixed", "child", "row-answer"),
    ("select1", "extension", "child", "explicit-owner"),
    ("select1", "child", None, "shared"),
    ("hidden", "extension", "child", "plain"),
    ("select", "child", None, "plain"),
], ids=["text-child", "text-extension", "select1-child", "select1-extension",
        "second-fixed-link", "second-dynamic-link", "conditional-on", "conditional-off",
        "create-and-close", "two-rows-one-answer", "editor-clears-repeat-answer",
        "explicit-owner", "case-sharing", "calculated-hidden", "single-checked-choice"])
def test_formplayer_submits_a_dynamic_relationship_from_a_separate_field(
    hq, formplayer_runner, editor_driver, evidence, source_kind, answer, other_link, mode,
):
    from corehq.apps.app_manager.models.form_actions import CaseIndex, ConditionalCaseUpdate, FormActionCondition
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.editors.test_advanced_label_write import _restore, HOUSEHOLD, MEMBER
    from proof.formplayer.test_receiving_answers import _questions
    from proof.formplayer.walk import questions as form_nodes
    from corehq import privileges
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.hq_advanced import BASE
    from proof.observe import casedata

    in_repeat = mode in ("repeat", "row-answer")
    row_answer = mode == "row-answer"
    choices = {"child": "Child", "extension": "Extension"}
    relationship_path = "/data/rounds/connection" if row_answer else "/data/connection"

    def source(name):
        xform = XFormBuilder(name)
        xform.new_question("visited_on", "Visited on", "date")
        xform.new_question("age_seen", "Age on record", "int")
        xform.new_question("notes", "Notes", "string")
        if source_kind == "text":
            xform.new_question("connection", "Connection", "string", required="true()")
        elif source_kind == "hidden":
            xform.new_question("connection", None, None, calculate=f"'{answer}'")
        elif not row_answer:
            xform.new_question("connection", "Connection", source_kind, required="true()",
                               choices=choices)
        if other_link == "question":
            xform.new_question("secondary", "Secondary connection", "select1", required="true()",
                               choices={"child": "Child", "extension": "Extension"})
        if mode == "explicit-owner":
            xform.new_question("assigned_owner", "Assigned owner", "string", required="true()")
        if in_repeat:
            rows = xform.new_group("rounds", "Rounds", "repeatGroup")
            rows.new_question("detail", "Row detail")
            if row_answer:
                rows.new_question("connection", "Row connection", "select1", choices=choices, required="true()")
        return xform.tostring(xml_declaration=True).decode()

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"CLOUDCARE", "CASE_SHARING_GROUPS"})
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        app_id = BASE.build(author)
        ops.upload_form_source(author, app_id, 1, 0, source, "separate-relationship-question")
        ops.builder_save(author, app_id, 1, 0)
        change = next(row.change for row in registry.load_variants() if row.id == "hq-advanced/open-relationship-by-question")
        ops.set_json(author, app_id, change["pointer"], change["value"])
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        if mode == "shared":
            app.case_sharing = True
        form = app.modules[1].forms[0]
        action = form.actions.open_cases[0]
        link = action.case_indices[0]
        link.relationship_question = relationship_path
        link.reference_id = "attached_household"
        if mode.startswith("conditional"):
            action.open_condition = FormActionCondition(type="if", question="/data/connection", answer="child")
        if mode == "close":
            action.close_condition = FormActionCondition(type="always")
        if mode == "explicit-owner":
            action.case_properties["owner_id"] = ConditionalCaseUpdate(
                question_path="/data/assigned_owner", update_mode="always",
            )
        if in_repeat:
            action.repeat_context = "/data/rounds"
            action.name_update.question_path = "/data/rounds/detail"
        if other_link:
            action.case_indices.append(CaseIndex(
                tag=form.actions.load_update_cases[1].case_tag, reference_id="attached_member",
                relationship=other_link,
                relationship_question="/data/secondary" if other_link == "question" else "",
            ))
        form_id = form.unique_id
        app.save()
        saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        form = operations.held_app(state, app_id).get_form(form_id)
        action = form.actions.open_cases[0]
        [link, *additional] = action.case_indices
        if row_answer:
            # The Advanced Case Management question list excludes repeats.
            # Saving the actual editor clears a stored repeat question.
            assert (link.reference_id, link.relationship, link.relationship_question) == (
                "attached_household", "question", "",
            )
            assert action.repeat_context == "/data/rounds"
            evidence("relationship-question-cleared-by-hq-editor", {
                "supplied": relationship_path, "stored": link.relationship_question,
                "repeat": action.repeat_context,
            })
            return
        assert (link.reference_id, link.relationship, link.relationship_question) == (
            "attached_household", "question", relationship_path,
        )
        assert [index.relationship for index in additional] == ([other_link] if other_link else [])
        assert (action.repeat_context or "") == ("/data/rounds" if in_repeat else "")
        database = casedata.database_of_restore(_restore())
        original = operations.held_app(state, app_id)
        identities = [(module.unique_id, [(entry.unique_id, entry.xmlns) for entry in module.forms])
                      for module in original.modules]
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, READER, mobile_access=True)
            captured = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        reader_input = retain.reading_input(captured, data, media, BASE, claims="full")
        reader_input["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
        evidence("dynamic-relationship-import", reader_input)
        request = {"id": "dynamic-relationship-from-answer", "mode": "first-read", "input": reader_input,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}

        def native_submit(stage, notes_label):
            with serve(state, None, app_id, runner=formplayer_runner, database=database, platforms={"web-apps"}) as served:
                with served.run(stage):
                    web = apps.web(formplayer_runner, served)
                    menu = _open_command(web, web.navigate(), "Member visits")
                    household = web.navigate([*map(str, menu["selections"]), HOUSEHOLD])
                    member = web.navigate([*map(str, household["selections"]), MEMBER])
                    form = _open_command(web, member, "Untitled Form") if screen_kind(member) == "commands" else member
                    assert screen_kind(form) == "form", form
                    if in_repeat:
                        session = form["session_id"]
                        for _ in range(2):
                            button, = [item for item in form_nodes(form["tree"])
                                       if item.get("repeatable") == "true" and item.get("exists") == "false"]
                            form = web.form_request("new-repeat", session, ix=button["ix"])
                        form["session_id"] = session
                    questions = {question["caption"]: question for question in _questions(form["tree"])}
                    entered = {}
                    if source_kind != "hidden":
                        connection = questions["Connection"]
                        submitted = answer if source_kind == "text" else str(connection["choices"].index(answer.title()) + 1)
                        entered[connection["ix"]] = submitted
                    expected_relations = {}
                    if in_repeat:
                        rows = [question for question in _questions(form["tree"]) if question["caption"] == "Row detail"]
                        assert len(rows) == 2, form["tree"]
                        for index, question in enumerate(rows, 1):
                            name = f"Repeat member {index}"
                            entered[question["ix"]] = name
                            expected_relations[name] = answer
                    elif mode != "conditional-off":
                        expected_relations["New member"] = answer
                    reply = web.submit(form["session_id"], {
                        questions["Visited on"]["ix"]: "2026-01-30",
                        questions[notes_label]["ix"]: "New member",
                        **entered,
                        **({questions["Secondary connection"]["ix"]: "1"} if other_link == "question" else {}),
                        **({questions["Assigned owner"]["ix"]: "assigned-worker"} if mode == "explicit-owner" else {}),
                    })
                    assert reply["status"] == "success", reply
                    submission, = served.hq.submissions
                    root = etree.fromstring(submission.instance)
                    indices = root.xpath("//*[local-name()='index']/*[local-name()='attached_household']")
                    expected_count = len(expected_relations)
                    assert len(indices) == expected_count, submission.instance
                    worker_id = root.xpath("string(//*[local-name()='meta']/*[local-name()='userID'])")
                    assert worker_id
                    created_ids = {index.getparent().getparent().get("case_id") for index in indices}
                    assert None not in created_ids and len(created_ids) == expected_count
                    names = set()
                    for index in indices:
                        created = CommCareCase.objects.get_case(index.getparent().getparent().get("case_id"), state.domain)
                        names.add(created.name)
                        expected = expected_relations[created.name]
                        expected_owner = "-" if expected == "extension" and other_link != "question" else worker_id
                        assert (index.text, index.get("relationship")) == (HOUSEHOLD, expected)
                        block = index.getparent().getparent()
                        assert block.xpath("string(*[local-name()='create']/*[local-name()='owner_id'])") == expected_owner
                        if mode == "explicit-owner":
                            assert block.xpath("string(*[local-name()='update']/*[local-name()='owner_id'])") == "assigned-worker"
                            expected_owner = "assigned-worker"
                        assert (created.owner_id, created.closed) == (
                            expected_owner, mode == "close",
                        )
                        assert {index.identifier: (index.referenced_id, index.relationship) for index in created.indices} == {
                            "attached_household": (HOUSEHOLD, expected),
                            **({"attached_member": (MEMBER, "child")} if other_link else {}),
                        }
                    assert names == set(expected_relations)
                    evidence(f"dynamic-relationship-from-separate-field-{stage}", {
                        "source": source_kind, "mode": mode, "relationship": answer, "target": HOUSEHOLD,
                        "relationships": expected_relations, "created": len(created_ids),
                    })

        native_submit("hq-source", "Notes")
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
        doc = reading["held"][0]["found"]
        [field] = [key for key, question in doc["fields"].items()
                   if question["id"] == "notes" and question["kind"] == "text"]
        [changed] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": field, "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": "Visit notes"}]}},
            }],
        }}])
        emitted = changed["application"]
        with author.step("republish-dynamic-relationship"):
            uploaded = operations.apply_upload(state, nova_shaped_upload(emitted, emitted["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        reopened = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
        current = operations.held_app(state, app_id)
        assert [(module.unique_id, [(entry.unique_id, entry.xmlns) for entry in module.forms])
                for module in current.modules] == identities
        native_submit("nova-reopened", "Visit notes")


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize(
    "name",
    [
        pytest.param("parent.probe", id="ascii-dot"),
        pytest.param("probeé", id="common-unicode"),
        pytest.param("აprobe", id="web-lexer-only"),
        pytest.param("AⅣprobe", id="xml-only"),
        *(pytest.param(name, id=f"generated-{name}") for name in ("close", "create", "bind", "instance", "parsererror")),
    ],
)
def test_formplayer_reads_basic_registration_connection_names(
    hq, formplayer_runner, editor_driver, evidence, name,
):
    """The Basic and Advanced editors use separate actions but emit the same index leaf."""
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.editors.test_advanced_index_identifier import CASE
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.test_receiving_answers import _questions
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring

    base = registry.base("hq-case-management")
    config = replace(base.configuration, privileges=base.configuration.privileges | {"CLOUDCARE"})
    with hq_check(config) as (state, _):
        app_id, menu, form = _basic_registration_connection(state, base, editor_driver, name, web=True)
        def observe(phase):
            with serve(
                state, None, app_id, runner=formplayer_runner, database=_worker_database(), platforms={"web-apps"},
            ) as release:
                with ZipFile(io.BytesIO(release.archive())) as archive:
                    source = etree.fromstring(archive.read("modules-0/forms-0.xml"))
                [built] = source.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
                assert built.get("case_type") == menu.case_type
                with release.run(f"basic-index-producer-{phase}"):
                    web = apps.web(formplayer_runner, release)
                    commands = _open_command(web, web.navigate(), menu.name["en"])
                    opened = _open_command(web, commands, form.name["en"])
                    if not name.isascii():
                        assert opened.get("status") == "error", opened
                        assert opened.get("exception") and not release.hq.submissions, opened
                        evidence("basic-index-cannot-open", {"name": name, "error": opened["exception"]})
                        return
                    assert screen_kind(opened) == "form", opened
                    controls = list(_questions(opened["tree"]))
                    assert controls
                    answers = {q["ix"]: "One visit" for q in controls if q["datatype"] == "str"}
                    reply = web.submit(opened["session_id"], answers)
                    assert reply["status"] == "success", reply
                    submission, = release.hq.submissions
                    [index] = etree.fromstring(submission.instance).xpath(
                        "//*[local-name()='index']/*[local-name()=$name]", name=name,
                    )
                    child_id = index.getparent().getparent().get("case_id")
                    [parent] = [
                        node for node in etree.fromstring(submission.instance).xpath("//*[local-name()='case']")
                        if node.find("{*}create/{*}case_type") is not None
                        and node.findtext("{*}create/{*}case_type") == menu.case_type
                    ]
                    parent_id = parent.get("case_id")
                    case = CommCareCase.objects.get_case(child_id, state.domain)
                    target = CommCareCase.objects.get_case(parent_id, state.domain)
                    [saved_index] = [item for item in case.indices if item.identifier == name]
                    assert index.tag == f"{{{CASE}}}{name}"
                    assert parent_id == index.text == saved_index.referenced_id
                    assert case.case_id != target.case_id and not case.closed and not target.closed
                    evidence("basic-index-submitted", {"name": name, "caseType": case.type, "parentType": target.type})

        observe("hq")
        if name.isascii():
            author = Authoring(state, {}, base.id, editor_driver, state.operation)
            later_review = republish_linked_form(
                author, base, app_id, 0, 0, "/data/first_member", "basic-dot-connection",
                capture_source=lambda source: evidence("basic-dot-connection-reader-source", source),
            )
            observe("nova-published")
            later_review()


def _basic_registration_connection(state, base, driver, name, *, web):
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring

    author = Authoring(state, {}, base.id, driver, state.operation)
    app_id = base.build(author)
    for position in base.vellum:
        ops.builder_save(author, app_id, *position)
    app = operations.held_app(state, app_id)
    app.cloudcare_enabled = web
    menu = app.modules[0]
    form = menu.forms[0]
    assert form.requires == "none" and form.actions.open_case.condition.is_active()
    form.actions.subcases[0].reference_id = name
    app.save()
    saved = pages.fresh_section_save(driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
    assert saved.save and saved.save.status == 200 and not saved.refused, saved
    form = operations.held_app(state, app_id).get_form(form.unique_id)
    assert form.actions.subcases[0].reference_id == name
    return app_id, menu, form


@pytest.mark.reader("android")
@pytest.mark.parametrize(
    "name,submits",
    [
        pytest.param("parent.probe", True, id="ascii-dot"),
        pytest.param("probeé", True, id="common-unicode"),
        pytest.param("აprobe", True, id="modern-android-only"),
        pytest.param("AⅣprobe", False, id="xml-only"),
        *(pytest.param(name, True, id=f"generated-{name}") for name in ("close", "create", "bind", "instance", "parsererror")),
    ],
)
def test_installed_android_reads_basic_registration_connection_names(
    hq, editor_driver, evidence, monkeypatch, name, submits,
):
    """The Robolectric device uses the host JVM table. The Android 23 instrumented parser verifies the floor."""
    from lxml import etree

    from corehq.form_processor.models import CommCareCase

    from proof.android import observe
    from proof.android.hq import DevicePeer
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.observe.record import Blobs

    original_receipts = DevicePeer._stored

    def read_saved_connections(peer, submissions):
        receipts = original_receipts(peer, submissions)
        for receipt in receipts:
            receipt["connections"] = {
                case_id: {
                    "closed": case.closed,
                    "links": {index.identifier: index.referenced_id for index in case.indices},
                }
                for case_id in receipt["cases"]
                for case in [CommCareCase.objects.get_case(case_id, peer.served.domain)]
            }
        return receipts

    monkeypatch.setattr(DevicePeer, "_stored", read_saved_connections)

    base = registry.base("hq-case-management")
    with hq_check(base.configuration) as (state, _):
        app_id, _, _ = _basic_registration_connection(state, base, editor_driver, name, web=False)
        def observe_android(phase):
            with serve(state, None, app_id, database=_worker_database(), platforms={"android"}) as served:
                archive = observe.release_archive(served)
                blobs, sent, stored = Blobs(), [], []
                result = observe.app(
                    served, blobs, label=f"basic-index-name-{phase}", archive=archive, delivered=True,
                    commands=["m0-f0"], sent=sent, stored=stored,
                )
                observed = blobs.get_json(result["answer"])
                evidence(f"basic-index-android-{phase}", {"name": name, "reader": observed, "submissions": len(sent)})
                if not submits:
                    assert not sent and not stored, observed
                    assert "m0-f0" in str(observed), observed
                    assert any(word in str(observed).lower() for word in ("error", "exception", "invalid", "failed")), observed
                    return
                submission, = sent
                [index] = etree.fromstring(submission).xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
                child_id = index.getparent().getparent().get("case_id")
                receipt, = stored
                assert receipt["form"]["normal"] and child_id in receipt["cases"], receipt
                kept, = etree.fromstring(receipt["form"]["xml"].encode()).xpath(
                    "//*[local-name()='index']/*[local-name()=$name]", name=name,
                )
                [parent] = [
                    node for node in etree.fromstring(receipt["form"]["xml"].encode()).xpath("//*[local-name()='case']")
                    if node.findtext("{*}create/{*}case_type") == "household"
                ]
                parent_id = parent.get("case_id")
                assert kept.text == index.text == parent_id and kept.get("case_type") == "household", receipt
                assert child_id != parent_id
                assert receipt["connections"][child_id] == {"closed": False, "links": {name: parent_id}}
                assert receipt["connections"][parent_id]["closed"] is False

        observe_android("hq")
        if submits and (name.isascii() or name == "probeé"):
            author = Authoring(state, {}, base.id, editor_driver, state.operation)
            later_review = republish_linked_form(
                author, base, app_id, 0, 0, "/data/first_member", "basic-android-connection",
                capture_source=lambda source: evidence("basic-android-connection-reader-source", source),
            )
            observe_android("nova-published")
            later_review()


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize(
    "name", [pytest.param("close", id="ascii-action-name"), pytest.param("probeé", id="unicode-name")],
)
def test_basic_repeat_connections_to_a_selected_parent_follow_worker_row_materialization(
    hq, formplayer_runner, editor_driver, evidence, name,
):
    """A repeat template can stay empty, even when its runtime row has a non-ASCII XML name."""
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.test_receiving_answers import _questions
    from proof.formplayer.walk import questions as form_nodes
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages, hq_case_management as basic

    def source(title):
        form = XFormBuilder(title)
        form.new_question("notes", "Visit notes", "string")
        rows = form.new_group("members", "Household members", "repeatGroup")
        rows.new_question("member_name", "Member name", "string")
        return form.tostring(xml_declaration=True).decode()

    def add_child(actions):
        action = basic._child("/data/members/member_name", reference_id=name)
        action["repeat_context"] = "/data/members"
        actions["subcases"] = [action]

    config = replace(basic.BASE.configuration, privileges=basic.BASE.configuration.privileges | {"CLOUDCARE"})
    chosen = "selected-household"
    unrelated = "unrelated-household"
    database = _worker_database(
        _worker_case(chosen, "household", "Selected household"),
        _worker_case(unrelated, "household", "Unrelated household"),
    )
    with hq_check(config) as (state, _):
        author = Authoring(state, {}, basic.BASE.id, editor_driver, state.operation)
        app_id = basic.BASE.build(author)
        _pages.new_form(author, app_id, 0, case_action="update")
        form_index = len(operations.held_app(state, app_id).modules[0].forms) - 1
        ops.upload_form_source(author, app_id, 0, form_index, source, "selected-parent-repeat")
        ops.builder_save(author, app_id, 0, form_index)
        _pages.save_case_management(
            author, app_id, 0, form_index, change=add_child,
            what="member of the selected household from each repeat",
        )
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = True
        shell = app.modules[0].forms[form_index]
        shell.name = {"en": "Household roster"}
        form_id = shell.unique_id
        app.save()

        def expect_saved_action():
            result = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form_id)
            assert result.save and result.save.status == 200 and not result.refused, result
            shell = operations.held_app(state, app_id).get_form(form_id)
            [action] = shell.actions.subcases
            assert shell.requires == "case"
            assert (action.reference_id, action.repeat_context) == (name, "/data/members")

        def observe(phase):
            with serve(
                state, None, app_id, runner=formplayer_runner, database=database, platforms={"web-apps"},
            ) as release:
                for row_count in (0, 2):
                    with release.run(f"{phase}-{row_count}-rows"):
                        starting_submissions = len(release.hq.submissions)
                        web = apps.web(formplayer_runner, release)
                        menu = _open_command(web, web.navigate(), "Households")
                        result = _open_command(web, menu, "Household roster")
                        assert screen_kind(result) == "entities", result
                        form = web.navigate([*map(str, result["selections"]), chosen])
                        assert screen_kind(form) == "form", form
                        session = form["session_id"]
                        for _ in range(row_count):
                            [add] = [
                                item for item in form_nodes(form["tree"])
                                if item.get("repeatable") == "true" and item.get("exists") == "false"
                            ]
                            form = web.form_request("new-repeat", session, ix=add["ix"])
                            if form.get("status") == "error":
                                break

                        if row_count and not name.isascii():
                            assert form.get("status") == "error", form
                            assert form.get("exception") and len(release.hq.submissions) == starting_submissions, form
                            evidence(f"basic-repeat-connection-{phase}-row-refusal", {"name": name, "error": form["exception"]})
                            continue

                        questions = list(_questions(form["tree"]))
                        member_questions = [question for question in questions if question["caption"] == "Member name"]
                        assert len(member_questions) == row_count
                        entered = {
                            question["ix"]: f"New member {index}"
                            for index, question in enumerate(member_questions, 1)
                        }
                        reply = web.submit(session, entered)
                        assert reply["status"] == "success", reply
                        [submitted] = release.hq.submissions[starting_submissions:]
                        root = etree.fromstring(submitted.instance)
                        indices = root.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
                        assert len(indices) == row_count, submitted.instance
                        for index in indices:
                            child_id = index.getparent().getparent().get("case_id")
                            case = CommCareCase.objects.get_case(child_id, state.domain)
                            [saved] = [edge for edge in case.indices if edge.identifier == name]
                            assert index.text == saved.referenced_id == chosen
                            assert case.type == "member" and not case.closed
                        other = CommCareCase.objects.get_case(unrelated, state.domain)
                        assert other.name == "Unrelated household" and not other.closed
                        evidence(f"basic-repeat-connection-{phase}-{row_count}-rows", {
                            "name": name, "children": len(indices), "selected": chosen,
                        })

        expect_saved_action()
        observe("hq")
        if name.isascii():
            later_review = republish_linked_form(
                author, basic.BASE, app_id, 0, form_index, "/data/notes", "basic-repeat-connection",
                capture_source=lambda source: evidence("basic-repeat-connection-reader-source", source),
            )
            expect_saved_action()
            observe("nova-published")
            later_review()
