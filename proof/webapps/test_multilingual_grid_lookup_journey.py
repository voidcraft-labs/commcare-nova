"""The same released grid app serves each worker their media and assigned choices."""

from dataclasses import replace
from hashlib import sha256
from pathlib import PurePosixPath

import pytest
from lxml import etree

from proof.editors import compare, pages
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.formplayer import hq as formplayer_hq
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.test_lookup_upload import workbook
from proof.matrix import media, ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, shared_table_journey
from proof.observe import build, casedata
from proof.webapps import steps
from proof.webapps.session import Session

pytestmark = pytest.mark.reader("webapps")

APP = "Assigned clinic visits"
MENU = "Clinic visits"
TAG = shared_table_journey.TABLE["tag"]
CASE_ID = "assigned-grid-visit"
IMAGE = "jr://file/commcare/image/"
CASE_IMAGES = {lang: f"{IMAGE}list-clinic-{lang}.png" for lang in ("en", "fra")}
QUESTION_IMAGES = {lang: f"{IMAGE}form-clinic-{lang}.png" for lang in ("en", "fra")}
LATER_IMAGE = f"{IMAGE}form-clinic-new-fra.png"
NOVA_DEFAULT = "Scheduled clinic visit"
PEOPLE = (("en", "east-worker", "east"), ("fra", "west-worker", "west"), ("en", "unassigned-worker", None))
CASE_NS = "http://commcarehq.org/case/transaction/v2"
VISIBLE_CHOICES = {"eval": """() => {
    const field = document.querySelector('#webforms .q');
    return [...field.querySelectorAll('input[type=radio]')].map(input => input.labels[0].textContent.trim());
}"""}
CONFIG = Configuration(privileges={"CLOUDCARE", "LOOKUP_TABLES"})
BASE = replace(shared_table_journey.BASE, id="hq-multilingual-grid-assigned-lookup", configuration=CONFIG, exhibits=())


def test_same_labels_bind_by_label_only_in_the_controls_that_submit_labels(
    hq, editor_driver, formplayer_runner, evidence,
):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    def source(name):
        form = XFormBuilder(name)
        choices = {"clinic_a": "Riverside", "clinic_b": "Riverside", "mobile": "Mobile clinic"}
        for field, data_type in (
            ("radio", "select1"), ("checkboxes", "select"), ("dropdown", "select1"),
            ("multi", "select"), ("search", "select1"), ("cycle", "select1"),
        ):
            form.new_question(field, field, data_type, choices=choices)
        root = etree.fromstring(form.tostring())
        for field, appearance in (("dropdown", "minimal"), ("multi", "minimal"),
                                  ("search", "combobox"), ("cycle", "button-select")):
            [question] = root.xpath(f"//*[@ref='/data/{field}' and starts-with(local-name(), 'select')]")
            question.set("appearance", appearance)
        return etree.tostring(root, encoding="utf-8", xml_declaration=True).decode()

    with hq_check(CONFIG) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = _pages.new_app(author)
        app_name = "Same label, different codes"
        _pages.rename_app(author, app_id, app_name)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Choice layouts")
        ops.upload_form_source(author, app_id, 0, 0, source, "Pick a clinic")
        saved = ops.builder_save(author, app_id, 0, 0)
        assert not saved.question_errors(), saved.question_errors()
        form_name = operations.held_app(unit, app_id).modules[0].forms[0].name["en"]
        database = casedata.CaseDatabase(user_id=casedata.USER_ID, username=casedata.USERNAME,
                                         user_data=(), cases=())
        with formplayer_hq.serve(unit, None, app_id, runner=formplayer_runner, database=database) as release:
            session = Session(release, editor_driver)
            walk = [
                *steps.open_app(app_name), *steps.choose("Choice layouts"), *steps.choose(form_name),
                *steps.arrive(form=True),
            ]
            for selector, position in (
                ("#webforms .q input[type=radio]", 1),
                ("#webforms .q input[type=checkbox]", 2),
                ("#webforms .q input[type=checkbox]", 1),
            ):
                walk.extend([
                    {"mark": True},
                    {"eval": f"() => document.querySelectorAll({selector!r})[{position}].click()"},
                    {"awaitRequest": {"method": "POST", "pathname": steps.ANSWER}, "sinceMark": True},
                    steps.SETTLE,
                ])
            checkbox_state = len(walk)
            walk.append({"eval": """() => Array.from(document.querySelectorAll('#webforms .q input[type=checkbox]'),
                         ({checked}) => checked)"""})
            walk.extend([
                *steps.answer("2", "2"), *steps.answer("3", "1 2"),
                *steps.answer("4", "2"), *steps.answer("5", "2", choices=3),
                steps.SCREEN, *steps.submit_form(),
            ])
            run = session.run(walk)
            evidence("same-label-choice-widgets", {"screens": run.screens, "checked": run.value(checkbox_state),
                                                   "answers": [exchange.json() for exchange in run.answered("answer")]})
            assert run.page_errors == [], run.page_errors
            assert run.value(checkbox_state) == [True, True, True], run.screens
            [submitted] = [entry for entry in session.hq.submissions if entry.instance]
            root = etree.fromstring(submitted.instance)
            assert {name: root.findtext("{*}" + name) for name in (
                "radio", "checkboxes", "dropdown", "multi", "search", "cycle",
            )} == {"radio": "clinic_a", "checkboxes": "mobile clinic_a", "dropdown": "clinic_b",
                   "multi": "clinic_a clinic_a", "search": "clinic_b", "cycle": "clinic_b"}


