"""Where CommCare Android takes a worker after a form, and from a link or an entry point, on HQ's release of Nova's
export.

Contract (``proof/android/README.md``, "Checks", and the ``nav`` request): each test reads HQ's build of a
corpus document as the pull request's own emitter wrote it, published as the corpus captured it
(``proof.rules.conftest.published``, the ``minimum`` export), released and served by HQ's own views
(``proof.formplayer.hq.serve``), and installed from HQ's download of the release (``observe.release_archive``).
Android's own home activity reads the session each navigation leaves (``proof.android.navigation.nav``).

- ``targeted-multi-select-destinations``: one follow-up for each after-submit destination. Home starts no
  screen where the session needs the cases a menu that selects several holds, so a device opens no form of such
  a menu, nor of one under it but from its command. ``firstMenu`` lands on the list of the app's menus,
  ``module`` on the menu's case list, and ``parentMenu`` and ``previous`` on the parent menu, which lists its
  forms and its child menus (the child menu and its parent hold one case type, so one ``case_id``).
- ``targeted-hidden-from-menu``: a link to a form off the menu, and a link into a menu off the menu, open their
  forms; every entry point opens its form, the two that do not ignore display conditions as the two that do,
  with no alert (Android reads no entry point's ``respect-relevancy``).
- ``targeted-form-link-hidden-target`` (finding 58): links to a shown form, to a form whose display condition
  is false for the worker, and to a menu whose condition is false for them. The two forms open, and the menu
  opens with nothing in it.
- ``targeted-preview-android-renders``: the entry point ``update_visit`` launched on a case id no project space
  holds opens "Update visit" anyway (Core checks only that the session holds the datum's key,
  ``CommCareSession.getFirstMissingDatum``), its status starting blank; completing it, the form updates a case the
  phone lacks, which Core's ``CaseXmlParser.loadCase`` refuses as the form saves, so the device quarantines the
  form, sends nothing and tells the worker "Form Record Quarantined". Preview running as Android saves nothing for
  such a form and says so (``lib/preview/platform.ts``, ``entryPointUnheldCaseSubmit``).
- ``targeted-forms-in-menu-above-one-case``: the entry point ``patient_visit`` (after-submit Previous) completed,
  then opened again and left through Back's quit dialog (Discard). Either way home, launched from outside, resets the session and finishes,
  handing RESULT_CANCELED back to the app that opened the link (``SessionLaunchDelegate.kt::exitFromExternalLaunch``),
  so no after-submit runs and the next visit starts fresh.
- ``hq-menus`` as a person leaves it on HQ's pages with Households' forms on the first menu: Register from
  Follow-ups under it returns with the first menu's ``case_id`` ahead of Follow-ups' command, which the next
  command opens on with no list; where the new case is of another type, the return reads a ``case_id`` the
  registration's session does not hold, and home stops at "Error Occurred" once the registration is sent.
- ``hq-case-lists`` with Register on Follow-ups and the registration closing the patient it creates.
  Follow-ups opens on that closed patient and the worker's note reaches it without another list.

The plausible failures: a destination HQ builds as another (``root`` as the app's home, ``parent_module`` as
the form's own menu); a device that opens a menu selecting several cases, so a destination there would be one a
worker reaches; a form off the menu a link or an entry point no longer opens, which would make what Nova says
of Android untrue; a hidden menu a link opens as anything but an empty screen; and a form for a case the phone
lacks that reaches HQ, which would make Preview's refusal to save it untrue; and a deep link's form whose end
keeps the visit going, which would make Preview's return to the phone's home screen untrue.
"""

from __future__ import annotations

from contextlib import contextmanager

import pytest

pytestmark = pytest.mark.reader("android")

DESTINATIONS = "targeted-multi-select-destinations"
HIDDEN = "targeted-hidden-from-menu"
HIDDEN_TARGET = "targeted-form-link-hidden-target"
RENDERS = "targeted-preview-android-renders"
# A case id no project space holds, which the entry point names all the same.
UNHELD_CASE = "targeted-unheld-visit"
# Android's notification for a form its failed save quarantined (notification.quarantine.local.title).
FORM_RECORD_QUARANTINED = "Form Record Quarantined"
FORM_ENTRY = "FormEntryActivity"
MENU = "MenuActivity"
LIST = "EntitySelectActivity"
# Android's Activity.RESULT_CANCELED, which home hands back to the app that opened a deep link once its form ends.
RESULT_CANCELED = 0
# Core's name for what a session needs where a menu selects several cases (SessionFrame.STATE_MULTIPLE_DATUM_VAL).
SELECTED_ENTITIES = "SELECTED_ENTITIES"


