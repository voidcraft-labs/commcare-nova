"""An accented property name survives the Basic Case Management save and submit."""

import json
from dataclasses import replace

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step, person_cases
from proof.editors import compare
from proof.editors.conftest import TWO_LANGUAGE_APP, publish_hq_app
from proof.editors.test_case_management_user_index import CASE, _source
from proof.editors.test_hq_own_registration_alert import _hq
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.seams import formplayer_validation
from proof.hq.test_case_processing import _case, _create, _submission
from proof.observe.build import arrange
from proof.observe.hqside import _patched
from proof.observe.sessions import admitted, unmarked_submission


CONFIGURATION = Configuration(privileges={"CLOUDCARE"})
SELECTED, UNTOUCHED = "proof-member", "unselected-member"
ACCENTED, ASCII_NEIGHBOR = "estado_é", "estado_e"
ANSWER = "Visit completed"
APP_NAME = "Accented case property"
MENU_NAME = "Members"
FORM_NAME = "Visit"


def _author_basic_mapping(state, *, key=ACCENTED, web_apps=False, mode="always", additional=()):
    from corehq.apps.app_manager.form_action_diff import make_multi
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, DetailColumn

    app_id = publish_hq_app(state, TWO_LANGUAGE_APP)
    app = operations.held_app(state, app_id)
    module = app.modules[0]
    form = module.forms[0]
    module.forms = [form]
    module.media_image = {}
    app.multimedia_map = {}
    app.name = APP_NAME
    module.name = {"en": MENU_NAME}
    form.name = {"en": FORM_NAME}
    module.case_type = "person"
    for detail in (module.case_details.short, module.case_details.long):
        detail.columns = [DetailColumn(header={"en": "Name"}, model="case", field="name", format="plain")]
    form.requires = "case"
    form.actions.open_case.name_update = ConditionalCaseUpdate()
    form.actions.update_case.condition.type = "always"
    form.actions.update_case.update = {}
    app.save()
    _patched(state, app_id, form.unique_id, _source(form.xmlns), "accented case property")
    _hq(state, "edit_form_actions", app_id, form.unique_id, data=[
        ("requires", "case"),
        ("actions", json.dumps(make_multi(form.actions.to_json()))),
        ("case_mapping_diff", json.dumps({"update_case": {"add": {
            prop: [{"question_path": "/data/note", "update_mode": mode}]
            for prop in (key, *additional)
        }}})),
    ])
    kept = operations.held_app(state, app_id).get_form(form.unique_id).actions.update_case.update
    assert {name: write.question_path for name, write in kept.items()} == {prop: "/data/note" for prop in (key, *additional)}
    assert kept[key].update_mode == mode
    if web_apps:
        from proof.observe.hqside import app_attributes

        app_attributes(state, app_id, {"cloudcare_enabled": True})
    return app_id, form.xmlns


def _assert_wire(submission, key=ACCENTED):
    data = etree.fromstring(submission)
    case, = data.iter(f"{{{CASE}}}case")
    assert case.get("case_id") == SELECTED
    update = case.find(f"{{{CASE}}}update")
    assert update is not None
    assert [(etree.QName(leaf).localname, leaf.text) for leaf in update] == [(key, ANSWER)]


def test_basic_case_management_saves_the_accented_key_without_changing_its_spelling(hq, core_runner, tmp_path):
    with hq_check(CONFIGURATION) as (state, record):
        app_id, xmlns = _author_basic_mapping(state)
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        generated = built.files["modules-0/forms-0.xml"]
        validation = json.loads(formplayer_validation(generated))
        assert validation["validated"], validation

        table = load_answer_table()
        table["novaKinds"]["accented-property-note"] = [ANSWER]
        with admitted(core_runner, arrange(built.files, tmp_path)) as admission:
            assert admission["admitted"], admission["problems"]
            trace = core_runner.session(
                admission["app"], restore=person_cases(TEMPLATE_RESTORE.read_bytes(), [SELECTED]),
                answer_table=table, question_kinds={"/data/note": "accented-property-note"},
            )
        run, = (run for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == xmlns)
        assert run["end"] == "submitted", run.get("refusal")
        submission, _ = unmarked_submission(run)
        _assert_wire(submission)
        snapshot = etree.fromstring(form_step(run)["caseDb"].encode())
        assert snapshot.findtext(f"case[@case_id='{SELECTED}']/{ACCENTED}") == ANSWER

        initial = operations.process_case_blocks(state, _submission(
            _case(SELECTED, _create("person", "Member") + f"<update><{ASCII_NEIGHBOR}>before</{ASCII_NEIGHBOR}></update>"),
            _case(UNTOUCHED, _create("person", "Another") + f"<update><{ACCENTED}>before</{ACCENTED}></update>"),
        ))
        assert initial.refusal is None
        received = operations.process_case_blocks(state, submission, cases=[one.case for one in initial.touched.values()])
        assert received.refusal is None
        assert set(received.touched) == {SELECTED}
        assert received.touched[SELECTED].case.case_json == {ASCII_NEIGHBOR: "before", ACCENTED: ANSWER}