def test_active_listed_command_keeps_its_own_submit_wording(
    hq, editor_driver, formplayer_runner, evidence,
):
    from corehq.apps.app_manager.models import ShadowModule
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from proof.editors.conftest import save_section

    config = replace(CONFIG, flags={"APP_BUILDER_SHADOW_MODULES"})
    base = replace(BASE, configuration=config)
    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
        app_id = _pages.new_app(author)
        app_name = "Clinic visit routes"
        _pages.rename_app(author, app_id, app_name)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Ordinary visits")

        def form_source(name):
            form = XFormBuilder(name)
            form.new_question("note", "Original visit note", "string")
            return form.tostring().decode("utf-8")

        ops.upload_form_source(author, app_id, 0, 0, form_source, "Record visit")
        app = operations.held_app(unit, app_id)
        module = app.modules[0]
        form = module.forms[0]
        listed = app.add_module(ShadowModule.new_module("Clinic visits", "en"))
        listed.source_module_id = module.unique_id
        listed.shadow_module_version = 2
        app.save()
        app.ensure_module_unique_ids(should_save=True)
        saved = save_section(editor_driver, unit, pages.MODULE_SETTINGS, app_id, listed.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        labels = {"forms.m0f0.submit_label": "Finish ordinary visit", "forms.m1f0.submit_label": "Send clinic visit"}
        _pages.save_ui_translations(author, app_id, {"en": labels})
        database = casedata.CaseDatabase(user_id=casedata.USER_ID, username=casedata.USERNAME,
                                         user_data=(), cases=())

        def exercise(stage):
            with formplayer_hq.serve(unit, None, app_id, runner=formplayer_runner, database=database) as release:
                for route, label in zip(("Ordinary visits", "Clinic visits"), labels.values(), strict=True):
                    session = Session(release, editor_driver)
                    run = session.run([
                        *steps.open_app(app_name), *steps.choose(route), *steps.choose(form.name["en"]),
                        *steps.arrive(form=True), steps.SCREEN,
                    ])
                    evidence(f"listed-submit-wording-{stage}-{route}", {"screens": run.screens})
                    assert not run.page_errors, run.page_errors
                    assert run.screens[-1]["form"]["submit"] == label, run.screens

        exercise("original")
        _, later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/note", "listed-submit-wording",
        )
        reopened = operations.held_app(unit, app_id)
        assert reopened.translations["en"] | labels == reopened.translations["en"]
        assert reopened.modules[1].source_module_id == module.unique_id
        exercise("republished")
        later_review()