@contextmanager
def _served(document, *, change=None):
    """HQ's release of ``document`` as Nova first publishes it, served by HQ's own views, and the archive a
    worker installs of it."""
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.rules.conftest import published

    with published(document, None) as app, formplayer_hq.serve(
        app.unit, document, app.app_id, change=change
    ) as served:
        yield served, observe.release_archive(served)


def _navs(document, label, *, change=None, **asked):
    """The ``nav`` request's records over HQ's release of ``document``, by navigation; a ``sent`` list among
    ``asked`` gains each form the device sent HQ."""
    from proof.android.navigation import nav
    from proof.observe.record import Blobs

    blobs = Blobs()
    with _served(document, change=change) as (served, archive):
        found = nav(served, blobs, label=label, archive=archive, **asked)
    answer = blobs.get_json(found["answer"])
    assert answer["install"] == "Installed", answer
    return answer["navs"]


def _steps(record):
    assert "raised" not in record, record
    return record["steps"]


def _after_form(record):
    """The step home starts after the first form a navigation opened, and that form's step."""
    steps = _steps(record)
    forms = [index for index, step in enumerate(steps) if step["screen"] == FORM_ENTRY]
    assert forms and forms[0] + 1 < len(steps), steps
    return steps[forms[0]], steps[forms[0] + 1]


def _items(step):
    return [item["id"] for item in step["menu"]["items"]]


def test_each_destination_lands_where_the_model_says(android_documents, hq):
    commands = ("m0-f0", "m1-f0", "m2-f0", "m2-f1", "m3-f0", "m4-f0")
    paths = (
        ["m0"],
        ["m0", "m1", "m1-f0"],
        ["m2", "m2-f0"],
        ["m2", "m2-f1"],
        ["m2", "m3", "m3-f0"],
        ["m2", "m4", "m4-f0"],
    )
    navs = _navs(android_documents[DESTINATIONS], "destinations", commands=commands, paths=paths)

    # A menu that selects several cases opens on no device: home starts no screen, its session needing the cases.
    for name in ("command:m0-f0", "command:m3-f0", "path:m0", "path:m0/m1/m1-f0", "path:m2/m3/m3-f0"):
        steps = _steps(navs[name])
        assert steps[-1]["screen"] == "home" and steps[-1]["session"]["needed"] == SELECTED_ENTITIES, (name, steps)
        assert not [step for step in steps if step["screen"] == FORM_ENTRY], (name, steps)

    # firstMenu: the list of the app's menus.
    _, landed = _after_form(navs["command:m1-f0"])
    assert landed["screen"] == MENU and landed["menu"]["id"] is None, landed
    assert _items(landed) == ["m0", "m2"], landed

    # module: the menu's own case list.
    for name in ("command:m2-f1", "path:m2/m2-f1"):
        _, landed = _after_form(navs[name])
        assert landed["screen"] == LIST and landed["session"]["command"] == "m2", (name, landed)

    # parentMenu, and previous from a form of the parent: the parent menu, listing its forms and child menus.
    for name in ("command:m4-f0", "path:m2/m4/m4-f0", "command:m2-f0", "path:m2/m2-f0"):
        _, landed = _after_form(navs[name])
        assert landed["screen"] == MENU and landed["menu"]["id"] == "m2", (name, landed)
        assert _items(landed) == ["m2-f0", "m2-f1", "m3", "m4"], (name, landed)