@pytest.mark.reader("android")
@pytest.mark.parametrize(("key", "submits"), [
    pytest.param(ACCENTED, True, id="accented"),
    pytest.param("aЖ", True, id="cyrillic"),
    pytest.param("aΩ", True, id="greek"),
    pytest.param("aⅣ", False, id="roman-numeral"),
    pytest.param("a名字", False, id="han-character"),
    pytest.param("aあ", False, id="hiragana"),
    pytest.param("aЖ١", True, id="mixed-letter-digit"),
])
def test_installed_android_submits_the_accented_case_property_to_hq(hq, monkeypatch, key, submits):
    from io import BytesIO
    from zipfile import ZipFile

    from corehq.form_processor.models import CommCareCase

    from proof.android import observe
    from proof.android.hq import DevicePeer
    from proof.editors.conftest import write_evidence
    from proof.formplayer import hq as forms_hq
    from proof.observe import casedata
    from proof.observe.record import Blobs

    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _author_basic_mapping(state, key=key)
        restore = person_cases(TEMPLATE_RESTORE.read_bytes(), [SELECTED])
        database = casedata.database_of_restore(restore)
        with forms_hq.serve(state, None, app_id, database=database) as release:
            received_properties = []
            original_receipts = DevicePeer._stored

            def receipts(peer, submissions):
                rows = original_receipts(peer, submissions)
                if rows:
                    # The reader restores the transaction fork after each walk.
                    case = CommCareCase.objects.get_case(SELECTED, state.domain)
                    received_properties.append(dict(case.case_json))
                return rows

            monkeypatch.setattr(DevicePeer, "_stored", receipts)
            archive = observe.release_archive(release)
            with ZipFile(BytesIO(archive)) as files:
                path, = (name for name in files.namelist() if name.endswith("modules-0/forms-0.xml"))
                generated = files.read(path).decode()
            assert f"/case/update/{key}" in generated
            blobs, sent, stored = Blobs(), [], []
            result = observe.app(
                release, blobs, label="basic-accented-property", archive=archive,
                commands=["m0-f0"], questions={"/data/note": [ANSWER]},
                installation_languages=("en",), install_diagnostics=True, views=True, sent=sent, stored=stored,
            )
            observed = blobs.get_json(result["answer"])
            walk = observed.get("walks", {}).get("m0-f0")
            write_evidence(f"android-basic-property-name-{key}", {
                "key": key, "form": generated, "install": observed.get("install"),
                "walk": walk, "hq": received_properties, "native": observed if walk is None else None,
            })
            if not submits:
                assert sent == [] and received_properties == [], observed
                if walk is None:
                    assert observed["install"] == "InvalidResource", observed
                    diagnostic = observed["invalidResource"]
                    assert diagnostic["resource"] == f"Form: (Module {MENU_NAME}) - {FORM_NAME}", observed
                    assert f"Parse error in XPath path: [/data/case/update/{key}]" in diagnostic["message"], observed
                else:
                    assert walk["raised"]["class"] == "org.xml.sax.SAXParseException", walk
                    assert 'Element type "n0:a" must be followed' in walk["raised"]["message"], walk
                return
            assert walk is not None, observed
            assert len(sent) == 1, walk
            _assert_wire(sent[0], key)
            receipt, = stored
            assert "raised" not in receipt, receipt
            assert receipt["form"]["normal"] is True
            assert set(receipt["cases"]) == {SELECTED}, receipt
            assert received_properties == [{key: ANSWER}]