def _source(name):
    root = etree.fromstring(shared_table_journey.form_source(name).encode())
    translations = {}
    for translation in root.xpath("//*[local-name()='translation']"):
        lang = translation.get("lang")
        if lang in translations:
            translations[lang].extend(list(translation))
            translation.getparent().remove(translation)
        else:
            translations[lang] = translation
    for lang, image in QUESTION_IMAGES.items():
        [label] = translations[lang].xpath("./*[local-name()='text' and @id='site-label']")
        namespace = etree.QName(label).namespace
        etree.SubElement(label, f"{{{namespace}}}value", form="image").text = image
    return etree.tostring(root, encoding="utf-8", xml_declaration=True).decode()


def _table(unit):
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow
    from corehq.apps.groups.models import Group

    for _, user_id, region in PEOPLE:
        if region is not None:
            unit.couch.seed({
                **Group(domain=unit.domain, name=f"{region} clinics", users=[user_id]).to_json(),
                "_id": f"grid-{region}-clinics",
            })
    rows = [
        (None, "N", "shared-mobile" if key == "mobile" else f"{region}-{key}", title, f"{region} clinics")
        for region in ("east", "west")
        for key, title in (("clinic-a", "Riverside"), ("clinic-b", "Riverside"), ("mobile", "Mobile clinic"))
    ]
    result = operations.upload_lookup_workbook(unit, workbook([
        ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1", "field 2"),
         [("N", TAG, "no", "code", "name")]),
        (TAG, ("UID", "Delete(Y/N)", "field: code", "field: name", "group 1"), rows),
    ]), replace=True)
    assert result.errors == [], result.errors
    table = LookupTable.objects.get(domain=unit.domain, tag=TAG)
    table.item_attributes = ["business_key"]
    table.save()
    for row in LookupTableRow.objects.iter_rows(unit.domain, table_id=table.id):
        row.item_attributes = {"business_key": row.fields["code"][0].value}
        row.save()


def _case_list(author, app_id):
    from corehq.apps.app_manager.models import DetailColumn, MappingItem

    columns = [
        _pages.column("name", "Clinic"),
        DetailColumn(model="case", field="status_code", format="enum-image",
                     header={"en": "Status", "fra": "État"}, enum=[
                         MappingItem(key="active", value=CASE_IMAGES,
                                     alt_text={"en": "Active clinic", "fra": "Clinique active"})
                     ]).to_json(),
    ]
    _pages.save_case_list(author, app_id, 0, columns=columns)
    _pages.save_case_detail(author, app_id, 0, columns=columns[:1])
    menu_id = operations.held_app(author.state, app_id).modules[0].unique_id
    saved = pages.fresh_section_save(author.driver, author.state, pages.CASE_LIST, app_id, menu_id)
    assert saved.save and saved.save.status == 200 and not saved.refused, saved


def _database(user_id):
    stamp = "2025-12-01T08:00:00.000Z"
    return casedata.CaseDatabase(user_id, user_id, (), tuple(
        casedata.CaseRecord(case_id, "clinic", name, user_id, stamp, stamp, None, (("status_code", "active"),))
        for case_id, name in ((CASE_ID, "Selected clinic"), ("another-clinic", "Untouched clinic"))
    ))


def _fixture(unit, worker, region):
    [payload] = casedata.served_fixtures(unit, worker.user_id, username=worker.raw_username)
    root = etree.fromstring(payload)
    assert root.attrib == {"id": f"item-list:{TAG}", "user_id": worker.user_id}
    rows = [(dict(node.attrib), [(child.tag, child.text, dict(child.attrib)) for child in node])
            for node in root.xpath(f"./{TAG}_list/{TAG}")]
    expected = [] if region is None else [
        ({"business_key": code}, [("code", code, {}), ("name", name, {})])
        for code, name in ((f"{region}-clinic-a", "Riverside"), (f"{region}-clinic-b", "Riverside"),
                           ("shared-mobile", "Mobile clinic"))
    ]
    assert rows == expected
    return rows