def test_a_form_off_the_menu_opens_from_a_link_and_from_an_entry_point(android_documents, hq):
    entry_points = {
        "shown_form": "m1-f0",
        "hidden_rest": "m1-f1",
        "hidden_plain": "m1-f2",
        "inside": "m2-f0",
        "inside_plain": "m2-f1",
    }
    navs = _navs(
        android_documents[HIDDEN],
        "hidden-from-menu",
        commands=("m0-f0", "m0-f1"),
        endpoints=[{"id": endpoint} for endpoint in entry_points],
    )

    # Rows 2 and 3: each link opens its target, off the menu or inside a menu off the menu, and home ends there.
    for name, command, header in (
        ("command:m0-f0", "m1-f1", "Hidden menus > Targets > Hidden with rest"),
        ("command:m0-f1", "m2-f0", "Hidden menus > Off the menu > Inside"),
    ):
        _, opened = _after_form(navs[name])
        assert opened["screen"] == FORM_ENTRY and opened["session"]["command"] == command, (name, opened)
        assert opened["form"]["FormEntryActivity.getHeaderString"] == header, (name, opened["form"])
        assert _steps(navs[name])[-1]["screen"] == "home", (name, _steps(navs[name]))

    # Rows 5 and 6, and the shown form: every entry point opens its form, with no alert.
    for endpoint, command in entry_points.items():
        record = navs[f"endpoint:{endpoint}"]
        assert "raised" not in record, record
        assert "handedHome" in record, record
        assert record["handedHome"]["endpoint"] == endpoint, record
        opened = record["landed"]["steps"][0]
        assert opened["screen"] == FORM_ENTRY and opened["session"]["command"] == command, (endpoint, opened)
        assert opened["form"]["loaded"] is True and opened["form"]["alert"] is None, (endpoint, opened["form"])


def test_a_link_to_a_target_its_menu_hides_opens_the_form_and_an_empty_menu(android_documents, hq):
    navs = _navs(android_documents[HIDDEN_TARGET], "hidden-target", commands=("m0-f0", "m0-f1", "m0-f2"))

    for name, command, header in (
        ("command:m0-f0", "m1-f0", "Linked surveys > Targets > Shown"),
        ("command:m0-f1", "m1-f1", "Linked surveys > Targets > Hidden"),
    ):
        _, opened = _after_form(navs[name])
        assert opened["screen"] == FORM_ENTRY and opened["session"]["command"] == command, (name, opened)
        assert opened["form"]["FormEntryActivity.getHeaderString"] == header, (name, opened["form"])

    # The hidden menu opens with nothing in it.
    _, landed = _after_form(navs["command:m0-f2"])
    assert landed["screen"] == MENU and landed["menu"]["id"] == "m2", landed
    assert landed["menu"]["items"] == [], landed


def test_an_entry_point_to_a_case_the_phone_lacks_opens_blank_and_its_completion_is_read(android_documents, hq):
    """``update_visit`` names a case no project space holds and completes the form it opens. The form opens, its
    status question holding no answer; the device sends HQ nothing, and the worker is told "Form Record
    Quarantined": Android processes the form as it saves it, Core refuses the update, and the failed save
    quarantines the form, never processed, the reading Preview's ``entryPointUnheldCaseSubmit`` holds for Android
    (its outcome A)."""
    sent = []
    navs = _navs(
        android_documents[RENDERS],
        "unheld-case",
        endpoints=[{"id": "update_visit", "arguments": [UNHELD_CASE], "complete": True}],
        sent=sent,
    )

    record = navs["endpoint:update_visit"]
    assert "raised" not in record, record
    opened = record["landed"]["steps"][0]
    assert opened["screen"] == FORM_ENTRY and opened["session"]["command"] == "m1-f0", opened
    (status,) = [
        question
        for screen in opened["form"]["screens"]
        for question in screen["questions"]
        if question["reference"].startswith("/data/status")
    ]
    assert status["answer"] is None, status
    assert sent == [], sent
    assert FORM_RECORD_QUARANTINED in record["landed"]["notifications"], record["landed"]