@pytest.mark.reader("webapps")
@pytest.mark.parametrize(("key", "opens"), [
    pytest.param(ACCENTED, False, id="accented"),
    pytest.param("aЖ", False, id="cyrillic"),
    pytest.param("aΩ", False, id="greek"),
    pytest.param("aⅣ", False, id="roman-numeral"),
    pytest.param("a名字", False, id="han-character"),
    pytest.param("aあ", False, id="hiragana"),
    pytest.param("aЖ١", False, id="mixed-letter-digit"),
    # Formplayer's lexer reads the letter and Android's API 23 one does not
    # (`proof/android/BasicCaseIndexDeviceTest.java`): no worker writes it.
    pytest.param("aა", False, id="georgian"),
    pytest.param(ASCII_NEIGHBOR, True, id="ascii"),
])
def test_signed_web_apps_distinguishes_case_property_element_names(hq, formplayer_runner, editor_driver, key, opens):
    from corehq.form_processor.models import CommCareCase

    from proof.editors.conftest import write_evidence
    from proof.formplayer import hq as forms_hq
    from proof.observe import casedata
    from proof.webapps import steps
    from proof.webapps.hq import WEB_APPS_PRIVILEGE
    from proof.webapps.session import Session

    config = replace(
        CONFIGURATION,
        privileges=CONFIGURATION.privileges | {WEB_APPS_PRIVILEGE},
        flags=CONFIGURATION.flags | ({"SAVE_ONLY_EDITED_FORM_FIELDS"} if key == "aЖ" else set()),
    )
    with hq_check(config) as (state, _):
        app_id, _ = _author_basic_mapping(state, key=key, web_apps=True, mode="edit" if key == "aЖ" else "always")
        database = casedata.database_of_restore(person_cases(TEMPLATE_RESTORE.read_bytes(), [SELECTED]))
        with forms_hq.serve(state, None, app_id, runner=formplayer_runner, database=database) as release:
            session = Session(release, editor_driver)
            # Read HQ's actual applied case before the signed run restores its fork.
            with release.run("accented-property"):
                run = session._run([
                    *steps.open_app(APP_NAME),
                    *steps.click(steps.MENU_ROW, MENU_NAME, or_skip_to="property-result", within=steps.WITHIN_MS),
                    *steps.select_case(SELECTED),
                    *steps.click(steps.MENU_ROW, FORM_NAME, visible=True, within=steps.WITHIN_MS),
                    *steps.arrive(any_screen=True),
                    {"label": "property-result"}, steps.SCREEN,
                    *([*steps.answer("0", ANSWER), *steps.submit_and_land()] if opens else []),
                ], release.acting, deadline=45)
                assert run.page_errors == [] and run.dialogs == []
                screen, = run.screens
                case = CommCareCase.objects.get_case(SELECTED, state.domain)
                write_evidence(f"web-apps-basic-property-name-{key}", {
                    "key": key, "screen": screen, "hq": dict(case.case_json),
                })
                if opens:
                    assert screen["form"]["title"] == FORM_NAME
                    note, = screen["form"]["questions"]
                    assert note["label"] == "Note", note
                    answer, = run.answered("answer")
                    assert (answer.request_json()["ix"], answer.request_json()["answer"]) == ("0", ANSWER)
                    assert answer.json()["status"] == "accepted", answer.json()
                    submission, = session.hq.submissions
                    _assert_wire(submission.instance, key)
                    assert case.case_json == {key: ANSWER}
                else:
                    assert "form" not in screen, screen
                    assert len(screen["alerts"]) == 1
                    prefix = "estado_" if key == ACCENTED else "a"
                    alert, = screen["alerts"]
                    if key in {"a名字", "aあ"}:
                        assert "UnresolvedResourceException" in alert and f"Parse error in XPath path: [/data/case/update/{key}]" in alert
                    else:
                        assert "SAXParseException" in alert and f'Element type "n0:{prefix}"' in alert
                    assert not session.hq.submissions
                    assert case.case_json == {}