def _installation(unit, app_id, record, question_images):
    app = operations.held_app(unit, app_id)
    built = compare.build(unit, app_id, record)
    assert not built.errors, built.errors
    entries = dict(build.arranged_with_media(built.files, app))
    assert all(not any(f"{owner}-clinic-a".encode() in content for content in entries.values())
               for owner in ("east", "west")), "A general installation contains private worker rows."
    expected = {*CASE_IMAGES.values(), *question_images.values()}
    for file_path in expected:
        filename = PurePosixPath(file_path).name
        matches = [content for name, content in entries.items() if PurePosixPath(name).name == filename]
        assert len(matches) == 1, (file_path, app.all_media_paths(), list(entries))
        [content] = matches
        assert content == media.stand_in(file_path), filename
    return {path: sha256(media.stand_in(path)).hexdigest() for path in sorted(expected)}


def test_hq_grid_round_trip_keeps_case_images_and_worker_assigned_rows(
    hq, editor_driver, formplayer_runner, evidence,
):
    with hq_check(CONFIG) as (unit, record):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, APP)
        _pages.set_languages(author, app_id, ("en", "fra"))
        _pages.turn_web_apps_on(author, app_id)
        _pages.save_settings(author, app_id, attributes={"use_grid_menus": True, "grid_form_menus": "all"})
        _pages.new_case_module(author, app_id, name=MENU, case_type="clinic")
        _pages.delete_form(author, app_id, 0, 0)
        ops.upload_form_source(author, app_id, 0, 0, _source, "localized-clinic-visit")
        for path in (*CASE_IMAGES.values(), *QUESTION_IMAGES.values()):
            _pages.attach_media(author, app_id, path)
        # A translated case-list image can only use files the full build
        # includes. An ordinary form icon carries the French file as well.
        ops.set_json(author, app_id, "/modules/0/forms/0/media_image", {"fra": CASE_IMAGES["fra"]})
        _pages.save_case_actions(author, app_id, 0, 0, updates={"last_clinic": "/data/site"})
        _case_list(author, app_id)
        ops.builder_save(author, app_id, 0, 0)
        with author.step("assigned-grid:lookup"):
            _table(unit)
        form = operations.held_app(unit, app_id).modules[0].forms[0]
        form_name, xmlns = form.name["en"], form.xmlns

        def observe(stage):
            observations = {"archive": _installation(unit, app_id, record, QUESTION_IMAGES), "workers": {}}
            for lang, worker, region in PEOPLE:
                with formplayer_hq.serve(unit, None, app_id, runner=formplayer_runner,
                                        database=_database(worker), label=f"{stage}-{worker}") as released:
                    fixture = _fixture(unit, released.worker, region)
                    session = Session(released, editor_driver)
                    start = [*steps.open_app(APP), steps.SCREEN, *steps.choose(MENU),
                             steps.SCREEN]
                    picture = {"eval": f"""() => [...document.querySelectorAll('#row-{CASE_ID} img')]
                        .map(image => image.src.split('/').pop())"""}
                    picture_step = len(start)
                    start.extend([picture, *steps.select_case(CASE_ID), steps.SCREEN, *steps.choose(form_name)])
                    if region is None:
                        run = session.run([*start, *steps.arrive(any_screen=True), steps.SCREEN], worker_language=lang, deadline=50)
                        assert not session.hq.submissions, run.screens
                        assert run.screens[-1].get("form") is None, run.screens[-1]
                        lookup_alerts = {
                            f"Make sure the '{name}' lookup table is available, "
                            "and that its contents are accessible to the current user."
                            for name in (TAG, f"item-list:{TAG}")
                        }
                        assert lookup_alerts.intersection(run.screens[-1]["alerts"]), run.screens[-1]
                    else:
                        entered = [*start, *steps.arrive(form=True), steps.SCREEN]
                        run = session.run([
                            *entered, VISIBLE_CHOICES,
                            {"mark": True},
                            {"eval": """() => {
                                const radio = document.querySelectorAll('#webforms .q input[type=radio]')[1];
                                radio.labels[0].click();
                                return radio.value;
                            }"""},
                            {"awaitRequest": {"method": "POST", "pathname": steps.ANSWER}, "sinceMark": True},
                            steps.SETTLE,
                            *steps.answer("1", f"Visit from {worker}"), *steps.submit_form(),
                        ], worker_language=lang, deadline=50)
                        assert run.value(len(entered)) == ["Riverside", "Riverside", "Mobile clinic"]
                        # Web Apps binds radio choices by label and encodes the
                        # first index for an exactly repeated label.
                        [submitted] = [entry for entry in session.hq.submissions if entry.instance]
                        root = etree.fromstring(submitted.instance)
                        assert etree.QName(root).namespace == xmlns
                        assert root.findtext("{*}site") == f"{region}-clinic-a"
                        [change] = root.findall(f".//{{{CASE_NS}}}case")
                        assert change.get("case_id") == CASE_ID
                        assert change.findtext(f"{{{CASE_NS}}}update/{{{CASE_NS}}}last_clinic") == f"{region}-clinic-a"
                        with unit.fork():
                            processed = operations.process_case_blocks(
                                unit, submitted.instance, cases=casedata.hq_cases(_database(worker), unit.domain),
                            )
                        assert processed.refusal is None and set(processed.touched) == {CASE_ID}
                        assert processed.touched[CASE_ID].case.case_json["last_clinic"] == f"{region}-clinic-a"
                        site, note = run.screens[-1]["form"]["questions"]
                        assert site["label"] == ("Clinic" if lang == "en" else "Clinique")
                        assert note["label"] == ("Notes de visite" if lang == "fra" else "Visit notes")
                        opened_note = run.value(len(entered) - 1)["form"]["questions"][1]
                        assert opened_note["answer"] == (NOVA_DEFAULT if stage == "nova-republished" else "")
                        assert any(item["src"].rsplit("/", 1)[-1] == PurePosixPath(QUESTION_IMAGES[lang]).name
                                   for item in site["media"]), site
                    assert run.screens[0]["menuLayout"] == "grid", run.screens[0]
                    assert PurePosixPath(CASE_IMAGES[lang]).name in run.value(picture_step), run.screens[1]
                    if stage == "hq-authored":
                        restore = next(
                            (payload for payload in session.hq.restores
                             if f'item-list:{TAG}'.encode() in payload),
                            None,
                        )
                        assert restore is not None, session.hq.asked
                        retained = etree.fromstring(restore)
                        for password in retained.xpath("//*[local-name()='Registration']/*[local-name()='password']"):
                            password.text = None
                        evidence(f"assigned-grid-{worker}-restore", {"xml": etree.tostring(retained, encoding="unicode")})
                    observations["workers"][worker] = {"fixture": fixture, "screens": run.screens}
            evidence(stage, observations)

        observe("hq-authored")
        def capture(source):
            evidence("assigned-grid-reader-source", source)

        later_review = republish_linked_form(
            author, BASE, app_id, 0, 0, "/data/note", "assigned-grid", capture_source=capture,
            capture_application=lambda app: evidence("assigned-grid-nova-publish", app),
            capture_later_source=lambda source: evidence("assigned-grid-later-hq-source", source),
            first_edit=(NOVA_DEFAULT, {"default_value": {"kind": "term", "term": {"kind": "literal", "value": NOVA_DEFAULT}}}),
        )
        observe("nova-republished")

        def edit_media():
            _pages.attach_media(author, app_id, LATER_IMAGE)

            def replace_french(root, _form):
                [picture] = root.xpath("//*[local-name()='translation' and @lang='fra']"
                                       "/*[local-name()='text' and @id='site-label']/*[@form='image']")
                picture.text = LATER_IMAGE
            ops.set_form_source(author, app_id, 0, 0, replace_french, what="change the French clinic image")
            assert LATER_IMAGE in ops.builder_save(author, app_id, 0, 0).stored_source

        reviewed = later_review(edit_media)
        evidence("reviewed-french-media", reviewed)