@pytest.mark.parametrize("choice_pair", [
    "different", "same", "first-unheld", "second-unheld",
    "first-unheld-read", "second-unheld-read",
])
def test_android_entry_point_keeps_independent_choices_from_one_list(
    android_documents, hq, core_runner, android_walk_evidence, choice_pair,
):
    from lxml import etree

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.formplayer import apps, hq as formplayer_hq
    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database
    from proof.observe.record import Blobs

    document_id = "targeted-independent-form-choices"
    document = android_documents[document_id]
    database = document_case_database(document)
    people = [row for row in database.cases if row.case_type == "person"]
    first, second = people[:2]
    reads_only = choice_pair.endswith("-read")
    case_ids, preloads = {
        "different": ([first.case_id, second.case_id], [first.name, second.name]),
        "same": ([first.case_id, first.case_id], [first.name, first.name]),
        "first-unheld": ([UNHELD_CASE, second.case_id], None),
        "second-unheld": ([first.case_id, UNHELD_CASE], None),
    }[choice_pair.removesuffix("-read")]
    if reads_only:
        preloads = ["" if case_id == UNHELD_CASE else person.name
                    for case_id, person in zip(case_ids, (first, second), strict=True)]
    with apps.published(document, core_runner, "maximum") as published:
        author = Authoring(published.unit, {}, document_id, operation=published.unit.operation)
        _pages.save_form_attributes(
            author, published.app_id, 0, 0, [("session_endpoint_id", "two_people")],
            "give the two separately chosen people a form link",
        )
        if reads_only:
            with published.unit.operation("make-both-choices-read-only", b"no-case-updates"):
                app = operations.held_app(published.unit, published.app_id)
                form = app.get_module(0).get_form(0)
                for load in form.actions.load_update_cases:
                    load.case_properties.clear()
                app.save()
        with formplayer_hq.serve(published.unit, None, published.app_id, database=database) as served:
            blobs, sent = Blobs(), []
            observed = nav(
                served, blobs, label=f"android-deep-link-pair-{choice_pair}",
                archive=observe.release_archive(served), sent=sent, endpoints=[
                    {"id": "two_people", "arguments": case_ids, "complete": True},
                ],
            )
            answer = blobs.get_json(observed["answer"])
            android_walk_evidence({"answer": answer, "sent": [item.decode("utf-8") for item in sent]})
            assert answer["install"] == "Installed", answer
            record = answer["navs"]["endpoint:two_people"]
            assert "raised" not in record, record
            [opened, *_] = record["landed"]["steps"]
            assert opened["screen"] == FORM_ENTRY and opened["form"]["loaded"], opened
            if preloads is None:
                assert not sent
                assert FORM_RECORD_QUARANTINED in record["landed"]["notifications"], record
                return
            [submission] = sent
            payload = etree.fromstring(submission)
            assert [payload.findtext("{*}" + name) for name in ("first_record", "starting_record")] == preloads
        if reads_only:
            assert not payload.xpath("//*[local-name()='case'][./*[local-name()='update' or local-name()='close']]")
            return
            for property_name, case_id in zip(("first_note", "second_note"), case_ids, strict=True):
                [block] = payload.xpath(
                    "//*[local-name()='case'][./*[local-name()='update']/*[local-name()=$key]]",
                    key=property_name,
                )
                assert block.get("case_id") == case_id