@pytest.mark.reader("android")
@pytest.mark.parametrize(("target", "keys"), [
    pytest.param("child", ("notaЖ",), id="child"),
    pytest.param("worker", ("notaЖ",), id="worker"),
    pytest.param("worker", ("region", "Region", "Status", "commcare_role", "xml_note", "user_type", "w" + "e" * 254),
                 id="worker-case-only-keys"),
    pytest.param("worker", ("first_name", "username", "email"), id="worker-profile-keys"),
    pytest.param("worker", ("external_id",), id="worker-external-id"),
    pytest.param("worker", ("hq_user_id",), id="worker-hq-user-id"),
    pytest.param("child", ("c" * 256, "d" * 1024), id="child-long-keys"),
    pytest.param("worker", ("w" * 256, "v" * 1024), id="worker-long-keys"),
])
def test_installed_android_keeps_a_unicode_basic_mapping_on_each_case_target(
    hq, editor_driver, monkeypatch, request, target, keys,
):
    from contextlib import nullcontext
    from unittest.mock import patch

    from corehq.apps.app_manager.tasks import refresh_data_dictionary_from_app
    from corehq.apps.callcenter.sync_usercase import sync_usercases
    from corehq.form_processor.models import CommCareCase
    from django.db import DataError, transaction

    from proof.android import observe
    from proof.android.hq import DevicePeer
    from proof.editors import pages, vellum
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer import hq as forms_hq
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.registry import Declaration, base
    from proof.observe import casedata
    from proof.observe.record import Blobs

    position = 0 if target == "child" else 1
    question = "/data/first_member" if target == "child" else "/data/visit_note"
    target_type = "member" if target == "child" else "commcare-user"
    source = replace(base("hq-case-management"), declaration=Declaration("android"))

    def change(actions):
        mapping = {"question_path": question, "update_mode": "always", "doc_type": "ConditionalCaseUpdate"}
        writes = actions["subcases"][0]["case_properties"] if target == "child" else actions["usercase_update"]["update"]
        writes.update({name: dict(mapping) for name in keys})

    def stored_mapping(state, app_id):
        actions = operations.held_app(state, app_id).get_module(0).get_form(position).actions
        return actions.subcases[0].case_properties if target == "child" else actions.usercase_update.update

    # Production refreshes the Data Dictionary in a separate Celery task.
    # The proof's eager Celery setting would roll back the editor save too.
    long_keys = any(len(name) > 255 for name in keys)
    queue = patch.object(refresh_data_dictionary_from_app, "apply_async") if long_keys else nullcontext()
    with hq_check(source.configuration) as (state, _), queue as scheduled:
        author = Authoring(state, {}, source.id, editor_driver, state.operation)
        app_id = source.build(author)
        _pages.save_case_management(
            author, app_id, 0, position, change=change, what=f"map an answer to the {target} case",
        )
        assert all(stored_mapping(state, app_id)[name].question_path == question for name in keys)
        form = operations.held_app(state, app_id).get_module(0).get_form(position)
        case_management = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
        write_evidence(f"unicode-{target}-case-management", {
            "pageErrors": case_management.run["pageErrors"], "unsent": case_management.unsent,
            "saveStatus": case_management.save.status if case_management.save else None,
        })
        assert case_management.save and case_management.save.status == 200 and not case_management.refused
        reopened = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        write_evidence(f"unicode-{target}-vellum", {
            "questions": reopened.questions, "saved": reopened.saved,
            "keys": list(stored_mapping(state, app_id)),
        })
        assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
        assert all(stored_mapping(state, app_id)[name].question_path == question for name in keys)
        if scheduled is not None:
            assert any(call.args[0] == (state.domain, app_id) for call in scheduled.call_args_list)
            if target == "worker":
                with pytest.raises(DataError, match=r"character varying\(255\)") as refused, transaction.atomic():
                    refresh_data_dictionary_from_app.run(state.domain, app_id)
                write_evidence("case-dictionary-refresh", {"status": str(refused.value)})
            else:
                # The task catalogs Basic own-case and worker updates. It
                # does not collect the Basic child action's case properties.
                refresh_data_dictionary_from_app.run(state.domain, app_id)
                write_evidence("case-dictionary-refresh", {"status": "completed"})

        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(_case(SELECTED, _create("household", "Member household")).encode()))
        database = casedata.database_of_restore(etree.tostring(restore))

        def observe_submission(stage):
            submitted, stored = [], []
            command = f"m0-f{position}"
            with forms_hq.serve(state, None, app_id, database=database) as release:
                observed_sync = []
                original_receipts = DevicePeer._stored

                def capture_profile_sync(peer, submissions):
                    receipts = original_receipts(peer, submissions)
                    if target != "worker" or not receipts:
                        return receipts
                    submitted = CommCareCase.objects.get_case(release.usercase_id, release.domain)
                    before = {"caseId": submitted.case_id, "externalId": submitted.external_id,
                              "properties": dict(submitted.case_json)}
                    with release.unit.committing(), release.operation("sync-worker-profile", b"case-write"):
                        sync_usercases(release.worker, release.domain, sync_call_center=False)
                    after = CommCareCase.objects.get_case_by_external_id(
                        release.domain, release.worker.get_id, "commcare-user",
                    )
                    assert after is not None
                    observed_sync.append((before, {"caseId": after.case_id, "externalId": after.external_id,
                                                   "properties": dict(after.case_json)}))
                    return receipts

                blobs = Blobs()
                with monkeypatch.context() as patch:
                    patch.setattr(DevicePeer, "_stored", capture_profile_sync)
                    observed = observe.app(
                        release, blobs, label=f"unicode-basic-{target}-{stage}", archive=observe.release_archive(release),
                        installation_languages=("en",), delivered=True, commands=[command], sent=submitted, stored=stored,
                        questions={question: [ANSWER], "/data/head_name": ["Family"], "/data/household_ref": ["family-1"],
                                   "/data/members": ["2"]},
                    )
                write_evidence(f"unicode-{target}-{stage}-receipt", {
                    "device": blobs.get_json(observed["answer"]), "hq": stored,
                })
                [submission] = submitted
                [receipt] = stored
                assert receipt["form"]["normal"] and receipt["form"]["xmlns"] == form.xmlns, receipt
                [block] = [
                    item for item in etree.fromstring(submission).iter(f"{{{CASE}}}case")
                    if all(item.findtext(f"{{{CASE}}}update/{{{CASE}}}{name}") == ANSWER for name in keys)
                ]
                case_id = block.get("case_id")
                row = receipt["cases"][case_id]
                assert row["type"] == target_type, receipt
                if target == "worker":
                    assert case_id == release.usercase_id
                    [(before, after)] = observed_sync
                    assert all(
                        (before["externalId"] if name == "external_id" else before["properties"].get(name)) == ANSWER
                        for name in keys
                    ), before
                    if any(name in keys for name in ("external_id", "hq_user_id")):
                        assert before["externalId"] == ANSWER and before["caseId"] != after["caseId"]
                        assert after["externalId"] == release.worker.get_id
                        assert after["properties"]["hq_user_id"] == release.worker.get_id
                    elif keys == ("first_name", "username", "email"):
                        assert after["caseId"] == before["caseId"]
                        assert all(after["properties"].get(name) != ANSWER for name in keys)
                    else:
                        assert after["caseId"] == before["caseId"]
                        assert all(after["properties"].get(name) == ANSWER for name in keys)
                    write_evidence(f"worker-{stage}-profile-sync", {"before": before, "after": after})
                else:
                    assert all(row["properties"][name] == ANSWER for name in keys), receipt
                    assert block.findtext(f"{{{CASE}}}index/{{{CASE}}}parent") in receipt["cases"]

        observe_submission("hq")

        def check_imported(source):
            if target == "worker":
                assert all(prop["slug"] not in keys for prop in source.get("userProperties", {}).values())
            return []

        journey = f"basic-{request.node.callspec.id}"
        later_review = republish_linked_form(
            author, source, app_id, 0, position, question, journey,
            capture_source=lambda value: write_evidence(f"{journey}-reader-source", value),
            extra_mutations=check_imported,
        )
        assert all(stored_mapping(state, app_id)[name].question_path == question for name in keys)
        observe_submission("nova-reopened")
        later_review()


@pytest.mark.parametrize("length", [256, 1024])
def test_hq_case_dictionary_refuses_worker_keys_longer_than_255(hq, editor_driver, length):
    from django.db import DataError

    from proof.editors.conftest import write_evidence
    from proof.hq.branch import AbortedTransaction
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.registry import base

    source = base("hq-case-management")
    key = "w" + "e" * (length - 1)

    def change(actions):
        actions["usercase_update"]["update"][key] = {
            "question_path": "/data/visit_note", "update_mode": "always",
            "doc_type": "ConditionalCaseUpdate",
        }

    with hq_check(source.configuration) as (state, _):
        author = Authoring(state, {}, source.id, editor_driver, state.operation)
        app_id = source.build(author)
        with pytest.raises(AbortedTransaction) as refused, state.fork():
            _pages.save_case_management(author, app_id, 0, 1, change=change, what="save a long worker case key")
        database_error = refused.value
        while database_error is not None and not isinstance(database_error, DataError):
            database_error = database_error.__cause__ or database_error.__context__
        assert isinstance(database_error, DataError), refused.value
        assert "character varying(255)" in str(database_error)
        form = operations.held_app(state, app_id).get_module(0).get_form(1)
        assert key not in form.actions.usercase_update.update
        write_evidence(f"worker-case-key-editor-refusal-{length}", {
            "length": length, "status": str(database_error),
        })


def _kept_basic_mapping(state, app_id, form_id):
    mappings = operations.held_app(state, app_id).get_form(form_id).actions.update_case.update
    return {name: write.question_path for name, write in mappings.items()}


def test_basic_case_management_browser_and_vellum_keep_the_exact_accented_key(hq, editor_driver):
    from urllib.parse import parse_qsl

    from proof.editors import pages, vellum
    from proof.editors.conftest import write_evidence
    from proof.editors.hq import HQAnswers, editor_build

    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _author_basic_mapping(state, key=ASCII_NEIGHBOR)
        form_id = operations.held_app(state, app_id).modules[0].forms[0].unique_id
        page = pages.CASE_MANAGEMENT
        path, save_path = pages._urls(state, page, app_id, form_id)
        selector = '#case-config-ko input[data-bind^="valueDefault: property.key"]'
        ready = """({ selector, original }) =>
            [...document.querySelectorAll(selector)].filter(input => input.value === original).length === 1"""
        replace_key = """({ selector, original, replacement }) => {
            const input = [...document.querySelectorAll(selector)].find(input => input.value === original);
            input.value = replacement;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
            return input.value;
        }"""
        args = {"selector": selector, "original": ASCII_NEIGHBOR, "replacement": ACCENTED}
        editor_build()
        answers = HQAnswers(state)
        action, arm_selector = page.arm
        run = editor_driver.run([
            {"goto": path},
            {"until": "pages/ready", "arg": {"bar": page.bar}},
            {"waitFor": ready, "arg": args},
            {"eval": replace_key, "arg": args},
            {"until": "pages/armed", "arg": {"action": action, "selector": arm_selector, "bar": page.bar}},
            {"click": f"{page.bar} > .btn:not(.disabled)"},
            {"awaitRequest": {"method": "POST", "pathname": save_path}, "orDialog": True},
            {"until": "pages/saved", "arg": page.bar, "unlessUnsent": True},
            {"settle": True},
        ], answer=answers)
        answers.check()
        assert not run["pageErrors"], run["pageErrors"]
        assert run["outcomes"][3]["value"] == ACCENTED
        assert not run["outcomes"][6].get("unsent"), run
        sent, = (value for value in answers.exchanges if value.method == "POST" and value.path == save_path)
        assert sent.status == 200, sent.response
        fields = dict(parse_qsl(sent.body.decode()))
        diff = json.loads(fields["case_mapping_diff"])
        assert diff["update_case"]["add"][ACCENTED][0]["question_path"] == "/data/note", diff
        expected = {ACCENTED: "/data/note"}
        assert _kept_basic_mapping(state, app_id, form_id) == expected

        reopened = pages.fresh_section_save(editor_driver, state, page, app_id, form_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
        assert not reopened.run["pageErrors"], reopened.run["pageErrors"]
        fields = dict(parse_qsl(reopened.save.body.decode()))
        mappings = json.loads(fields["actions"])["update_case"]["update_multi"]
        assert set(mappings) == {ACCENTED}, mappings
        assert mappings[ACCENTED][0]["question_path"] == "/data/note", mappings
        assert _kept_basic_mapping(state, app_id, form_id) == expected

        label = "Notes for this visit"
        edited = vellum.open_and_save(
            editor_driver, state, app_id, form_id,
            edit={"path": "/data/note", "label": label, "way": "builder-model"},
        )
        assert edited.loaded and edited.saved and not edited.page_errors, (
            edited.load_error, edited.save_refusal, edited.page_errors, edited.form_errors,
        )
        assert label in edited.stored_source
        assert _kept_basic_mapping(state, app_id, form_id) == expected
        write_evidence("basic-accented-property-editors", {
            "storedMapping": expected, "vellumFormErrors": edited.form_errors,
            "vellumSaveAlerts": edited.pre_save_alerts, "storedLabel": label,
        })


@pytest.mark.parametrize(("key", "saves"), [(ACCENTED, False), (ASCII_NEIGHBOR, True)], ids=["accented", "ascii"])
def test_ordinary_case_list_browser_property_save_distinguishes_accented_keys(hq, editor_driver, key, saves):
    from proof.editors import pages
    from proof.editors.conftest import write_evidence

    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _author_basic_mapping(state, key=key)
        app = operations.held_app(state, app_id)
        module = app.modules[0]
        module.case_details.short.columns[0].field = key
        app.save()
        run = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module.unique_id)
        assert not run.run["pageErrors"], run.run["pageErrors"]
        if saves:
            assert run.save and run.save.status == 200 and not run.refused, run
            assert not run.unsent
            assert operations.held_app(state, app_id).modules[0].case_details.short.columns[0].field == key
        else:
            assert run.save is None and run.unsent, run
            assert f"There is an error in your property name: {key}" in str(run.unsent), run.unsent
        write_evidence(f"basic-accented-property-case-list-{key}", {"key": key, "saved": saves, "dialog": run.unsent})