@pytest.mark.parametrize("reading", ["no-read", "guarded-read", "active-read"])
def test_android_opens_an_inline_search_link_without_loading_its_remote_instance(
    android_documents, hq, android_walk_evidence, reading,
):
    """Android keeps the supplied case but an evaluated Search read has no instance."""
    import json
    from dataclasses import replace

    from lxml import etree

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database
    from proof.observe.record import Blobs
    from proof.webapps.hq import authored_project

    document = android_documents["hq-search"]
    database = document_case_database(document)
    selected = next(case for case in database.cases if case.case_type == "client")
    other = replace(selected, case_id="other-inline-visit", name="Other visit")
    database = replace(database, cases=(selected, other))

    def configure(config):
        return replace(config, flags=config.flags | {"SESSION_ENDPOINTS", "CASE_SEARCH_ADVANCED", "SYNC_SEARCH_CASE_CLAIM"},
                       case_search_enabled=True)

    def read_results(root, _form):
        [model] = root.xpath("//*[local-name()='model']")
        [data] = model.xpath("./*[local-name()='instance'][1]/*")
        xf = f"{{{etree.QName(model).namespace}}}"
        ns = f"{{{etree.QName(data).namespace}}}"
        etree.SubElement(data, f"{ns}fixture_members")
        etree.SubElement(model, f"{xf}instance", id="results:inline", src="jr://instance/remote/results:inline")
        value = "join(' ', instance('results:inline')/results/case/@case_id)"
        if reading == "guarded-read":
            value = f"if(false(), {value}, 'Branch was skipped')"
        etree.SubElement(model, f"{xf}bind", nodeset="/data/fixture_members", calculate=value, type="xsd:string")

    with authored_project(document, "A", configure=configure) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        module = operations.held_app(project.unit, project.app_id).get_module(2)
        search = {
            "properties": [{"name": "name", "label": "Name", "appearance": ""}],
            "default_properties": [],
            "custom_sort_properties": [],
            "auto_launch": True,
            "inline_search": True,
        }
        body, content_type = ops.form_body([
            ("type", json.dumps("case")), ("search_properties", json.dumps(search)),
        ])
        ops.post(author, "edit_module_detail_screens", [project.app_id, module.unique_id],
                 body, content_type, "turn on inline Search in the app editor")
        _pages.save_form_attributes(author, project.app_id, 2, 0, [("session_endpoint_id", "inline_visit")],
                                    "give the visit form an inline Search link")
        if reading != "no-read":
            ops.set_form_source(author, project.app_id, 2, 0, read_results, what="read the inline query in the form")
        with project.released(None, database=database, label="android-inline-endpoint") as release:
            blobs, sent = Blobs(), []
            run = nav(release, blobs, label="android-inline-endpoint",
                      archive=observe.release_archive(release), sent=sent, endpoints=[
                          {"id": "inline_visit", "arguments": [selected.case_id], "complete": True},
                      ])
            answer = blobs.get_json(run["answer"])
            exchanges = blobs.get_json(run["hq"])
            requests = [request for request in exchanges if "/phone/case_fixture/" in request["url"]]
            android_walk_evidence({"answer": answer, "queries": requests, "exchanges": exchanges})
            assert answer["install"] == "Installed", answer
            opened = answer["navs"]["endpoint:inline_visit"]["landed"]["steps"][0]
            assert opened["screen"] == FORM_ENTRY, opened
            assert opened["session"]["selectedCase"] == selected.case_id, opened
            assert not requests and not [request for request in exchanges if "/phone/search/" in request["url"]]
            if reading == "active-read":
                assert not opened["form"]["loaded"] and not sent, opened
                alert = opened["form"]["alert"]["msg"]
                assert "/data/fixture_members" in alert and "has not been loaded" in alert, opened
                return
            assert opened["form"]["loaded"] and not opened["form"].get("alert"), opened
            [receipt] = sent
            members = etree.fromstring(receipt).xpath("./*[local-name()='fixture_members']/text()")
            assert members == (["Branch was skipped"] if reading == "guarded-read" else [])


def test_reaching_shared_forms_by_android_intent_keeps_each_routes_command_and_breadcrumb(android_documents, hq):
    routes = {
        "visit": ("m0-f1", "Visits", "Visit notes"),
        "clinic_visit": ("m1-f1", "Clinic", "Visit notes"),
        "private_notes": ("m0-f3", "Visits", "Private notes"),
        "clinic_private": ("m1-f3", "Clinic", "Private notes"),
    }
    paths = [["m0", "m0-f1"], ["m1", "m1-f1"]]
    navs = _navs(
        android_documents["targeted-listed-forms"],
        "listed-forms",
        endpoints=[{"id": key} for key in routes],
        paths=paths,
    )
    for endpoint, (command, menu, title) in routes.items():
        record = navs[f"endpoint:{endpoint}"]
        assert record["handedHome"]["endpoint"] == endpoint, record
        opened = record["landed"]["steps"][0]
        assert opened["screen"] == FORM_ENTRY and opened["session"]["command"] == command, (endpoint, opened)
        assert opened["form"]["loaded"] and opened["form"]["alert"] is None, (endpoint, opened)
        assert opened["form"]["FormEntryActivity.getHeaderString"] == f"Field visits > {menu} > {title}", opened

    for path, menu in zip(paths, ("Visits", "Clinic"), strict=True):
        steps = _steps(navs[f"path:{'/'.join(path)}"])
        opened = next(step for step in steps if step["screen"] == FORM_ENTRY)
        assert opened["session"]["command"] == path[-1], opened
        assert opened["form"]["loaded"] and opened["form"].get("alert") is None, opened
        assert opened["form"]["FormEntryActivity.getHeaderString"] == f"Field visits > {menu} > Visit notes", opened