def _edit_unmapped_question_and_reopen(editor_driver, state, app_id, property_key):
    from proof.editors import vellum

    form_id = operations.held_app(state, app_id).get_module(0).get_form(0).unique_id
    label = "Unmapped editor control"
    edited = vellum.open_and_save(editor_driver, state, app_id, form_id, edit={
        "way": "add-questions", "questions": [{"type": "Text", "id": "editor_control", "label": label}],
    })
    reopened = vellum.open_and_save(editor_driver, state, app_id, form_id)
    editor = {}
    for kind, saved in (("edited", edited), ("reopened", reopened)):
        assert saved.loaded and saved.saved and not saved.page_errors, (
            saved.load_error, saved.save_refusal, saved.page_errors,
        )
        assert label in saved.stored_source
        tree = etree.fromstring(saved.stored_source.encode())
        assert tree.xpath("//*[local-name()='input']/@ref") == ["/data/note", "/data/editor_control"]
        editor[kind] = [
            message for question in saved.questions if question["path"] == "/data/note"
            for message in question["messages"] if message["key"] == "mug-caseProperty-error"
        ]
        assert len(editor[kind]) == (1 if property_key != ASCII_NEIGHBOR else 0), saved.questions
        for message in editor[kind]:
            assert message["attribute"] == "caseProperty" and message["level"] == "error"
    assert _kept_basic_mapping(state, app_id, form_id) == {property_key: "/data/note"}
    return editor


@pytest.mark.parametrize("property_key", [ACCENTED, ASCII_NEIGHBOR], ids=["accented", "ascii"])
def test_basic_vellum_edit_marks_only_the_accented_mapping_and_core_still_submits(hq, editor_driver, core_runner, tmp_path, property_key):
    from proof.editors.conftest import write_evidence

    with hq_check(CONFIGURATION) as (state, record):
        app_id, xmlns = _author_basic_mapping(state, key=property_key)
        editor = _edit_unmapped_question_and_reopen(editor_driver, state, app_id, property_key)
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        table = load_answer_table()
        table["novaKinds"]["mapping-note"] = [ANSWER]
        table["novaKinds"]["editor-control"] = ["Unmapped answer"]
        with admitted(core_runner, arrange(built.files, tmp_path)) as installation:
            assert installation["admitted"], installation["problems"]
            trace = core_runner.session(
                installation["app"], restore=person_cases(TEMPLATE_RESTORE.read_bytes(), [SELECTED]),
                answer_table=table, question_kinds={"/data/note": "mapping-note", "/data/editor_control": "editor-control"},
            )
        run, = (item for item in trace["runs"] if (step := form_step(item)) and step.get("xmlns") == xmlns)
        assert run["end"] == "submitted", run
        submission, _ = unmarked_submission(run)
        _assert_wire(submission, property_key)
        assert etree.fromstring(submission).findtext("{*}editor_control") == "Unmapped answer"
        write_evidence(f"basic-accented-vellum-core-{property_key}", {
            "editor": editor, "property": property_key, "submission": submission.decode(),
        })


@pytest.mark.reader("android")
@pytest.mark.parametrize("property_key", [ACCENTED, ASCII_NEIGHBOR], ids=["accented", "ascii"])
def test_basic_vellum_edit_reopens_and_installs_with_its_exact_saved_mapping(hq, editor_driver, monkeypatch, property_key):
    """Vellum's mapping error and the release's case write are separate boundaries."""
    from corehq.form_processor.models import CommCareCase

    from proof.android import observe
    from proof.android.hq import DevicePeer
    from proof.editors.conftest import write_evidence
    from proof.formplayer import hq as forms_hq
    from proof.observe import casedata
    from proof.observe.record import Blobs

    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _author_basic_mapping(state, key=property_key)
        editor = _edit_unmapped_question_and_reopen(editor_driver, state, app_id, property_key)

        restored = person_cases(TEMPLATE_RESTORE.read_bytes(), [SELECTED])
        database = casedata.database_of_restore(restored)
        observed = []
        native_observe_receipts = DevicePeer._stored

        def receipts(peer, submissions):
            rows = native_observe_receipts(peer, submissions)
            if rows:
                observed.append(dict(CommCareCase.objects.get_case(SELECTED, state.domain).case_json))
            return rows

        monkeypatch.setattr(DevicePeer, "_stored", receipts)
        with forms_hq.serve(state, None, app_id, database=database) as release:
            blobs, sent, received = Blobs(), [], []
            result = observe.app(
                release, blobs, label=f"vellum-reopened:{property_key}", archive=observe.release_archive(release),
                delivered=True, commands=["m0-f0"], installation_languages=("en",),
                questions={"/data/note": [ANSWER], "/data/editor_control": ["Unmapped answer"]},
                sent=sent, stored=received,
            )
        answer = blobs.get_json(result["answer"])
        assert answer["install"] == "Installed", answer
        submission, = sent
        _assert_wire(submission, property_key)
        assert etree.fromstring(submission).findtext("{*}editor_control") == "Unmapped answer"
        receipt, = received
        assert receipt["form"]["normal"] is True, receipt
        assert set(receipt["cases"]) == {SELECTED}, receipt
        assert observed == [{property_key: ANSWER}]
        write_evidence(f"basic-accented-vellum-reopened-{property_key}", {
            "editor": editor, "mapping": {property_key: "/data/note"},
            "walk": answer["walks"]["m0-f0"], "receipt": receipt, "storedProperties": observed,
        })

@pytest.mark.parametrize(
    "property_key", [ACCENTED, "aⅣ", "aЖ", "aΩ", ASCII_NEIGHBOR],
    ids=["accented", "roman-numeral", "cyrillic", "greek", "ascii"],
)
def test_vellum_marks_the_same_case_property_in_edit_only_mode(hq, editor_driver, property_key):
    from proof.editors.conftest import write_evidence

    with hq_check(CONFIGURATION) as (state, _):
        app_id, _ = _author_basic_mapping(state, key=property_key, mode="edit")
        result = _edit_unmapped_question_and_reopen(editor_driver, state, app_id, property_key)
        native = operations.held_app(state, app_id)
        kept = native.modules[0].forms[0].actions.update_case.update[property_key]
        assert kept.update_mode == "edit"
        write_evidence(f"basic-accented-edit-only-{property_key}", {"messages": result, "mode": kept.update_mode})


@pytest.mark.parametrize("unicode_first", [False, True], ids=["ascii-first", "non-ascii-first"])
def test_vellum_checks_the_primary_mapping_when_one_question_updates_two_properties(
    hq, editor_driver, core_runner, tmp_path, unicode_first,
):
    from proof.editors import vellum
    from proof.editors.conftest import write_evidence

    unicode_key, ascii_key = "aЖ", "z_note" if unicode_first else "a_note"
    first, second = (unicode_key, ascii_key) if unicode_first else (ascii_key, unicode_key)
    with hq_check(CONFIGURATION) as (state, record):
        app_id, xmlns = _author_basic_mapping(state, key=first, additional=(second,))
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        [question] = [question for question in saved.questions if question["path"] == "/data/note"]
        errors = [message for message in question["messages"] if message["level"] == "error"]
        write_evidence(f"vellum-shared-mapping-{first}", {
            "question": question,
            "mappings": list(_kept_basic_mapping(state, app_id, form.unique_id)),
        })
        assert _kept_basic_mapping(state, app_id, form.unique_id) == {first: "/data/note", second: "/data/note"}
        assert [message["key"] for message in errors] == (["mug-caseProperty-error"] if unicode_first else [])
        assert any(message["level"] == "info" and message["attribute"] == "caseProperty"
                   for message in question["messages"]), question
        def observe(stage):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            table = load_answer_table()
            table["novaKinds"]["mapping-note"] = [ANSWER]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as installation:
                assert installation["admitted"], installation["problems"]
                trace = core_runner.session(
                    installation["app"], restore=person_cases(TEMPLATE_RESTORE.read_bytes(), [SELECTED]),
                    answer_table=table, question_kinds={"/data/note": "mapping-note"},
                )
            run, = (item for item in trace["runs"] if (step := form_step(item)) and step.get("xmlns") == xmlns)
            assert run["end"] == "submitted", run
            submission, _ = unmarked_submission(run)
            case, = etree.fromstring(submission).iter(f"{{{CASE}}}case")
            assert case.get("case_id") == SELECTED
            assert {etree.QName(leaf).localname: leaf.text for leaf in case.find(f"{{{CASE}}}update")} == {
                unicode_key: ANSWER, ascii_key: ANSWER,
            }
            seeded = operations.process_case_blocks(
                state, _submission(_case(SELECTED, _create("person", "Selected person"))),
            )
            assert seeded.refusal is None
            applied = operations.process_case_blocks(state, submission, cases=[seeded.touched[SELECTED].case])
            assert applied.refusal is None
            assert {key: applied.touched[SELECTED].case.case_json[key] for key in (unicode_key, ascii_key)} == {
                unicode_key: ANSWER, ascii_key: ANSWER,
            }
            write_evidence(f"vellum-shared-mapping-submission-{first}-{stage}", submission.decode())

        observe("source")
        from proof.editors.test_first_advanced_parent_write import republish_linked_form
        from proof.matrix.authoring import Authoring
        from proof.matrix.bases.hq_case_management import BASE
        from proof.matrix.registry import Declaration

        base = replace(BASE, configuration=CONFIGURATION, declaration=Declaration("android"))
        author = Authoring(state, {}, "unicode-basic-shared-property", editor_driver, state.operation)
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/note", "unicode-basic-shared-property",
            capture_source=lambda source: write_evidence("unicode-basic-shared-property-reader-source", source),
        )
        assert _kept_basic_mapping(state, app_id, form.unique_id) == {first: "/data/note", second: "/data/note"}
        reopened = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        [same_question] = [question for question in reopened.questions if question["path"] == "/data/note"]
        errors = [message["key"] for message in same_question["messages"] if message["level"] == "error"]
        assert errors == (["mug-caseProperty-error"] if unicode_first else [])
        assert "Record the visit for the linked case" in reopened.stored_source
        observe("published")
        later_review()