@pytest.mark.parametrize("other_type", [False, True], ids=["same-type", "other-type"])
def test_a_form_a_deep_link_opened_ends_the_visit_submitted_or_left(android_documents, hq, other_type):
    """Android finishes a visit a deep link opened when its first form ends, submitted or left, before any
    after-submit runs: home resets the session and hands RESULT_CANCELED back to the app that opened the link
    (``SessionLaunchDelegate.kt::exitFromExternalLaunch``, ``ccodk_exit_after_form_submission`` true unless the
    caller says otherwise). ``patient_visit``'s after-submit is Previous, which Web Apps follows to the first
    menu; Preview running as Android shows the phone's home screen on a new session
    (``lib/session/store.ts::previewEntryPointVisit``)."""
    doc = android_documents["targeted-forms-in-menu-above-one-case"]
    def menus(app):
        if other_type:
            app["modules"][1].update(case_type="household", put_in_root=False)

    fresh_path = ["m1", "m1-f0"] if other_type else ["m1-f0"]
    navs = _navs(
        doc,
        "first-menu-patient",
        endpoints=[{"id": "patient_visit", "arguments": ["patient-2"], "complete": True}],
        change=menus, paths=[fresh_path],
    )
    submitted = navs["endpoint:patient_visit"]
    assert "raised" not in submitted, submitted
    opened, returned = _after_form(submitted["landed"])
    assert opened["session"]["command"] == "m0-f0", opened
    assert opened["session"]["selectedCase"] == "patient-2", opened
    assert returned["screen"] == "home" and returned["session"]["command"] is None, returned
    assert "selectedCase" not in returned["session"], returned
    assert submitted["landed"]["finished"] is True, submitted["landed"]
    assert submitted["landed"]["resultCode"] == RESULT_CANCELED, submitted["landed"]
    left = _navs(
        doc,
        "first-menu-patient-left",
        change=menus, endpoints=[{"id": "patient_visit", "arguments": ["patient-2"], "leave": True}],
    )["endpoint:patient_visit"]
    assert "raised" not in left, left
    assert any(step["screen"] == FORM_ENTRY for step in _steps(left["landed"])), left
    assert left["landed"]["finished"] is True, left["landed"]
    assert left["landed"]["resultCode"] == RESULT_CANCELED, left["landed"]
    fresh = _steps(navs["path:" + "/".join(fresh_path)])
    assert any(step["screen"] == LIST for step in fresh), fresh


@pytest.mark.parametrize("layout", ["basic", "advanced"])
def test_list_actions_open_the_parent_form_or_the_form_creating_a_member(android_documents, hq, layout):
    paths = [
        ["m2", "@case:household-2", "@action:0"],
        ["m1", "@case:household-2", "@action:0"],
    ]
    navs = _navs(android_documents[f"case-list-action-{layout}"], "list-action-roles", paths=paths)
    for path, command in zip(paths, ("m3-f0","m3-f1"), strict=True):
        steps = _steps(navs["path:"+"/".join(path)])
        forms = [step for step in steps if step["screen"] == FORM_ENTRY]
        assert forms and forms[0]["session"]["command"] == command, steps
        assert any((step.get("list") or {}).get("took") == 0 for step in steps), steps


def test_menu_badges_are_read_and_shortened_on_the_installed_android_app(android_documents, hq):
    walks = _navs(android_documents["targeted-menu-badges"], "menu-badges", paths=[["m0"]])
    screens = [step["menu"] for step in _steps(walks["path:m0"]) if step.get("menu")]
    menu = next(screen for screen in screens if screen["id"] == "m0")
    assert [(item["id"], item.get("badge")) for item in menu["items"]] == [
        ("m0-f0", None), ("m0-f1", ""), ("m0-f2", "999+"),
        ("m0-f3", "999+"), ("m0-f4", "214.."), ("m0-f5", "Équ.."),
    ]


def test_generated_navigation_badges_are_used_in_the_android_release(android_documents, hq, android_walk_evidence):
    from proof.formplayer.apps import override_navigation_badges

    walks = _navs(
        android_documents["targeted-menu-badges"], "generated-navigation-badges",
        change=override_navigation_badges, paths=[[], ["m0"]],
    )
    android_walk_evidence(walks)
    menu = _steps(walks["path:"])[-1]["menu"]
    assert [(item["id"], item.get("badge")) for item in menu["items"]] == [("m0", "Urg.."), ("m1", None)]
    forms = _steps(walks["path:m0"])[-1]["menu"]
    assert [(item["id"], item.get("badge")) for item in forms["items"]] == [
        ("m0-f0", None), ("m0-f1", ""), ("m0-f2", "999+"),
        ("m0-f3", "999+"), ("m0-f4", "214.."), ("m0-f5", "Rea.."),
    ]


def test_a_worker_can_hold_a_grid_label_to_hear_it_and_choose_that_command(android_documents, hq):
    navs = _navs(
        android_documents["targeted-menu-layouts"],
        "menu-layouts",
        paths=[[], ["m0"], ["m2"], ["m0", "m1-f0"]],
        hold_spoken_label="4aebda3a657a0d8f532d11ceacb1679081d7bdf7d7d301a53f1096af3580be91",
    )
    root = _steps(navs["path:"])[-1]["menu"]
    assert root["view"] == "GridView"
    assert [(item["id"], item["playedOnHold"]) for item in root["items"]] == [("m0", True), ("m2", False)]
    shared = _steps(navs["path:m0"])[-1]["menu"]
    assert shared["view"] == "GridView"
    assert [(item["id"], item["playedOnHold"]) for item in shared["items"]] == [("m0-f0", False), ("m1-f0", True)]
    listed = _steps(navs["path:m2"])[-1]["menu"]
    assert listed["view"] == "ListView"
    assert [item["id"] for item in listed["items"]] == ["m2-f0", "m2-f1"]
    assert listed["items"][0]["audio"]["held"] is True
    assert any(step.get("screen") == FORM_ENTRY for step in _steps(navs["path:m0/m1-f0"]))


def _register_walk(project, menu, label, evidence):
    from proof.android import observe
    from proof.android.navigation import nav
    from proof.observe.record import Blobs

    path = [menu, "@action:0", f"{menu}-f0"]
    with project.released(None, label=label) as release:
        blobs, sent = Blobs(), []
        run = nav(release, blobs, label=label, archive=observe.release_archive(release), sent=sent, paths=[path])
        answer = blobs.get_json(run["answer"])
    evidence({"answer": answer, "sent": [one.decode() if isinstance(one, bytes) else one for one in sent]})
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    return _steps(answer["navs"]["path:" + "/".join(path)]), sent


def test_register_returns_to_the_patient_it_just_closed(android_documents, hq, android_walk_evidence):
    """workflow.py::CaseListFormWorkflow._get_stack_frames counts the new ID even when the case is closed.

    Android's FormRecordProcessor.performPurge is off by default (DeveloperPreferences.isAutoPurgeEnabled).
    Core's CommCareSession.getFirstMissingDatum accepts the returned ID. Replaying the list of open
    patients would lose it and could put the note on another patient.
    """
    from lxml import etree

    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.webapps.hq import authored_project

    def close(actions):
        actions["close_case"]["condition"] = {"type": "always"}

    document = android_documents["hq-case-lists"]
    with authored_project(document, "A") as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        app_id = project.app_id
        _pages.save_case_management(author, app_id, 0, 0, change=close, what="close the new patient")
        registration = operations.held_app(project.unit, app_id).get_module(0).get_form(0)
        _pages.save_module_attributes(author, app_id, 1, [
            ("case_list_form_id", registration.unique_id),
            ("case_list_form_label", "Register"),
            ("case_list_post_form_workflow", "default"),
        ], "follow up with the new patient")
        _pages.save_case_actions(author, app_id, 1, 0, updates={"follow_note": "/data/follow_note"})
        steps, sent = _register_walk(project, "m1", "android-register-closed-patient", android_walk_evidence)

    first, second = [index for index, step in enumerate(steps) if step["screen"] == FORM_ENTRY]
    [listing] = [step["list"] for step in steps if "list" in step]
    assert listing["took"] == 0, listing
    opened, follow_up = steps[first], steps[second]
    assert opened["session"]["command"] == "m0-f0", opened
    registration_xml, follow_up_xml = sent
    case = "{http://commcarehq.org/case/transaction/v2}"
    [block] = etree.fromstring(registration_xml).iter(case + "case")
    created = block.get("case_id")
    assert created and block.findtext(f"{case}create/{case}case_type") == "patient", registration_xml
    assert block.find(case + "close") is not None, registration_xml
    [returned] = steps[first + 1:second]
    assert returned["screen"] == MENU and returned["chose"] == "m1-f0", returned
    assert returned["session"]["command"] == "m1" and returned["session"]["selectedCase"] == created, returned
    assert follow_up["session"]["command"] == "m1-f0" and follow_up["session"]["selectedCase"] == created, follow_up
    submitted = etree.fromstring(follow_up_xml)
    [update] = submitted.iter(case + "case")
    note = update.findtext(f"{case}update/{case}follow_note")
    assert update.get("case_id") == created and note and note == submitted.findtext("{*}follow_note"), follow_up_xml
    # Cases.java::read replaces the one UUID drawn on the device in both snapshots.
    for step, expected_note in ((opened, None), (follow_up, note.strip())):
        saved = step["form"]["saved"]
        assert saved["finishing"] and saved["resultCode"] == -1, saved
        [patient] = [row for row in saved["cases"] if row["id"].startswith("@device-case:")]
        assert patient["type"] == "patient" and patient["closed"], patient
        assert patient["properties"].get("follow_note") == expected_note, patient