@pytest.mark.parametrize("mapping", ["linked", "mixed", "registration"])
def test_vellum_first_mapping_applies_across_basic_case_targets(
    hq, editor_driver, core_runner, tmp_path, mapping,
):
    """Check the first mapped key when one question writes to several Basic case targets."""
    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.registry import Declaration, base

    source = base("hq-case-management")

    configuration = replace(source.configuration, privileges=source.configuration.privileges | {"CLOUDCARE"})
    source = replace(source, configuration=configuration, declaration=Declaration("android"))
    with hq_check(configuration) as (state, record):
        author = Authoring(state, {}, source.id, editor_driver, state.operation)
        app_id = source.build(author)
        if mapping == "registration":
            menu, position, key, path = 0, 0, "zЖ", "/data/head_name"
            additions = {key: [{"question_path": path, "update_mode": "always"}]}
        else:
            menu, position, key, path = 1, 0, "parent/zЖ", "/data/status_note"
            companion = "parent/a_note" if mapping == "linked" else "a_note"
            additions = {
                name: [{"question_path": path, "update_mode": "always"}]
                for name in (companion, key)
            }
        _pages.save_case_management(
            author, app_id, menu, position, diff={"update_case": {"add": additions}},
            what=f"map the same answer to the {mapping} case properties",
        )
        form = operations.held_app(state, app_id).get_module(menu).get_form(position)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        [question] = [question for question in saved.questions if question["path"] == path]
        held = operations.held_app(state, app_id).get_form(form.unique_id)
        updates = held.actions.update_case.update
        assert {name: updates[name].question_path for name in additions} == dict.fromkeys(additions, path)
        write_evidence(f"vellum-{mapping}-secondary-property", {
            "question": question, "updates": list(updates),
        })
        assert not [message for message in question["messages"] if message["level"] == "error"], question
        assert any(message["key"] == "mug-caseProperty-multipleAssignments" for message in question["messages"])

        def observe(stage):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            household = _case("unicode-household", _create("household", "Household").replace("u-1", "test_uuid"))
            member = _case("unicode-member", _create("member", "Member").replace("u-1", "test_uuid")
                           + "<index><parent case_type='household'>unicode-household</parent></index>")
            for case in (household, member):
                restore.append(etree.fromstring(case.encode()))
            table = load_answer_table()
            table["novaKinds"]["mapping-note"] = [ANSWER]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as installation:
                assert installation["admitted"], installation["problems"]
                trace = core_runner.session(
                    installation["app"], restore=etree.tostring(restore),
                    answer_table=table, question_kinds={path: "mapping-note"},
                )
            runs = [
                run for run in trace["runs"]
                if (step := form_step(run)) and step.get("xmlns") == form.xmlns
            ]
            assert runs, trace
            assert all(run["end"] == "submitted" for run in runs), runs
            submission, _ = unmarked_submission(runs[0])
            seeded = operations.process_case_blocks(state, _submission(household + member))
            assert seeded.refusal is None
            applied = operations.process_case_blocks(
                state, submission, cases=[item.case for item in seeded.touched.values()],
            )
            assert applied.refusal is None
            written = [record.case for record in applied.touched.values() if record.case.case_json.get("zЖ") == ANSWER]
            assert len(written) == 1
            assert written[0].type == "household"
            if mapping != "registration":
                assert written[0].case_id == "unicode-household"
                if mapping == "mixed":
                    assert applied.touched["unicode-member"].case.case_json["a_note"] == ANSWER
                else:
                    assert written[0].case_json["a_note"] == ANSWER
            write_evidence(f"vellum-{mapping}-secondary-property-effects-{stage}", submission.decode())

        observe("source")

        review_later_edit = republish_linked_form(
            author, source, app_id, menu, position, path, f"unicode-basic-{mapping}-targets",
            capture_source=lambda payload: write_evidence(f"vellum-{mapping}-reader-source", payload),
        )
        reopened = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
        [question] = [question for question in reopened.questions if question["path"] == path]
        errors = [message["key"] for message in question["messages"] if message["level"] == "error"]
        assert errors == (["mug-caseProperty-error"] if mapping == "registration" else []), question
        updated = operations.held_app(state, app_id).get_form(form.unique_id)
        assert updated.xmlns == form.xmlns
        if mapping == "registration":
            assert updated.actions.open_case.name_update.question_path == "/data/nova_trimmed_head_name"
        write_evidence(f"vellum-{mapping}-reopened-property", {"question": question, "errors": errors})
        assert {name: updated.actions.update_case.update[name].question_path for name in additions} == dict.fromkeys(
            additions, path,
        )
        observe("published")
        review_later_edit()