@pytest.mark.parametrize("host_type", ["household", "patient"], ids=["first-menu-type", "another-type"])
def test_a_register_return_through_a_first_menu_needs_the_first_menu_case_in_the_registration(
    android_documents, hq, android_walk_evidence, host_type
):
    """Register from Follow-ups, under a menu that shows its forms on the first menu, returning to the new case,
    then the worker chooses Follow-ups' follow-up on the menu home starts.

    HQ builds the return frame with the first menu's ``case_id`` ahead of Follow-ups' command, matched to the
    registration form's datums by type (``workflow.py::CaseListFormWorkflow._add_stack_children_for_target``,
    ``_find_best_match``): the new case where it is the first menu's type, and otherwise
    ``instance('commcaresession')/session/data/case_id``, a value the registration's session does not hold. Core
    takes a datum whose key the session holds as chosen (``CommCareSession.getFirstMissingDatum``). Contract: with
    the first menu's type, Android lands on Follow-ups' forms holding the new case and opens the follow-up on it with
    no list, its note reaching that case; with another type the device saves and sends the registration, then
    fails to run the return: home shows "Error Occurred" naming that read and leaves the session on the
    registration's command, so the worker goes on from nowhere the app offers. Plausible failures: a device that
    lands anywhere with another type, which would make the refusal of this return in Nova a refusal of something
    Android runs, and a lost registration."""
    from lxml import etree

    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.variants.menus_and_case_lists import registration_under_a_display_only_menu_sharing_its_case
    from proof.webapps.hq import authored_project

    document = android_documents["hq-menus"]
    with authored_project(document, "A") as project:
        # As proof/formplayer/test_end_of_form.py::_register_under_a_first_menu leaves the app.
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        registration_under_a_display_only_menu_sharing_its_case(author, project.app_id)
        _pages.save_case_actions(author, project.app_id, 2, 0, updates={"follow_up_note": "/data/follow_up_note"})
        if host_type != "household":
            _pages.save_module_attributes(author, project.app_id, 1, [("case_list_form_id", "")], "clear Register")
            for menu in (0, 2):
                _pages.save_module_attributes(author, project.app_id, menu, [("case_type", host_type)], "case type")
        steps, sent = _register_walk(project, "m2", f"android-register-{host_type}", android_walk_evidence)
    forms = [index for index, step in enumerate(steps) if step["screen"] == FORM_ENTRY]
    registration = steps[forms[0]]
    assert registration["session"]["command"] == "m0-f0", registration
    receipt = etree.fromstring(sent[0])
    assert receipt.xpath("string(//*[local-name()='case_type'])") == host_type, sent[0]
    created = receipt.xpath("string(//*[local-name()='case']/@case_id)")
    if host_type != "household":
        assert len(forms) == 1 and forms[0] + 2 == len(steps), steps
        stopped = steps[-1]
        assert stopped["screen"] == "home" and stopped["session"]["command"] == "m0-f0", stopped
        assert stopped["alert"]["title"] == "Error Occurred", stopped
        assert "instance(commcaresession)/session/data/case_id" in stopped["alert"]["msg"], stopped
        assert len(sent) == 1, sent
        return
    assert len(forms) == 2 and forms[1] == forms[0] + 2, steps
    landed, follow_up = steps[forms[0] + 1], steps[forms[1]]
    assert landed["screen"] == MENU and landed["chose"] == "m2-f0", landed
    assert landed["session"]["command"] == "m2" and landed["session"]["selectedCase"] == created, landed
    assert follow_up["session"]["command"] == "m2-f0" and follow_up["session"]["selectedCase"] == created, follow_up
    assert follow_up["form"]["loaded"] is True, follow_up
    assert len(sent) == 2, sent
    [block] = etree.fromstring(sent[1]).xpath("//*[local-name()='case']")
    assert block.get("case_id") == created, sent[1]
