"""Native observations of the retained Save to Case effects from HQ's question survey."""

import pytest
from lxml import etree

from proof.core.artifacts import TEMPLATE_RESTORE
from proof.core.client import load_answer_table
from proof.core.test_session import form_step
from proof.editors import compare
from proof.editors.conftest import write_evidence
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_case_processing import _case, _create, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.matrix.bases.hq_questions import BASE
from proof.observe.build import arrange
from proof.observe.sessions import admitted, unmarked_submission

CASE = "{http://commcarehq.org/case/transaction/v2}"
VELLUM = "{http://commcarehq.org/xforms/vellum}"


def test_hq_case_receiver_normalizes_datetime_spelling_and_timezone_boundaries(hq):
    from corehq.form_processor.utils.xform import adjust_datetimes
    from proof.editors.conftest import write_evidence

    cases = {
        "omitted-offset-minutes": "2025-04-06T00:24:47+05:",
        "offset-hour": "2025-04-06T00:24:47+05",
        "negative-offset-hour": "2025-04-05T23:24:47-05:",
        "one-trailing-line-feed": "2025-04-06T00:24:47Z\n",
        "two-trailing-line-feeds": "2025-04-06T00:24:47Z\n\n",
        "trailing-crlf": "2025-04-06T00:24:47Z\r\n",
        "trailing-space": "2025-04-06T00:24:47Z ",
        "fullwidth-fraction": "2025-04-06T00:24:47.１２５Z",
        "early-year": "0999-04-06T00:24:47Z",
    }
    saved = adjust_datetimes(cases.copy())
    assert saved == {
        **cases,
        "omitted-offset-minutes": "2025-04-05T19:24:47.000000Z",
        "offset-hour": "2025-04-05T19:24:47.000000Z",
        "negative-offset-hour": "2025-04-06T04:24:47.000000Z",
        "one-trailing-line-feed": "2025-04-06T00:24:47.000000Z",
        # CPython on the pinned HQ image prints the year with strftime("%Y").
        "early-year": "999-04-06T00:24:47.000000Z",
    }
    for value in ("0001-01-01T00:00:00+01:00", "9999-12-31T23:00:00-02:00"):
        with pytest.raises(OverflowError):
            adjust_datetimes({"date": value})
    write_evidence("received-datetime-spellings", {"sent": cases, "saved": saved})


def _survey_with_case_change(state, editor_driver, variant):
    authoring = Authoring(state, {}, BASE.id, editor_driver, state.operation)
    app_id = BASE.build(authoring)
    for position in BASE.vellum:
        ops.builder_save(authoring, app_id, *position)
    registry.named_change(variant)(authoring, app_id)
    return app_id, operations.held_app(state, app_id).get_module(0).get_form(0)


def _survey_run(core_runner, app, form, answers, *, restore=None, repeat_rows=0):
    table = load_answer_table()
    table["repeats"]["add"] = repeat_rows
    kinds = {path: f"retained-answer-{index}" for index, path in enumerate(answers)}
    for path, value in answers.items():
        table["novaKinds"][kinds[path]] = [] if value is None else [value]
    trace = core_runner.session(
        app,
        restore=TEMPLATE_RESTORE.read_bytes() if restore is None else restore,
        answer_table=table,
        question_kinds=kinds,
    )
    runs = [
        run for run in trace["runs"]
        if (step := form_step(run)) and step.get("xmlns") == form.xmlns
    ]
    assert len(runs) == 1, [(run.get("script"), run.get("end"), run.get("refusal")) for run in trace["runs"]]
    return runs[0]


def _inactive_subcase_export_paths(form):
    from corehq.apps.export.models.new import ExportGroupSchema, FormExportDataSchema

    group = ExportGroupSchema(path=[])
    FormExportDataSchema._add_export_items_for_cases(group, [form], [])
    [inactive] = [action for action in form.actions.subcases if action.condition.type == "never"]
    prefix = f"{inactive.form_element_name}.index."
    return [item.path for item in group.items if item.label.startswith(prefix)]


@pytest.mark.parametrize("name", ["parent/region", "parent:region", ".parent", "parent region"],
                         ids=["path", "namespace", "leading-dot", "space"])
def test_basic_case_manager_rejects_a_reference_that_cannot_name_a_built_index(hq, editor_driver, name):
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.hq import EditorRunFailed

    base = registry.base("hq-case-management")
    with hq_check(base.configuration) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        for location in base.vellum:
            ops.builder_save(author, app_id, *location)
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/subcases/0/reference_id", name)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        assert form.actions.subcases[0].reference_id == name
        with pytest.raises(EditorRunFailed) as editor_failure:
            pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
        [reply] = [exchange for exchange in editor_failure.value.exchanges if exchange.status == 500]
        assert reply.url_name == "view_form" and reply.method == "GET", reply
        assert f"ValueError: Invalid tag name {name!r}" in str(editor_failure.value)
        with pytest.raises(ValueError) as build_failure:
            compare.build(state, app_id, record)
        assert str(build_failure.value) == f"Invalid tag name {name!r}"
        write_evidence("basic-subcase-index-build", {
            "setting": name, "editor": str(editor_failure.value), "build": str(build_failure.value),
        })



@pytest.mark.parametrize("name", ["parent/region", "parent:region", ".parent", "parent region"],
                         ids=["path", "namespace", "leading-dot", "space"])
def test_basic_subcase_without_a_parent_cannot_keep_its_inert_reference_on_editor_save(hq, editor_driver, name):
    from proof.editors import pages
    from proof.editors.conftest import write_evidence

    base = registry.base("hq-case-management")
    with hq_check(base.configuration) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        for location in base.vellum:
            ops.builder_save(author, app_id, *location)
        ops.set_json(author, app_id, "/modules/0/forms/0/requires", "none")
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/open_case/condition/type", "never")
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/update_case/condition/type", "never")
        ops.set_json(author, app_id, "/modules/0/forms/0/actions/subcases/0/reference_id", name)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        assert form.requires == "none" and "open_case" not in form.active_actions()
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        forms = [etree.fromstring(file) for path, file in built.files.items()
                 if path.endswith(".xml") and form.xmlns.encode() in file and b"<h:html" in file]
        [source] = forms
        [child] = source.iter(f"{CASE}case")
        assert child.find(f"{CASE}create") is not None and child.find(f"{CASE}index") is None

        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        held = operations.held_app(state, app_id).get_form(form.unique_id)
        assert held.actions.subcases[0].reference_id == name
        assert held.requires == "case"
        assert "open_case" not in held.active_actions()
        with pytest.raises(ValueError) as failure:
            compare.build(state, app_id, record)
        assert str(failure.value) == f"Invalid tag name {name!r}"
        write_evidence("basic-subcase-inert-index", {
            "setting": name, "beforeSave": etree.tostring(child, encoding="unicode"),
            "afterSave": {"requires": held.requires, "build": str(failure.value)},
        })


@pytest.mark.parametrize(("index_name", "same_type", "shared_id", "external_name", "blank_case_name"), [
    ("parent", False, False, False, None), ("household_ref", False, False, False, None),
    ("household.ref", False, False, False, None), ("café", False, False, False, None),
    ("parent", True, False, False, None), ("child_ref", True, True, False, None),
    ("parent", False, False, True, None), ("parent", False, False, False, "  "),
    ("parent", False, False, False, ""),
], ids=["original", "named-child-link", "dotted-child-link", "unicode-child-link",
        "second-allocation-of-same-type", "two-creates-sharing-an-allocation",
        "keep-required-on-an-external-id-question", "length-only-on-an-existing-case-name",
        "optional-visible-question-for-a-required-hidden-case-name"])
def test_hq_retains_the_inactive_case_action_that_supplies_an_older_extension_id(
    hq, core_runner, editor_driver, tmp_path, index_name, same_type, shared_id, external_name, blank_case_name,
):
    import json
    from pathlib import Path

    from corehq import privileges
    from proof.editors import pages, vellum
    from proof.editors.conftest import write_evidence
    from proof.hq.configuration import Configuration
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain

    fixture = (Path(__file__).resolve().parents[1] / "hq-reads"
               / "targeted-migration-extension-children" / "app-source.json")
    answer = json.loads(fixture.read_text())
    source = answer["body"]
    if isinstance(source, str):
        source = json.loads(source)
    if index_name != "parent" or same_type:
        registration = source["modules"][0]["forms"][0]
        dormant, contact = registration["actions"]["subcases"]
        contact["reference_id"] = index_name
        if same_type:
            contact["case_type"] = dormant["case_type"]
            registration["actions"]["subcases"] = [contact, dormant]
            attachment = f"{registration['unique_id']}.xml"
            xml = etree.fromstring(source["_attachments"][attachment].encode())
            (target,) = xml.xpath("//*[local-name()='setvalue' and contains(@ref, '/nova_subcase_0/case/@case_id')]")
            allocation = 1 if shared_id else 2
            target.set("value", f"instance('commcaresession')/session/data/case_id_new_episode_{allocation}")
            source["_attachments"][attachment] = etree.tostring(xml, encoding="unicode")
    required = "/data/patient_name != 'Skip'"
    if external_name:
        registration = source["modules"][0]["forms"][0]
        registration["actions"]["subcases"][0]["name_update"]["question_path"] = "/data/nova_trimmed_contact_name"
        registration["actions"]["open_case"]["external_id"] = "/data/nova_trimmed_episode_name"
        attachment = f"{registration['unique_id']}.xml"
        xml = etree.fromstring(source["_attachments"][attachment].encode())
        [name_bind] = xml.xpath("//*[local-name()='bind' and @nodeset='/data/episode_name']")
        name_bind.set("required", required)
        name_bind.set(f"{VELLUM}requiredCondition", required)
        source["_attachments"][attachment] = etree.tostring(xml, encoding="unicode")
    if blank_case_name is not None:
        registration = source["modules"][0]["forms"][0]
        attachment = f"{registration['unique_id']}.xml"
        xml = etree.fromstring(source["_attachments"][attachment].encode())
        [name_bind] = xml.xpath("//*[local-name()='bind' and @nodeset='/data/patient_name']")
        length_check = r"string-length(replace(., '^[\x00-\x20]+|[\x00-\x20]+$', '')) <= 255"
        assert length_check in name_bind.get("constraint")
        name_bind.set("constraint", f"{length_check} and . != 'blocked'")
        if blank_case_name == "":
            name_bind.attrib.pop("required", None)
            name_bind.attrib.pop(f"{VELLUM}requiredCondition", None)
        source["_attachments"][attachment] = etree.tostring(xml, encoding="unicode")
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE", "CLOUDCARE"})) as (state, record):
        with state.operation("adopt-old-extension-source", b"retained-extension"):
            result = operations.apply_upload(state, nova_shaped_upload(source, source["name"]))
        assert result.status == 201 and result.response["success"], result
        app_id = result.response["app_id"]
        app = operations.held_app(state, app_id)
        original = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]
        forms = [form for menu in app.modules for form in menu.forms
                 if any(child.condition.type == "never" for child in form.actions.subcases)]
        assert len(forms) == 2
        for form in forms:
            [before] = [child for child in form.actions.subcases if child.condition.type == "never"]
            export_before = _inactive_subcase_export_paths(form)
            saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            current = operations.held_app(state, app_id).get_form(form.unique_id)
            [held] = [child for child in current.actions.subcases if child.condition.type == "never"]
            assert held.case_type == "episode" and held.name_update.question_path
            export_after = _inactive_subcase_export_paths(current)
            if before.relationship == "extension":
                assert held.relationship == "child"
                assert len(export_before) == 3 and len(export_after) == 2
                assert "host" in str(export_before) and "parent" in str(export_after)
            write_evidence(f"inactive-subcase-export-{form.unique_id}", {
                "before": [str(path) for path in export_before], "after": [str(path) for path in export_after],
            })
            builder = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert builder.loaded and builder.saved and not builder.page_errors, builder
            xml = etree.fromstring(builder.stored_source.encode())
            if external_name and current.unique_id == forms[0].unique_id:
                [seen] = xml.xpath("//*[local-name()='bind' and @nodeset='/data/episode_name']/@required")
                assert seen == required
            assert xml.xpath("//*[local-name()='nova_subcase_0']/*[local-name()='case']/*[local-name()='index']/*/@relationship") == ["extension"]
        current = operations.held_app(state, app_id)
        assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in current.modules] == original
        def verify_worker(stage):
            build = compare.build(state, app_id, record)
            assert not build.errors, build.errors
            with admitted(core_runner, arrange(build.files, tmp_path / stage)) as opened:
                assert opened["admitted"], opened["problems"]
                if external_name:
                    refused = _survey_run(core_runner, opened["app"], forms[0], {
                        "/data/patient_name": "Skip",
                        "/data/episode_name": "  ",
                        "/data/contact_name": "Kept contact",
                    })
                    [episode_name] = [event for event in form_step(refused)["events"]
                                      if event.get("dataPath") == "/data/episode_name"]
                    write_evidence(f"legacy-extension-{stage}-retained-question-validation", episode_name)
                    assert not episode_name["required"], episode_name
                    assert episode_name["attempts"][0]["result"] == "constraint", episode_name
                for form, answer_paths in zip(forms, (
                    ["patient_name", "episode_name", "contact_name"], ["enrolled_name", "enrolled_episode"],
                ), strict=True):
                    answers = {f"/data/{path}": f"Kept {path}" for path in answer_paths}
                    if blank_case_name is not None and "patient_name" in answer_paths:
                        answers["/data/patient_name"] = blank_case_name
                    run = _survey_run(core_runner, opened["app"], form, answers)
                    write_evidence(f"legacy-extension-{stage}-{form.unique_id}", run)
                    assert run["end"] == "submitted", run
                    raw, _ = unmarked_submission(run)
                    xml = etree.fromstring(raw)
                    [extension] = xml.xpath("//*[local-name()='nova_subcase_0']/*[local-name()='case']")
                    parent_id = extension.findtext(f"{CASE}index/{CASE}parent")
                    case_id = extension.get("case_id")
                    assert parent_id and case_id and case_id != parent_id
                    overlaps = shared_id and "contact_name" in answer_paths
                    writes = xml.xpath(f"//*[@case_id='{case_id}']/*[local-name()='create']")
                    assert len(writes) == (2 if overlaps else 1)
                    if overlaps:
                        assert [node.findtext(f"{CASE}case_name") for node in writes] == [
                            "Kept episode_name", "Kept contact_name",
                        ]
                    assert extension.find(f"{CASE}index/{CASE}parent").get("relationship") == "extension"
                    result = operations.process_case_blocks(state, raw)
                    assert result.refusal is None, result.refusal
                    if external_name and "contact_name" in answer_paths:
                        assert result.touched[parent_id].case.external_id == "Kept episode_name"
                    if blank_case_name is not None and "patient_name" in answer_paths:
                        assert result.touched[parent_id].case.name == ""
                        [visible_name] = [event for event in form_step(run)["events"]
                                          if event.get("dataPath") == "/data/patient_name"]
                        assert visible_name["required"] is (blank_case_name != ""), visible_name
                        [created_name] = xml.xpath(
                            f"//*[@case_id='{parent_id}']/*[local-name()='create']/*[local-name()='case_name']"
                        )
                        assert created_name.text in (None, ""), xml
                    child = result.touched[case_id].case
                    assert child.type == "episode"
                    assert child.name == ("Kept contact_name" if overlaps else f"Kept {answer_paths[1]}")
                    [link] = [one for one in child.indices if one.identifier == "parent"]
                    assert (link.referenced_id, link.relationship) == (parent_id, "extension")
                    if "contact_name" in answer_paths:
                        [contact] = [one.case for one in result.touched.values() if one.case.name == "Kept contact_name"]
                        assert contact.type == ("episode" if same_type else "contact")
                        assert (contact.case_id == case_id) == overlaps
                        if same_type:
                            allocated = [item for item in run["trace"]
                                         if item.get("datum") == f"case_id_new_episode_{allocation}"]
                            assert len(allocated) == 1
                            marked = etree.fromstring(form_step(run)["submission"].encode())
                            [written] = marked.xpath("//*[local-name()='nova_subcase_0']/*[local-name()='case']/@case_id")
                            assert written == allocated[0]["step"]["value"], (written, allocated)
                        [connection] = [one for one in contact.indices
                                        if not overlaps or one.identifier == index_name]
                        assert (connection.identifier, connection.referenced_id, connection.relationship) == (
                            index_name, parent_id, "child",
                        )

        verify_worker("original")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "legacy-extension@example.invalid", edit_locations=True)
            replies = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(replies, data, media, BASE, claims="full")
        source["declaration"] = {
            "runsOnlyOn": None if index_name.isascii() else "android",
            "splitDatetime": False,
        }
        write_evidence(f"legacy-extension-reader-source-{index_name}-{same_type}", source)
        request = {"id": "legacy-extension-source", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading.get("findings")
        [question] = [field for field in reading["held"][0]["found"]["fields"].values()
                      if field["id"] == "episode_name"]
        if external_name:
            assert question["required"]["kind"] == "neq", question
            assert [clause["kind"] for clause in question["validate"]["clauses"]] == ["gt", "lte"], question
        [publication] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": "Episode name reviewed in Nova"}]}},
            }],
        }}])
        application = publication["application"]
        with author.step("publish-older-extension"):
            result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        for form in forms:
            saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            reopened = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
        edited = operations.held_app(state, app_id)
        edited_source = edited.get_form(forms[0].unique_id).source
        assert "Episode name reviewed in Nova" in edited_source
        if external_name:
            [bind] = etree.fromstring(edited_source.encode()).xpath(
                "//*[local-name()='bind' and @nodeset='/data/episode_name']",
            )
            assert bind.get("required") == required
            assert " > 0" in bind.get("constraint")
        assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in edited.modules] == original
        verify_worker("republished")


@pytest.mark.parametrize(
    ("variant", "answer_variants"),
    [
        pytest.param("save_to_case_update_under_earlier_type", (("30", "Kept earlier"),), id="old-editor-label"),
        pytest.param("save_to_case_retype_converts_with_hidden_date", (("17", ""), ("30", "2026-01-30")), id="hidden-date"),
    ],
)
def test_retyped_case_updates_keep_the_actual_type(hq, core_runner, editor_driver, tmp_path, variant, answer_variants):
    with hq_check(BASE.configuration) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        source = etree.fromstring(form.source.encode())
        if variant == "save_to_case_update_under_earlier_type":
            (later,) = source.xpath("//*[local-name()='later']")
            assert later.get(f"{VELLUM}case_type") == "patient"
        with admitted(core_runner, arrange(built.files, tmp_path)) as application:
            assert application["admitted"], application["problems"]
            for age, expected in answer_variants:
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/full_name": "Kept earlier",
                    "/data/age": age,
                    "/data/visit_date": "2026-01-30",
                })
                assert run["end"] == "submitted", run.get("refusal")
                submission, _ = unmarked_submission(run)
                tagged = etree.fromstring(submission)
                create, = [block for block in tagged.iter(f"{CASE}case") if block.find(f"{CASE}create") is not None]
                case_id = create.get("case_id")
                assert create.findtext(f"{CASE}create/{CASE}case_type") == "patient"
                wrapped = tagged.xpath("//*[local-name()='later' or local-name()='again']")
                last = wrapped[-1].find(f"{CASE}case")
                assert last.get("case_id") == case_id
                assert last.findtext(f"{CASE}update/{CASE}kept") == expected
                processed = operations.process_case_blocks(state, submission)
                assert processed.refusal is None
                kept = processed.touched[case_id].case
                assert kept.type == "visit"
                assert kept.case_json["kept"] == expected
                device = etree.fromstring(form_step(run)["caseDb"].encode())
                (case,) = device.xpath("case[@case_type='visit']")
                assert case.findtext("kept") == expected


@pytest.mark.parametrize(("variant", "alternate"), [
    ("save_to_case_undeclared_type_without_primary_restore", "visit"),
    ("save_to_case_choose_platform_owned_type", "commcare-user"),
    ("save_to_case_choose_platform_owned_type", "commcare-case-claim"),
    ("save_to_case_choose_platform_owned_type", "user-owner-mapping-case"),
], ids=["ordinary-type", "worker-type", "claim-without-link", "mapping-without-link"])
def test_undeclared_type_choice_submits_the_selected_record_type(
    hq, core_runner, editor_driver, tmp_path, variant, alternate,
):
    from dataclasses import replace

    from proof.editors import vellum

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(
            state, editor_driver, variant,
        )
        if alternate in {"commcare-case-claim", "user-owner-mapping-case"}:
            author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

            def replace_alternate(root, _form):
                [bind] = root.xpath(
                    "//*[local-name()='bind' and contains(@nodeset, 'make_household/case/create/case_type')]",
                )
                original = bind.get("calculate")
                assert "'commcare-user'" in original
                bind.set("calculate", original.replace("'commcare-user'", f"'{alternate}'"))

            ops.set_form_source(author, app_id, 0, 0, replace_alternate, what="choose a different computed type")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, f"computed-type-{alternate}")
            source_app = operations.held_app(state, app_id)
            assert alternate not in {menu.case_type for menu in source_app.modules}
            form = source_app.get_module(0).get_form(0)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            source = etree.fromstring(form.source.encode())
            (guard,) = source.xpath("//*[local-name()='nova_guard_make_household_text']")
            assert guard.get(f"{VELLUM}case_type") == "household"
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                for age, case_type in (("4", alternate), ("30", "household")):
                    run = _survey_run(core_runner, application["app"], form, {
                        "/data/age": age, "/data/full_name": "Named case",
                    })
                    assert run["end"] == "submitted", run["trace"][-1]
                    submitted, _ = unmarked_submission(run)
                    create, text_guard = etree.fromstring(submitted).iter(f"{CASE}case")
                    assert create.get("case_id") == text_guard.get("case_id")
                    assert create.findtext(f"{CASE}create/{CASE}case_type") == case_type
                    assert text_guard.findtext(f"{CASE}update/{CASE}case_type") == case_type
                    applied = operations.process_case_blocks(state, submitted)
                    assert applied.refusal is None
                    received = applied.touched[create.get("case_id")].case
                    assert received.type == case_type
                    write_evidence(f"received-{stage}-{case_type}", {
                        "id": received.case_id, "type": received.type,
                        "externalId": received.external_id, "form": submitted.decode(),
                    })
                    if case_type == alternate and variant == "save_to_case_choose_platform_owned_type":
                        assert not received.external_id
                        assert not received.indices
                        assert received.case_json.get("hq_user_id") is None


def test_hq_keeps_a_case_claim_authored_in_the_form_editor(
    hq, core_runner, editor_driver, tmp_path,
):
    from dataclasses import replace

    from proof.editors import vellum
    from proof.matrix.variants.questions import _block

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, "save_to_case_id_calculates_a_prefixed_uuid")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def edit(root, _form):
            from uuid import UUID

            [model] = root.xpath("//*[local-name()='model']")
            [group] = model.xpath("./*[local-name()='instance']/*/*[local-name()='nova_operations']")
            space = etree.QName(group).namespace
            xforms = etree.QName(model).namespace
            host = "/data/nova_operations/make_household/case/@case_id"
            owner = "/data/nova_operations/make_household/case/create/owner_id"
            [host_owner] = model.xpath("./*[local-name()='bind' and @nodeset=$owner]", owner=owner)
            host_owner.set("calculate", f"'{UUID(int=42).hex}'")
            content, binds = _block(
                "claim_host", "commcare-case-claim",
                "<create><case_type/><case_name/><owner_id/></create>"
                '<index><host case_type="household" relationship="extension"/></index>',
                "uuid()",
                [
                    ("create/case_type", 'calculate="&apos;commcare-case-claim&apos;"'),
                    ("create/case_name", 'calculate="&apos;commcare-case-claim&apos;"'),
                    ("create/owner_id", 'calculate="/data/meta/userID"'),
                    ("index/host", f'calculate="{host}"'),
                ],
            )
            group.extend(etree.fromstring(
                f'<nodes xmlns="{space}" xmlns:vellum="{VELLUM[1:-1]}">{content}</nodes>',
            )[:])
            rows = etree.fromstring(
                f'<nodes xmlns="{xforms}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">{binds}</nodes>',
            )[:]
            case_id = rows.pop()
            model.extend(rows)
            model.append(etree.Element(f"{{{xforms}}}setvalue", ref=case_id.get("nodeset"),
                                       value=case_id.get("calculate"), event="xforms-ready"))

        ops.set_form_source(author, app_id, 0, 0, edit, what="let a worker keep the record the form assigns elsewhere")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        form = operations.held_app(state, app_id).get_form(form.unique_id)
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, "form-creates-a-claim")
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], form, {"/data/full_name": "Referred household"})
                assert run["end"] == "submitted", run["trace"][-1]
                submitted, _ = unmarked_submission(run)
                host, claim = [block for block in etree.fromstring(submitted).iter(f"{CASE}case")
                               if block.find(f"{CASE}create") is not None]
                applied = operations.process_case_blocks(state, submitted)
                assert applied.refusal is None
                host_record = applied.touched[host.get("case_id")].case
                claim_record = applied.touched[claim.get("case_id")].case
                [relationship] = claim_record.indices
                assert (host_record.type, host_record.name) == ("household", "Referred household")
                assert claim_record.type == "commcare-case-claim"
                assert (relationship.identifier, relationship.relationship, relationship.referenced_id) == (
                    "host", "extension", host_record.case_id,
                )
                assert host_record.owner_id != claim_record.owner_id
                assert claim_record.owner_id == claim.get("user_id")
                write_evidence(f"authored-case-claim-{stage}", submitted.decode())


@pytest.mark.parametrize("variant,conditional", [
    ("save_to_case_create_without_text_guard", False),
    ("save_to_case_open_condition", True),
])
def test_saved_create_keeps_its_conditional_and_guard_placement(
    hq, core_runner, editor_driver, tmp_path, variant, conditional,
):
    from proof.editors.conftest import write_evidence

    with hq_check(BASE.configuration) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        source = etree.fromstring(form.source.encode())
        guards = source.xpath("//*[local-name()='nova_guard_make_household_text']")
        assert bool(guards) == conditional
        if guards:
            assert etree.QName(guards[0].getparent()).localname == "nova_condition_make_household"
        outcomes = []
        with admitted(core_runner, arrange(built.files, tmp_path)) as application:
            assert application["admitted"], application["problems"]
            for age in ("4", "30"):
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/age": age, "/data/full_name": "Saved household",
                })
                assert run["end"] == "submitted", run.get("refusal")
                submitted, generated = unmarked_submission(run)
                blocks = list(etree.fromstring(submitted).iter(f"{CASE}case"))
                device = etree.fromstring(form_step(run)["caseDb"].encode())
                if conditional and age == "4":
                    assert not blocks and not device.xpath("case[@case_type='household']")
                    outcomes.append({"age": age, "created": False})
                    continue
                create, = [block for block in blocks if block.find(f"{CASE}create") is not None]
                assert len(blocks) == (2 if conditional else 1)
                case_id = create.get("case_id")
                applied = operations.process_case_blocks(state, submitted)
                assert applied.refusal is None
                stored = applied.touched[case_id].case
                [restored] = [
                    row for row in device.xpath("case[@case_id]")
                    if generated.get(row.get("case_id"), row.get("case_id")) == case_id
                ]
                assert stored.type == restored.get("case_type") == "household"
                assert stored.name == restored.findtext("case_name") == "Saved household"
                assert stored.case_json["head"] == restored.findtext("head") == "Saved household"
                outcomes.append({"age": age, "created": True, "name": stored.name, "type": stored.type})
        write_evidence(variant, outcomes)


def test_separate_owner_expression_can_route_the_created_case_to_no_live_owner(
    hq, core_runner, editor_driver, tmp_path,
):
    from corehq.apps.users.cases import get_wrapped_owner

    with hq_check(BASE.configuration) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, "save_to_case_create_with_other_unchecked_owner")
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path)) as application:
            assert application["admitted"], application["problems"]
            for age in ("4", "30"):
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/age": age, "/data/full_name": "Unmapped person",
                })
                assert run["end"] == "submitted", run.get("refusal")
                submitted, _ = unmarked_submission(run)
                create, _ = etree.fromstring(submitted).iter(f"{CASE}case")
                assigned = create.findtext(f"{CASE}update/{CASE}owner_id")
                applied = operations.process_case_blocks(state, submitted)
                assert applied.refusal is None
                case = applied.touched[create.get("case_id")].case
                if age == "4":
                    assert assigned is None
                    assert case.owner_id == "test_uuid"
                else:
                    assert assigned == case.owner_id == "Unmapped personx"
                    assert get_wrapped_owner(case.owner_id) is None


@pytest.mark.parametrize("grouped_guard", [False, True], ids=["bare-guard", "parenthesized-guard"])
def test_a_conditioned_owner_in_the_create_block_has_one_saved_leaf(
    hq, core_runner, editor_driver, tmp_path, grouped_guard,
):
    from dataclasses import replace

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence

    variant = "save_to_case_create_with_conditioned_owner_update"
    configuration = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        if grouped_guard:
            author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

            def wrap_guard(source, _form):
                [guard] = source.xpath("//*[local-name()='bind' and contains(@nodeset, 'nova_guard_')"
                                       " and substring(@nodeset, string-length(@nodeset) - 7) = '@case_id']")
                guard.set("calculate", f"(({guard.get('calculate')}))")

            ops.set_form_source(author, app_id, 0, 0, wrap_guard, what="parenthesize the case guard")
        initial = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert initial.loaded and initial.saved and not initial.page_errors, initial
        if grouped_guard:
            assert "((if(" in initial.stored_source
        for stage in ("original", "reopened"):
            form = operations.held_app(state, app_id).get_form(form.unique_id)
            if stage == "reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, variant)
            source = etree.fromstring(form.source.encode())
            assert len(source.xpath("//*[local-name()='make_household']/*[local-name()='case']"
                                    "/*[local-name()='update']/*[local-name()='owner_id']")) == 1
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                for age, owner in [("4", "test_uuid"), ("30", "New owner")]:
                    run = _survey_run(core_runner, application["app"], form, {
                        "/data/age": age, "/data/full_name": "New owner",
                    })
                    assert run["end"] == "submitted", run
                    payload, _ = unmarked_submission(run)
                    [create] = etree.fromstring(payload).xpath("//*[local-name()='make_household']"
                                                               "/*[local-name()='case']")
                    [head] = create.xpath("./*[local-name()='update']/*[local-name()='head']")
                    assert head.text == "New owner"
                    expected_owner = ["New owner"] if age == "30" else []
                    assert create.xpath("./*[local-name()='update']/*[local-name()='owner_id']/text()") == expected_owner
                    result = operations.process_case_blocks(state, payload)
                    assert result.refusal is None
                    received = result.touched[create.get("case_id")].case
                    assert (received.name, received.owner_id, received.case_json["head"]) == (
                        "New owner", owner, "New owner",
                    )
                    write_evidence(f"{variant}-{stage}-{age}", {
                        "owner": owner, "caseId": received.case_id, "submission": payload.decode(),
                    })

@pytest.mark.parametrize("fresh", [False, True], ids=["existing-case-id", "fresh-case-id"])
def test_existing_case_with_conditional_create_owner_and_saved_owner_guard(
    hq, core_runner, editor_driver, tmp_path, fresh,
):
    """The variant's create, its owner under a condition beside the text guard that still requires the owner,
    and the same create with a fresh ``uuid()`` case ID: where the condition is false the guard's case ID is
    blank and Core refuses the submission whatever the create's own case ID."""
    from dataclasses import replace

    from proof.editors import vellum
    from proof.observe.hqside import _patched

    variant = "save_to_case_conditional_owner_aliased_create"
    configuration = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        if fresh:
            root = etree.fromstring(form.source.encode())
            [identity] = [
                step for step in root.xpath("//*[local-name()='setvalue']")
                if (step.get("ref") or "").endswith("/make_household/case/@case_id")
            ]
            assert identity.get("value") == "'household-01'"
            identity.set("value", "uuid()")
            _patched(state, app_id, form.unique_id, etree.tostring(root, encoding="unicode"), "a fresh case ID")
            form = operations.held_app(state, app_id).get_module(0).get_form(0)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        saved_root = etree.fromstring(saved.stored_source.encode())
        [owner, guard] = [
            bind for bind in saved_root.xpath("//*[local-name()='bind']")
            if (bind.get("nodeset") or "").endswith(("/make_household/case/create/owner_id",
                                                     "/nova_guard_make_household_text/case/@case_id"))
        ]
        assert owner.get("relevant") == "/data/age > 5"
        assert "/create/owner_id)" in guard.get("calculate")
        assert "not(" not in guard.get("calculate")
        initial = _case("household-01", _create("household", "Earlier name").replace("u-1", "earlier-owner"))
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(initial.encode()))
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path)) as application:
            assert application["admitted"], application["problems"]
            for age in ("4", "30"):
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/age": age, "/data/full_name": "Refreshed household",
                }, restore=etree.tostring(restore))
                write_evidence(
                    f"conditional-owner-on-{'fresh' if fresh else 'existing'}-case-{age}",
                    {"form": saved.stored_source, "run": run},
                )
                payload, _ = unmarked_submission(run)
                [main, type_guard] = etree.fromstring(payload).xpath(
                    "//*[local-name()='make_household' or local-name()='nova_guard_make_household_text']"
                    "/*[local-name()='case']",
                )
                if fresh:
                    assert main.get("case_id") not in ("", "household-01")
                else:
                    assert main.get("case_id") == "household-01"
                assert main.findtext(f"{CASE}create/{CASE}owner_id") == (None if age == "4" else "test_uuid")
                if age == "4":
                    assert type_guard.get("case_id") == ""
                    assert run["end"] == "submission-refused", run
                    refusal = form_step(run)["processing"]
                    assert refusal["class"] == "org.javarosa.xml.util.InvalidStructureException"
                    assert "The case_id attribute of a <case>" in refusal["message"] and "wasn't set" in refusal["message"]
                    continue
                assert run["end"] == "submitted", run
                assert type_guard.get("case_id") == main.get("case_id")
                if fresh:
                    continue
                before = operations.process_case_blocks(state, _submission(initial))
                assert before.refusal is None
                after = operations.process_case_blocks(state, payload, cases=[before.touched["household-01"].case])
                assert after.refusal is None
                server = after.touched["household-01"].case
                [device] = etree.fromstring(form_step(run)["caseDb"].encode()).xpath("case[@case_id='household-01']")
                assert server.name == device.findtext("case_name") == "Refreshed household"
                assert server.owner_id == "test_uuid"
                assert device.get("owner_id") == "test_uuid"


def _republish_with_question_edit(state, editor_driver, app_id, form, witness):
    from corehq import privileges

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain

    author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
    original = operations.held_app(state, app_id)
    identities = [(module.unique_id, [(entry.unique_id, entry.xmlns) for entry in module.forms])
                  for module in original.modules]
    with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        credential = operations.seed_api_user(state, "repeat-case-keys@example.invalid", edit_locations=True)
        responses = retain.app_reads(author, app_id, credential)
        data, media = retain.project_data_reads(author, app_id, credential)
    source = retain.reading_input(responses, data, media, BASE, claims="full")
    request = {"id": witness, "mode": "first-read", "input": source,
               "holds": [{"key": "app", "pointer": "", "value": None}]}
    [reading] = retain.run_bundle([request])
    write_evidence(f"{witness}-hq-source", source)
    assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
    doc = reading["held"][0]["found"]
    [field] = [key for key, question in doc["fields"].items()
               if question["id"] == "full_name" and question["kind"] == "text"]
    label = "Name for this visit"
    [edited] = retain.run_bundle([{**request, "emitApplication": {
        "appId": app_id, "domain": state.domain, "mutations": [{
            "kind": "updateField", "uuid": field, "targetKind": "text",
            "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
        }],
    }}])
    application = edited["application"]
    with author.step("publish-repeated-case-behavior"):
        response = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
    assert response.status == 200 and response.response["success"], response
    saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
    assert saved.loaded and saved.saved and not saved.page_errors, saved
    assert label in saved.stored_source
    reopened = operations.held_app(state, app_id)
    assert [(module.unique_id, [(entry.unique_id, entry.xmlns) for entry in module.forms])
            for module in reopened.modules] == identities
    return reopened.get_form(form.unique_id)


@pytest.mark.parametrize(("key_question", "answers", "calculated_type"), [
    ("age", (("0", "0"), ("7", "7")), False),
    ("weight", (("1.2500", "1.25"), ("-0.0", "0"), ("0.000001", "1.0E-6"), ("0.0000000000001", "0")), False),
    ("colour", (("1", "red"), ("2", "blue")), False),
    ("crops", (("2 1", "beans maize"), ("1 3", "maize rice")), False),
    ("shared_hidden_key", (("0", "clinic-0"), ("7", "clinic-7")), False),
    ("visit_date", (("2024-02-29", "2024-02-29"), ("2026-12-03", "2026-12-03")), False),
    ("seen_at", (("2024-02-29T12:30:00.000Z", "2024-02-29"), ("2026-12-03T18:40:00.000Z", "2026-12-03")), False),
    ("visit_time", (("14:30:00.000", "14:30:00.000"), ("09:14:52.183", "09:14:52.182")), False),
    ("location", (("40 -74 2 0", "40.0 -74.0 2.0 0.0"), ("12.5 -8.25 0 0", "12.5 -8.25 0.0 0.0")), False),
    ("age", (("0", "0"), ("7", "7")), True),
], ids=["whole-number", "decimal", "single-choice", "several-choices", "hidden-value", "calendar-date",
        "date-and-time", "time-of-day", "geopoint", "calculated-case-type"])
def test_answer_outside_the_repeat_uses_the_same_native_key_for_each_create(
    hq, core_runner, editor_driver, tmp_path, key_question, answers, calculated_type,
):
    from dataclasses import replace

    from proof.editors import vellum
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, "save_to_case_keyed_by_number_from_outside_its_row")
        if key_question != "age" or calculated_type:
            author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

            def edit(root, _form):
                [key] = root.xpath("//*[local-name()='bind' and contains(@nodeset, 'kid/case/@case_id')]")
                key.set("calculate", key.get("calculate").replace("/data/age", f"/data/{key_question}"))
                if calculated_type:
                    [block] = root.xpath("//*[local-name()='kid' and @*[local-name()='role']='SaveToCase']")
                    block.set(f"{VELLUM}case_type", "")
                    [guard] = root.xpath("//*[local-name()='nova_guard_kid_text']")
                    guard.set(f"{VELLUM}case_type", "")
                    [type_bind] = root.xpath("//*[local-name()='bind' and contains(@nodeset, 'kid/case/create/case_type')]")
                    type_bind.set("calculate", "if(/data/age = 0, 'clinic_visit', 'outreach_visit')")
                    [guard_bind] = root.xpath("//*[local-name()='bind' and contains(@nodeset, 'nova_guard_kid_text/case/update/case_type')]")
                    guard_bind.set("calculate", "current()/../../../../kid/case/create/case_type")
                if key_question == "shared_hidden_key":
                    [model] = root.xpath("//*[local-name()='model']")
                    [data] = model.xpath("./*[local-name()='instance']/*")
                    etree.SubElement(data, f"{{{etree.QName(data).namespace}}}{key_question}")
                    etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind", {
                        "nodeset": f"/data/{key_question}",
                        "calculate": "concat('clinic-', /data/age)",
                    })

            ops.set_form_source(author, app_id, 0, 0, edit, what="use a shared answer as the repeat key")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        assert "kid/case/@case_id" in saved.stored_source
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        if key_question != "age":
            assert f"/data/{key_question}" in saved.stored_source
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                witness = "repeat-shared-key-calculated-type" if calculated_type else f"repeat-shared-key-{key_question}"
                form = _republish_with_question_edit(state, editor_driver, app_id, form, witness)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                for answer, key in answers:
                    answer_question = "age" if key_question == "shared_hidden_key" else key_question
                    answer_fields = {f"/data/{answer_question}": answer}
                    if answer_question == "seen_at" and stage == "nova-reopened":
                        day, clock = answer.split("T")
                        answer_fields.update({"/data/seen_at_date": day, "/data/seen_at_time": clock})
                    run = _survey_run(core_runner, application["app"], form, {
                        **answer_fields, "/data/full_name": "Outside the repeat", "/data/household_size": "2",
                        "/data/members/member_name": "One member",
                    })
                    assert run["end"] == "submitted", run.get("refusal") or run.get("steps", [])[-1:]
                    submitted, _ = unmarked_submission(run)
                    creates = [
                        block for block in etree.fromstring(submitted).iter(f"{CASE}case")
                        if block.find(f"{CASE}create") is not None
                    ]
                    assert len(creates) == 2
                    expected_id = f"nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:{key}"
                    assert [block.get("case_id") for block in creates] == [expected_id, expected_id], (stage, submitted.decode())
                    applied = operations.process_case_blocks(state, submitted)
                    assert applied.refusal is None
                    assert set(applied.touched) == {expected_id}
                    expected_type = ("clinic_visit" if key == "0" else "outreach_visit") if calculated_type else "visit"
                    assert applied.touched[expected_id].case.type == expected_type
                    assert [block.findtext(f"{CASE}create/{CASE}case_type") for block in creates] == [expected_type] * 2


@pytest.mark.parametrize(("length", "slice_args", "expected_pattern", "suffix_override"), [
    (None, None, r"household-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", None),
    (8, None, r"household-[0-9A-Z]{8}", None),
    (0, None, r"household-", None),
    (-2, None, r"household-", None),
    (3.75, None, r"household-[0-9A-Z]{3}", None),
    (300, "295, 300", r"household-[0-9A-Z]{5}", None),
    (300, "-5", r"household-[0-9A-Z]{5}", None),
    (300, "295, 301", r"household-", None),
    (None, None, r"household-😀", "concat(substr('😀', 0, 1), substr('😀', 1, 2))"),
], ids=["standard-uuid", "short-uuid", "zero-length", "negative-length", "fractional-length",
        "long-intermediate", "negative-start", "past-end", "joined-utf16-pair"])
def test_generated_case_id_keeps_the_authored_prefix_in_hq(hq, core_runner, editor_driver, tmp_path,
                                                          length, slice_args, expected_pattern, suffix_override, request):
    import os
    import re
    from dataclasses import replace

    from proof.editors import vellum

    variant = "save_to_case_id_calculates_a_prefixed_uuid"
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        suffix = suffix_override or f"uuid({'' if length is None else length})"
        if slice_args is not None:
            suffix = f"substr({suffix}, {slice_args})"
        source = f"concat('household-', {suffix})"
        if length is not None or suffix_override is not None:
            def edit(root, _form):
                [assignment] = root.xpath("//*[local-name()='setvalue' and contains(@ref, 'make_household/case/@case_id')]")
                assignment.set("value", source)
            ops.set_form_source(author, app_id, 0, 0, edit, what="give the generated case ID a short suffix")

        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        seeded_id = None
        generated_ids = set()
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, f"generated-case-id-{request.node.callspec.id}")
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-0/forms-0.xml"])
            assert xml.xpath("//*[local-name()='setvalue' and contains(@ref, 'make_household/case/@case_id')]/@value") == [source]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                for name in ("First household", "Another household"):
                    run = _survey_run(core_runner, application["app"], form, {"/data/full_name": name})
                    assert run["end"] == "submitted", run["trace"][-1]
                    submitted, _ = unmarked_submission(run)
                    create, guard = etree.fromstring(submitted).iter(f"{CASE}case")
                    case_id = create.get("case_id")
                    assert re.fullmatch(expected_pattern, case_id), case_id
                    assert guard.get("case_id") == case_id
                    # The Core proof runner reseeds its randomness before each run.
                    # The same seed lets this proof compare the published effect exactly.
                    if os.environ.get("PROOF_ENTROPY") == "real" and re.fullmatch(r"household-[0-9A-Z-]+", case_id, re.IGNORECASE):
                        assert case_id not in generated_ids
                        generated_ids.add(case_id)
                    else:
                        if seeded_id is None:
                            seeded_id = case_id
                        assert case_id == seeded_id
                    applied = operations.process_case_blocks(state, submitted)
                    assert applied.refusal is None
                    received = applied.touched[case_id].case
                    assert (received.case_id, received.type, received.name) == (case_id, "household", name)
                    write_evidence(f"{request.node.callspec.id}-{stage}-{name.split()[0].lower()}", {"id": case_id, "form": submitted.decode()})


@pytest.mark.parametrize(("length", "computed_type"), [
    pytest.param(255, False, id="dictionary-limit"),
    pytest.param(256, False, id="dictionary-too-long"),
    pytest.param(1024, False, id="dictionary-much-too-long"),
    pytest.param(256, True, id="computed-type-beyond-dictionary-limit"),
    pytest.param(1024, True, id="computed-type-much-beyond-dictionary-limit"),
])
def test_save_to_case_editor_and_hq_submission_read_the_property_name(
    hq, core_runner, editor_driver, tmp_path, length, computed_type,
):
    """A case type label controls whether a Save to Case name must fit the dictionary."""
    from contextlib import nullcontext
    from dataclasses import replace
    from unittest.mock import patch

    from corehq.apps.app_manager.tasks import refresh_data_dictionary_from_app
    from django.db import DataError, transaction

    from proof.editors import vellum

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    key = "field_" + "x" * (length - 6)
    variant = "save_to_case_type_expression" if computed_type else "save_to_case_id_calculates_a_prefixed_uuid"
    process_dictionary_later = length > 255 and not computed_type
    # Production enqueues this task. Proof HQ executes Celery eagerly. Hold
    # this one task at its normal handoff and run its actual body after the
    # response so the editor and dictionary outcomes can be measured separately.
    queue = patch.object(refresh_data_dictionary_from_app, "apply_async") if process_dictionary_later else nullcontext()
    with hq_check(config) as (state, record), queue as scheduled:
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def edit(root, _form):
            [value] = root.xpath("//*[local-name()='update']/*[local-name()='head']")
            namespace = etree.QName(value).namespace
            value.tag = f"{{{namespace}}}{key}" if namespace else key
            [binding] = root.xpath("//*[local-name()='bind' and contains(@nodeset, '/update/head')]")
            binding.set("nodeset", binding.get("nodeset").removesuffix("head") + key)

        ops.set_form_source(author, app_id, 0, 0, edit, what="set the exact case property name in Form Builder")
        if scheduled is not None:
            scheduled.reset_mock()
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        assert etree.fromstring(form.source.encode()).xpath(
            "//*[local-name()='update']/*[local-name()=$property]", property=key,
        )
        dictionary_error = None
        if scheduled is not None:
            [task] = [call for call in scheduled.call_args_list if call.args[0] == (state.domain, app_id)]
            assert key in form.get_save_to_case_updates()["household"]
            with pytest.raises(DataError, match=r"character varying\(255\)") as refused, transaction.atomic():
                refresh_data_dictionary_from_app.run(*task.args[0])
            dictionary_error = str(refused.value)
        def worker(stage):
            with state.fork():
                stored = operations.held_app(state, app_id).get_module(0).get_form(0)
                build = compare.build(state, app_id, record)
                assert not build.errors, build.errors
                with admitted(core_runner, arrange(build.files, tmp_path / stage)) as application:
                    assert application["admitted"], application["problems"]
                    run = _survey_run(core_runner, application["app"], stored, {"/data/full_name": "Long property answer"})
                    assert run["end"] == "submitted", run["trace"][-1]
                    submitted, _ = unmarked_submission(run)
                root = etree.fromstring(submitted)
                [leaf] = root.xpath("//*[local-name()='update']/*[local-name()=$property]", property=key)
                case_id = leaf.getparent().getparent().get("case_id")
                assert leaf.text == "Long property answer"
                applied = operations.process_case_blocks(state, submitted)
                assert applied.refusal is None
                received = applied.touched[case_id].case
                assert (received.type, received.get_case_property(key)) == ("household", leaf.text)
                write_evidence(f"save-to-case-property-name-{length}-{variant}-{stage}", {
                    "source": stored.source, "caseId": case_id,
                    "property": key, "value": received.get_case_property(key), "dictionaryError": dictionary_error,
                })

        worker("source")
        if length > 255:
            from proof.formplayer.test_own_case_overlap import _republish_overlap

            _republish_overlap(state, app_id, f"property-name-{length}", editor_driver, write_evidence,
                               base=BASE.id, menu=0, form_index=0)
            worker("nova-edit")


@pytest.mark.parametrize("tail", ["x", "é"], ids=["ascii", "utf8"])
def test_case_property_round_trips_through_native_storage(hq, core_runner, tail):
    """Compare the pinned HQ XML reader with the native case wire storage."""
    from casexml.apps.case.xform import get_case_updates
    from couchforms import XMLSyntaxError

    from corehq.apps.app_manager.exceptions import XFormException
    from corehq.apps.app_manager.xform import parse_xml
    from corehq.form_processor.utils.xform import convert_xform_to_json

    evidence = {}
    unit = len(tail.encode())
    for size in (49_999, 50_000, 50_001, 65_535, 65_536):
        name = "a" + tail * ((size - 1) // unit)
        name += "a" * (size - len(name.encode()))
        framed = f'<case xmlns:tx="http://commcarehq.org/case/transaction/v2"><update><tx:{name}/></update></case>'
        try:
            [leaf] = parse_xml(framed)[0]
            assert etree.QName(leaf).localname == name
            hq_read = "read"
        except XFormException as refused:
            hq_read = str(refused)
        try:
            form = convert_xform_to_json(_submission(_case(
                "observed", f"<update><{name}>Observed value</{name}></update>",
            )))
            [update] = get_case_updates(form)
            assert any(action.dynamic_properties.get(name) == "Observed value" for action in update.actions)
            hq_received = "read"
        except XMLSyntaxError as refused:
            hq_received = str(refused)
        restored = core_runner.request("casePropertyStorage", key=name, deadline=60)
        evidence[str(size)] = {"hq": hq_read, "hqReceived": hq_received, "core": restored}
        if size <= 50_000:
            assert hq_read == hq_received == "read"
        else:
            assert "Name too long" in hq_read and "Name too long" in hq_received
        if size <= 65_535:
            assert restored == {"stored": True, "value": "Observed value"}
        else:
            assert restored == {"stored": False, "reason": "SerializationLimitationException"}
    write_evidence(f"case-property-native-storage-boundaries-{unit}-byte", evidence)


@pytest.mark.parametrize("placement", ["after-assignment", "before-assignment", "between-groups", "volatile-answer"])
def test_case_id_reads_a_calculation_at_its_native_ready_position(
    hq, core_runner, editor_driver, tmp_path, placement,
):
    from base64 import b64encode
    from copy import deepcopy
    from dataclasses import replace

    from proof.editors import vellum

    variant = "save_to_case_id_calculates_a_prefixed_uuid"
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    assign_before_id = placement != "before-assignment"
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def edit(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            namespace = etree.QName(model).namespace
            [data] = model.xpath("./*[local-name()='instance']/*")
            data_namespace = etree.QName(data).namespace
            [name] = data.xpath("./*[local-name()='full_name']")
            [operations_group] = data.xpath("./*[local-name()='nova_operations']")
            name.addnext(etree.Element(f"{{{data_namespace}}}case_key"))
            if assign_before_id:
                name.addnext(operations_group)
                [name_control] = root.xpath("//*[local-name()='input' and @ref='/data/full_name']")
                [operations_control] = root.xpath("//*[local-name()='group' and @ref='/data/nova_operations']")
                name_control.addnext(operations_control)
                if placement == "between-groups":
                    # A separate case-change group still executes before the
                    # same answer that initializes the second group's key.
                    original = "/data/nova_operations/"
                    earlier_group = deepcopy(operations_group)
                    earlier_group.tag = f"{{{data_namespace}}}nova_operations_2"
                    data.insert(0, earlier_group)
                    earlier_control = deepcopy(operations_control)
                    earlier_control.set("ref", "/data/nova_operations_2")
                    operations_control.getparent().insert(0, earlier_control)
                    for action in list(model):
                        if not any(value.startswith(original) for value in action.attrib.values()):
                            continue
                        earlier_action = deepcopy(action)
                        for key, value in earlier_action.attrib.items():
                            earlier_action.set(key, value.replace(original, "/data/nova_operations_2/"))
                        action.addprevious(earlier_action)
            [assignment] = model.xpath(
                "./*[local-name()='setvalue' and @ref='/data/nova_operations/make_household/case/@case_id']",
            )
            assignment.set("value", "/data/case_key")
            earlier = etree.Element(f"{{{namespace}}}setvalue",
                                   ref="/data/full_name", value="uuid()" if placement == "volatile-answer" else "'Clinic'",
                                   event="xforms-ready")
            if assign_before_id:
                assignment.addprevious(earlier)
            else:
                assignment.addnext(earlier)
            [first_action] = model.xpath("./*[local-name()='setvalue'][1]")
            first_action.addprevious(etree.Element(f"{{{namespace}}}bind", nodeset="/data/case_key",
                                                   calculate="concat(/data/full_name, '-assigned')"))

        ops.set_form_source(author, app_id, 0, 0, edit, what="have the new case ID read an initialized calculation")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        for stage in ("hq-source", "nova-reopened") if assign_before_id else ("hq-source",):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, f"computed-ready-case-id-{placement}")
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            stored_xml = etree.fromstring(form.source.encode())
            built_xml = etree.fromstring(built.files["modules-0/forms-0.xml"])
            def ready_actions(xml):
                return [(e.get("ref"), e.get("value")) for e in xml.xpath(
                    "//*[local-name()='setvalue' and @event='xforms-ready']",
                )]
            write_evidence(f"computed-ready-order-{stage}-{placement}", {
                "stored": ready_actions(stored_xml), "built": ready_actions(built_xml),
            })
            if placement == "between-groups":
                order = [ref for ref, _value in ready_actions(built_xml)]
                assert order.index("/data/nova_operations_2/make_household/case/@case_id") < order.index("/data/full_name")
                assert order.index("/data/full_name") < order.index("/data/nova_operations/make_household/case/@case_id")
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                observed = core_runner.evaluate(
                    app=application["app"], xmlns=form.xmlns,
                    restoreBase64=b64encode(TEMPLATE_RESTORE.read_bytes()).decode(),
                    session={"command": "m0-f0"}, expressions=["/data/full_name", "/data/case_key",
                        "/data/nova_operations/make_household/case/@case_id"],
                )
                values = [value.get("value") for value in observed["values"]]
                write_evidence(f"computed-ready-case-id-{stage}-{placement}", observed)
                starting_name = values[0]
                if placement == "volatile-answer":
                    from uuid import UUID
                    if starting_name.startswith("@generated:uuid:"):
                        assert observed["generated"]["uuids"] == 1
                    else:
                        assert UUID(starting_name).version == 4
                else:
                    assert starting_name == "Clinic"
                expected_id = f"{starting_name}-assigned"
                assert values[1:] == [expected_id, expected_id if assign_before_id else ""], {
                    "values": values, "stored": ready_actions(stored_xml), "built": ready_actions(built_xml),
                }
                if assign_before_id:
                    answers = {"/data/full_name": None if placement == "volatile-answer" else "New household"}
                    run = _survey_run(core_runner, application["app"], form, answers)
                    assert run["end"] == "submitted", run["trace"][-1]
                    submitted, _ = unmarked_submission(run)
                    applied = operations.process_case_blocks(state, submitted)
                    assert applied.refusal is None
                    if placement == "volatile-answer":
                        [received] = [record.case for record in applied.touched.values()]
                        assert str(UUID(received.name)) == received.name
                        assert received.case_id == f"{received.name}-assigned"
                        assert received.type == "household"
                    else:
                        received = applied.touched[expected_id].case
                        assert (received.case_id, received.type, received.name) == (expected_id, "household", "New household")


def test_case_change_groups_keep_their_order_around_a_nested_repeat(
    hq, core_runner, editor_driver, tmp_path,
):
    from copy import deepcopy
    from dataclasses import replace

    from proof.editors import vellum

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        variant = "save_to_case_keyed_by_number_from_outside_its_row"
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def edit(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [members] = model.xpath("./*[local-name()='instance']/*/*[local-name()='members']")
            [outer] = members.xpath("./*[local-name()='nova_operations']")
            [repeat] = root.xpath("//*[local-name()='repeat' and @nodeset='/data/members']")
            [outer_control] = repeat.xpath("./*[local-name()='group' and @ref='/data/members/nova_operations']")
            [question_control] = repeat.xpath("./*[local-name()='input' and @ref='/data/members/member_name']")
            space = etree.QName(members).namespace
            xforms = etree.QName(repeat).namespace
            jr = "http://openrosa.org/javarosa"

            # Put a native counted repeat, with a case change of its own,
            # between the two generated case-change groups of the outer row.
            visits = etree.Element(f"{{{space}}}visits", {f"{{{jr}}}template": ""})
            inner = deepcopy(outer)
            visits.append(inner)
            outer.addnext(visits)
            wrapper = etree.Element(f"{{{xforms}}}group", ref="/data/members/visits")
            inner_control = etree.SubElement(wrapper, f"{{{xforms}}}repeat", {
                "nodeset": "/data/members/visits", f"{{{jr}}}count": "/data/household_size",
                f"{{{jr}}}noAddRemove": "true()",
            })
            inner_control.append(deepcopy(outer_control))
            inner_control[0].set("ref", "/data/members/visits/nova_operations")
            question_control.addnext(outer_control)
            outer_control.addnext(wrapper)

            later = deepcopy(outer)
            later.tag = f"{{{space}}}nova_operations_2"
            visits.addnext(later)
            later_control = deepcopy(outer_control)
            later_control.set("ref", "/data/members/nova_operations_2")
            wrapper.addnext(later_control)

            # Keep the IDs independent so every effect can be observed.
            # A copied case-name calculation uses a visible root answer
            # available in every row and deliberately avoids a relative read.
            for name, initial in (("inner_key", "8"), ("later_key", "9")):
                etree.SubElement(members.getparent(), f"{{{space}}}{name}")
                etree.SubElement(model, f"{{{xforms}}}bind", {
                    "nodeset": f"/data/{name}", "calculate": f"'{initial}'",
                })
            for bind in list(model):
                nodeset = bind.get("nodeset", "")
                prefix = "/data/members/nova_operations/"
                if not nodeset.startswith(prefix):
                    continue
                name = nodeset[len(prefix):]
                for destination, key, scope in (
                    ("/data/members/visits/nova_operations/", "inner_key", "11111111-1111-5111-8111-111111111111"),
                    ("/data/members/nova_operations_2/", "later_key", "22222222-2222-5222-8222-222222222222"),
                ):
                    added = deepcopy(bind)
                    added.set("nodeset", f"{destination}{name}")
                    value = added.get("calculate")
                    if value is not None:
                        value = (value.replace(prefix, destination)
                                 .replace("/data/age", f"/data/{key}")
                                 .replace("6a2a4ff6-d872-5db2-ad07-aa04dcf38390", scope))
                        if name.endswith("/create/case_name"):
                            value = "/data/full_name"
                        added.set("calculate", value)
                    model.append(added)

        ops.set_form_source(author, app_id, 0, 0, edit, what="keep case effects on both sides of the nested repeat")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, "nested-case-change-group-order")
            else:
                form = operations.held_app(state, app_id).get_form(form.unique_id)
            built = compare.build(state, app_id, record)
            assert not built.errors, str(built.errors)
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/full_name": "Outer visit", "/data/age": "7",
                    "/data/household_size": "1", "/data/members/member_name": "Member",
                })
                assert run["end"] == "submitted", run["trace"][-1]
                submitted, _ = unmarked_submission(run)
                creates = [block for block in etree.fromstring(submitted).iter(f"{CASE}case")
                           if block.find(f"{CASE}create") is not None]
                # Vellum saves both outer blocks before the nested
                # repeat. The publisher must keep this saved order.
                write_evidence(f"nested-case-change-group-order-{stage}", submitted.decode())
                assert [case.get("case_id").rsplit(":", 1)[-1] for case in creates] == ["7", "9", "8"], submitted
                applied = operations.process_case_blocks(state, submitted)
                assert applied.refusal is None
                assert {key.rsplit(":", 1)[-1] for key in applied.touched} == {"7", "8", "9"}
                assert all(item.case.type == "visit" for item in applied.touched.values())


@pytest.mark.parametrize(("write_note", "close_after", "root_writes_reason", "initial_type"), [
    (False, False, False, "visit"),
    (True, False, False, "visit"),
    (False, True, False, "visit"),
    (True, True, False, "visit"),
    (True, True, True, "visit"),
    (True, False, False, "household"),
    (True, False, True, "household"),
], ids=["name-only", "with-property", "both-close-name-only", "both-close-with-property",
        "both-close-with-disjoint-properties", "close-before-type-replacement", "property-before-type-replacement"])
def test_root_close_beside_a_repeat_create_can_reach_the_same_existing_case(
    hq, core_runner, editor_driver, tmp_path, write_note, close_after, root_writes_reason, initial_type,
):
    from dataclasses import replace

    from proof.editors import vellum
    member_name = "New name"
    keyed = f"nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:{member_name}"
    stored = _case(keyed, _create(initial_type, "Earlier name"))
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    restore.append(etree.fromstring(stored.encode()))
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        variant = ("save_to_case_keyed_beside_root_close" if initial_type == "visit"
                   else "save_to_case_keyed_beside_a_close_of_another_type")
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        if write_note or close_after or root_writes_reason:
            author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

            def edit(root, _form):
                [case] = root.xpath("//*[local-name()='kid']/*[local-name()='case']")
                if write_note:
                    etree.SubElement(etree.SubElement(case, f"{CASE}update"), f"{CASE}note")
                    [model] = root.xpath("//*[local-name()='model']")
                    etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind", {
                        "nodeset": "/data/members/nova_operations/kid/case/update/note",
                        "calculate": "'Unrelated note from the create'",
                    })
                if close_after:
                    etree.SubElement(case, f"{CASE}close")
                if root_writes_reason:
                    [root_case] = root.xpath("//*[local-name()='shut']/*[local-name()='case']")
                    root_case.insert(0, etree.Element(f"{CASE}update"))
                    etree.SubElement(root_case[0], f"{CASE}closed_reason")
                    [model] = root.xpath("//*[local-name()='model']")
                    etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind", {
                        "nodeset": "/data/nova_operations/shut/case/update/closed_reason",
                        "calculate": "'Last visit completed'",
                    })

            ops.set_form_source(author, app_id, 0, 0, edit, what="save and close the repeated case")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        assert "kid/case/@case_id" in saved.stored_source
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, f"repeat-root-close-{write_note}-{close_after}-{root_writes_reason}")
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/full_name": keyed, "/data/weight": "2.5",
                    "/data/household_size": "1", "/data/members/member_name": member_name,
                }, restore=etree.tostring(restore))
                assert run["end"] == "submitted", run.get("refusal") or run.get("steps", [])[-1:]
                submitted, _ = unmarked_submission(run)
                blocks = [
                    block for block in etree.fromstring(submitted).iter(f"{CASE}case")
                    if block.get("case_id") == keyed
                ]
                assert [etree.QName(block.getparent()).localname for block in blocks] == [
                    "shut", "kid", "nova_guard_kid_text",
                ], submitted
                root_close, repeated_create, text_guard = blocks
                assert root_close.find(f"{CASE}close") is not None and root_close.find(f"{CASE}create") is None
                assert (repeated_create.find(f"{CASE}close") is not None) == close_after
                assert repeated_create.findtext(f"{CASE}create/{CASE}case_name") == member_name
                assert repeated_create.findtext(f"{CASE}create/{CASE}case_type") == "visit"
                assert [(etree.QName(leaf).localname, leaf.text) for leaf in text_guard.findall(f"{CASE}update/*")] == [
                    ("case_type", "visit"),
                ]
                initial = operations.process_case_blocks(state, _submission(stored))
                assert initial.refusal is None
                applied = operations.process_case_blocks(
                    state, submitted, cases=[initial.touched[keyed].case],
                )
                assert applied.refusal is None
                result = applied.touched[keyed].case
                assert (result.closed, result.name, result.type) == (True, member_name, "visit")
                casedb = etree.fromstring(form_step(run)["caseDb"].encode())
                (device_case,) = casedb.xpath("case[@case_id=$key]", key=keyed)
                assert (device_case.get("status"), device_case.get("case_type")) == ("closed", "visit")
                assert device_case.findtext("case_name") == member_name
                if write_note:
                    assert result.case_json["note"] == device_case.findtext("note") == "Unrelated note from the create"
                if root_writes_reason:
                    assert result.case_json["closed_reason"] == device_case.findtext("closed_reason") == "Last visit completed"


@pytest.mark.parametrize("existing", [False, True], ids=["fresh-key", "existing-key"])
@pytest.mark.parametrize("shared_write", [False, True], ids=["disjoint", "same-property"])
def test_repeat_rows_can_each_close_the_case_created_under_their_shared_key(
    hq, core_runner, editor_driver, tmp_path, existing, shared_write,
):
    from dataclasses import replace

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.matrix.variants.questions import _block

    key = "nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:7"
    earlier_case = _case(key, _create("household", "Earlier name"))
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    if existing:
        restore.append(etree.fromstring(earlier_case.encode()))
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, "save_to_case_keyed_by_number_from_outside_its_row")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        group = "/data/members/nova_operations"
        witness = f"repeat-closes-shared-key-{existing}-{shared_write}"

        def close_each(root, _form):
            data, binds = _block(
                "complete", "visit", "<update><closed_reason/></update><close/>",
                "../../../kid/case/@case_id",
                [("update/closed_reason", 'calculate="&apos;Reached the same case&apos;"'),
                 ("close", 'relevant="true()"')],
                group=group,
            )
            [container] = root.xpath("//*[local-name()='members']/*[local-name()='nova_operations']")
            [model] = root.xpath("//*[local-name()='model']")
            instance_ns = etree.QName(container).namespace
            xforms_ns = etree.QName(model).namespace
            container.extend(etree.fromstring(
                f'<nodes xmlns="{instance_ns}" xmlns:vellum="{VELLUM[1:-1]}">{data}</nodes>'.encode(),
            )[:])
            model.extend(etree.fromstring(
                f'<nodes xmlns="{xforms_ns}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">{binds}</nodes>'.encode(),
            )[:])
            if shared_write:
                [create] = container.xpath("./*[local-name()='kid']/*[local-name()='case']")
                update = create.find(f"{CASE}update")
                if update is None:
                    update = etree.SubElement(create, f"{CASE}update")
                etree.SubElement(update, f"{CASE}closed_reason")
                etree.SubElement(model, f"{{{xforms_ns}}}bind", {
                    "nodeset": f"{group}/kid/case/update/closed_reason",
                    "calculate": "'Reached the same case'",
                })

        ops.set_form_source(author, app_id, 0, 0, close_each, what="close the repeated case")
        before = operations.held_app(state, app_id).get_module(0).get_form(0).source
        write_evidence(f"{witness}-before-vellum", before)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        write_evidence(f"{witness}-after-vellum", saved.stored_source)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        root = etree.fromstring(saved.stored_source.encode())
        [case_id] = root.xpath(
            "//*[local-name()='bind' and @nodeset=$path]/@calculate", path=f"{group}/complete/case/@case_id",
        )
        assert case_id == "../../../kid/case/@case_id", case_id
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, witness)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/age": "7", "/data/full_name": "Two rows", "/data/household_size": "2",
                    "/data/members/member_name": "Same member",
                }, restore=etree.tostring(restore))
            assert run["end"] == "submitted", run.get("refusal") or run.get("steps", [])[-1:]
            submitted, _ = unmarked_submission(run)
            changes = [block for block in etree.fromstring(submitted).iter(f"{CASE}case") if block.get("case_id") == key]
            assert [etree.QName(block.getparent()).localname for block in changes] == [
                "kid", "nova_guard_kid_text", "complete", "kid", "nova_guard_kid_text", "complete",
            ]
            seeded = operations.process_case_blocks(state, _submission(earlier_case)) if existing else None
            applied = operations.process_case_blocks(
                state, submitted, cases=[seeded.touched[key].case] if seeded else [],
            )
            assert applied.refusal is None
            result = applied.touched[key].case
            casedb = etree.fromstring(form_step(run)["caseDb"].encode())
            [device_case] = casedb.xpath("case[@case_id=$key]", key=key)
            assert (result.closed, result.type, result.name, result.case_json["closed_reason"]) == (
                True, "visit", "Same member", "Reached the same case",
            )
            assert (device_case.get("status"), device_case.get("case_type"),
                    device_case.findtext("case_name"), device_case.findtext("closed_reason")) == (
                "closed", "visit", "Same member", "Reached the same case",
            )


@pytest.mark.parametrize(("variant", "block_name", "saved_type", "actual_type"), [
    ("save_to_case_writes_a_fresh_case_as_another_type", "again", "visit", "household"),
    ("save_to_case_writes_a_fresh_case_as_another_type", "again", "", "household"),
    ("save_to_case_conditionally_updates_under_earlier_type", "later", "patient", "visit"),
], ids=["label-from-another-type", "blank-label-on-write", "conditional-write-after-retype"])
def test_case_type_label_keeps_the_same_target_after_publish(
    hq, core_runner, editor_driver, tmp_path, variant, block_name, saved_type, actual_type,
):
    from dataclasses import replace

    from corehq import privileges

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain

    configuration = replace(
        BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"},
    )
    with hq_check(configuration) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        form_id, xmlns = form.unique_id, form.xmlns
        if saved_type == "" or block_name == "later":
            def distinguish_writes(source, _form):
                if saved_type == "":
                    [block] = source.xpath("//*[local-name()=$name]", name=block_name)
                    block.set(f"{VELLUM}case_type", "")
                else:
                    for previous in ("mk", "again"):
                        [write] = source.xpath(
                            "//*[local-name()='bind' and @nodeset=$path]",
                            path=f"/data/nova_operations/{previous}/case/update/kept",
                        )
                        write.set("calculate", "'Original value'")

            ops.set_form_source(author, app_id, 0, 0, distinguish_writes, what="saved case label and distinct write values")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
        assert saved.loaded and saved.saved and not saved.page_errors
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            api_user = operations.seed_api_user(state, "case-target-label@example.invalid", edit_locations=True)

        witness = f"{variant}-blank-label" if saved_type == "" else variant

        def read(stage, **extra):
            with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                captured = retain.app_reads(author, app_id, api_user)
                project, media = retain.project_data_reads(author, app_id, api_user)
            source = retain.reading_input(captured, project, media, BASE, claims="full")
            if stage in ("published", "later-hq-edit"):
                # The first publish already replaced the original date-and-time
                # question with its two editable fields.
                source["declaration"] = {**source["declaration"], "splitDatetime": False}
            if stage == "source":
                write_evidence(f"{witness}-reader-source", source)
            [reading] = retain.run_bundle([{
                "id": f"{witness}-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}], **extra,
            }])
            if reading["kind"] != "read" and stage != "source":
                write_evidence(f"{witness}-reader-{stage}", source)
            assert reading["kind"] == "read", {key: reading.get(key) for key in ("kind", "findings", "declaration", "offered")}
            return reading

        def worker(stage):
            current = operations.held_app(state, app_id).get_form(form_id)
            assert current.unique_id == form_id and current.xmlns == xmlns
            source = etree.fromstring(current.source.encode())
            [block] = source.xpath("//*[local-name()=$name]", name=block_name)
            assert block.get(f"{VELLUM}case_type") == saved_type
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            rows = []
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                for age in ("17", "30"):
                    run = _survey_run(core_runner, application["app"], current, {
                        "/data/age": age, "/data/full_name": "Kept earlier",
                    })
                    step = form_step(run)
                    if run["end"] != "submitted":
                        write_evidence(f"{variant}-{stage}-{age}-refused", {
                            "trace": run, "source": current.source,
                        })
                    assert run["end"] == "submitted", {
                        "age": age, "stage": stage, "processing": step.get("processing"),
                        "error": step.get("error"), "submission": step.get("submission"),
                    }
                    submission, generated = unmarked_submission(run)
                    submitted = etree.fromstring(submission)
                    [landed] = submitted.xpath("//*[local-name()=$name]", name=block_name)
                    case_id = landed.find(f"{CASE}case").get("case_id")
                    server = operations.process_case_blocks(state, submission)
                    assert server.refusal is None
                    updated = server.touched[case_id].case
                    marks = {value: mark for mark, value in generated.items()}
                    database = etree.fromstring(form_step(run)["caseDb"].encode())
                    [device] = database.xpath("case[@case_id=$key]", key=marks.get(case_id, case_id))
                    assert updated.type == device.get("case_type") == actual_type
                    key = "seen" if block_name == "again" else "kept"
                    wanted = "yes" if block_name == "again" else "Kept earlier"
                    incoming = landed.findtext(f"{CASE}case/{CASE}update/{CASE}{key}")
                    assert incoming == (None if block_name == "later" and age == "17" else wanted)
                    expected_saved = "Original value" if incoming is None else wanted
                    assert updated.case_json.get(key) == device.findtext(key) == expected_saved
                    rows.append({"age": age, "type": actual_type, "property": key, "submitted": incoming, "value": expected_saved})
            write_evidence(f"{variant}-{stage}-effects", rows)

        worker("hq-source")
        reading = read("source")
        doc = reading["held"][0]["found"]
        [field] = [key for key, question in doc["fields"].items() if question["id"] == "full_name"
                   and question["kind"] == "text"]
        edit = "Household member name"
        edited = read("nova-edit", emitApplication={
            "appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": field, "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": edit}]}},
            }],
        })
        application = edited["application"]
        with author.step("republish-case-type-label"):
            result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        reopened = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
        assert reopened.loaded and reopened.saved and not reopened.page_errors
        assert edit in reopened.stored_source
        worker("nova-reopened")
        published = read("published")["held"][0]["found"]
        published = {key: value for key, value in published.items() if key not in {"fieldParent", "refIndex"}}
        later = "Name confirmed in HQ"
        changed = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id, edit={
            "way": "builder-model", "path": "/data/full_name", "label": later,
        })
        assert changed.loaded and changed.saved and not changed.page_errors
        updated = read("later-hq-edit", expected=published, reviewChanges=True)
        assert updated["review"]["kind"] == "changes", updated["review"]
        assert updated["review"]["target"]["fields"][field]["label"] == {
            "parts": [{"kind": "text", "text": later}],
        }


@pytest.mark.parametrize(("repeated", "write_note", "first_row_position", "write_after_repeat"), [
    (False, False, None, False), (True, False, None, False), (True, True, None, False),
    (True, False, "current()/../../../..", False), (True, True, "current()/../../../..", False),
    (True, True, "/data/changes", False), (True, True, "current()/../../../../..", False),
    (True, False, None, True), (True, False, "before", False), (True, False, "after", False),
], ids=["one-write", "rows-share-the-selected-id", "rows-retype-and-save-to-the-selected-id",
        "only-the-first-row-retypes", "all-rows-write-but-only-the-first-retypes", "position-of-an-absolute-repeat-node", "position-of-an-enclosing-repeat-node",
        "write-after-optional-repeat", "write-before-conditional-retype-in-each-row",
        "write-after-unconditional-retype-in-each-row"])
def test_selected_case_keeps_a_later_rename_after_its_type_changes(
    hq, core_runner, editor_driver, tmp_path, repeated, write_note, first_row_position, write_after_repeat,
):
    from dataclasses import replace

    from corehq import privileges
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.bases.new_app import BASE as CASE_LIST
    from proof.matrix.variants.questions import MENU_CASE, _block

    configuration = replace(CASE_LIST.configuration, privileges={"VELLUM_SAVE_TO_CASE", "CLOUDCARE"})
    with hq_check(configuration) as (state, record):
        author = Authoring(state, {}, CASE_LIST.id, editor_driver, state.operation)
        app_id = CASE_LIST.build(author)
        witness = {
            (False, False, None, False): "selected-retype-rename",
            (True, False, None, False): "selected-repeat-retype-rename",
            (True, True, None, False): "selected-repeat-write-retype",
            (True, False, "current()/../../../..", False): "selected-repeat-first-retype",
            (True, True, "current()/../../../..", False): "selected-repeat-write-conditional-retype",
            (True, True, "/data/changes", False): "selected-repeat-absolute-position-retype",
            (True, True, "current()/../../../../..", False): "selected-repeat-enclosing-position-retype",
            (True, False, None, True): "selected-repeat-then-property",
            (True, False, "before", False): "selected-repeat-write-before-retype",
            (True, False, "after", False): "selected-repeat-write-after-retype",
        }[repeated, write_note, first_row_position, write_after_repeat]

        nested = first_row_position == "current()/../../../../.."
        row_write = first_row_position if first_row_position in {"before", "after"} else None
        position = "current()/../../../.." if row_write == "before" else None if row_write else first_row_position

        def form_source(name):
            source = XFormBuilder(name)
            source.new_question("visit_name", "Visit name", "string")
            if repeated:
                count = source.new_question("row_count", "How many rounds?", "int")
                repeat = source.new_group("changes", "Rounds", "repeatGroup", repeat_count=count)
                repeat.new_question("row_note", "Round note", "string")
                if nested:
                    repeat.new_group("visits", "Visits", "repeatGroup", repeat_count=count)
            return source.tostring(xml_declaration=True).decode("utf-8")

        ops.upload_form_source(author, app_id, 0, 1, form_source, "write-visit-name")

        def add_case_changes(source, _form):
            [model] = source.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance']/*")
            xf = "{" + etree.QName(model).namespace + "}"
            session = etree.Element(f"{xf}instance", src="jr://instance/session", id="commcaresession")
            model.insert(1, session)
            blocks = [("new_type", "case", "case_type", "calculate=\"'visit'\"")]
            if row_write:
                note = ("row_write", "case" if row_write == "before" else "visit",
                        "source_note" if row_write == "before" else "visit_note",
                        'calculate="current()/../../../../row_note"')
                blocks.insert(0 if row_write == "before" else 1, note)
            blocks.append(("rename", "visit", "case_name", 'calculate="/data/visit_name"'))
            for block, saved_type, leaf, expression in blocks:
                rows = repeated and block != "rename"
                parent = data.find("{*}changes") if rows else data
                if nested and rows:
                    parent = parent.find("{*}visits")
                writes = f"<{leaf}/>"
                if block == "new_type" and position:
                    expression += f' relevant="position({position}) = 0"'
                calculates = [(f"update/{leaf}", expression)]
                if rows and write_note:
                    writes += "<source_note/>"
                    note = "current()/../../../../../row_note" if nested else "current()/../../../../row_note"
                    calculates.append(("update/source_note", f'calculate="{note}"'))
                if block == "rename" and write_after_repeat:
                    writes += "<source_note/>"
                    calculates.append(("update/source_note", 'calculate="/data/visit_name"'))
                group = ("/data/changes/visits" if nested else "/data/changes") if rows else "/data"
                content, binds = _block(block, saved_type, f"<update>{writes}</update>", MENU_CASE,
                                        calculates, group=group)
                data_xml = f'<nodes xmlns="{etree.QName(data).namespace}" xmlns:vellum="{VELLUM[1:-1]}">{content}</nodes>'
                parent.extend(etree.fromstring(data_xml.encode())[:])
                bind_xml = f'<nodes xmlns="{etree.QName(model).namespace}">{binds}</nodes>'
                model.extend(etree.fromstring(bind_xml.encode())[:])

        ops.set_form_source(author, app_id, 0, 1, add_case_changes, what="retype and rename the selected case")
        app = operations.held_app(state, app_id)
        form = app.get_module(0).get_form(1)
        form_id, xmlns = form.unique_id, form.xmlns
        chosen_id = "selected-before-type-change"
        initial = _case(chosen_id, _create("case", "Earlier name").replace("u-1", "test_uuid")
                        + "<update><legacy_value>007</legacy_value></update>")
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(initial.encode()))

        def open_and_save():
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors
            source = etree.fromstring(saved.stored_source.encode())
            [rename] = source.xpath("//*[local-name()='rename']")
            assert rename.get(f"{VELLUM}case_type") == "visit"
            return saved

        def worker(stage, row_count=2):
            current = operations.held_app(state, app_id).get_form(form_id)
            assert current.unique_id == form_id and current.xmlns == xmlns
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                answers = {"/data/visit_name": "  Reviewed visit  "}
                if repeated:
                    answers["/data/row_count"] = str(row_count)
                    answers["/data/changes/row_note"] = "Round completed"
                run = _survey_run(core_runner, application["app"], current,
                                  answers, restore=etree.tostring(restore))
            assert run["end"] == "submitted", run
            payload, _ = unmarked_submission(run)
            submitted = etree.fromstring(payload)
            effects = [(etree.QName(wrapper).localname, wrapper.find(f"{CASE}case"))
                       for wrapper in submitted.xpath("//*[local-name()='new_type' or local-name()='rename' or local-name()='row_write']")]
            repeated_effects = row_count ** 2 if nested else row_count if repeated else 1
            in_row = {"before": ["row_write", "new_type"], "after": ["new_type", "row_write"]}.get(
                row_write, ["new_type"],
            )
            assert [kind for kind, _ in effects] == in_row * repeated_effects + ["rename"]
            retype_index = 0
            for kind, case in effects:
                assert case.get("case_id") == chosen_id
                if kind == "new_type":
                    changed_rows = row_count if nested else 1
                    expected_type = None if position and retype_index >= changed_rows else "visit"
                    retype_index += 1
                    assert case.findtext(f"{CASE}update/{CASE}case_type") == expected_type
                    if write_note:
                        assert case.findtext(f"{CASE}update/{CASE}source_note") == "Round completed"
                elif kind == "row_write":
                    leaf = "source_note" if row_write == "before" else "visit_note"
                    assert case.findtext(f"{CASE}update/{CASE}{leaf}") == "Round completed"
                else:
                    assert case.findtext(f"{CASE}update/{CASE}case_name") == "  Reviewed visit  "
                    assert case.find(f"{CASE}update/{CASE}case_type") is None
            before = operations.process_case_blocks(state, _submission(initial))
            assert before.refusal is None
            after = operations.process_case_blocks(state, payload, cases=[before.touched[chosen_id].case])
            assert after.refusal is None
            server = after.touched[chosen_id].case
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            [row] = device.xpath("case[@case_id=$key]", key=chosen_id)
            expected_type = "case" if repeated and row_count == 0 else "visit"
            assert server.type == row.get("case_type") == expected_type
            assert server.name == "  Reviewed visit  "
            assert row.findtext("{*}case_name") == "Reviewed visit"
            assert server.case_json["legacy_value"] == row.findtext("legacy_value") == "007"
            if row_write and row_count:
                leaf = "source_note" if row_write == "before" else "visit_note"
                assert server.case_json[leaf] == row.findtext(leaf) == "Round completed"
            if write_note:
                assert server.case_json["source_note"] == row.findtext("source_note") == "Round completed"
            if write_after_repeat:
                assert server.case_json["source_note"] == "  Reviewed visit  "
                assert row.findtext("source_note") == "Reviewed visit"
            write_evidence(f"{witness}-{stage}-{row_count}", {
                "id": chosen_id, "type": server.type, "name": server.name, "legacy": server.case_json["legacy_value"],
            })

        open_and_save()
        worker("hq-source")
        if write_after_repeat:
            worker("hq-source-zero", row_count=0)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "selected-rename@example.invalid", edit_locations=True)
            captured = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(captured, project, media, CASE_LIST, claims="full")
        write_evidence(f"{witness}-reader-source", source)
        [reading] = retain.run_bundle([{
            "id": witness, "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert reading["kind"] == "read", reading
        [field] = [uuid for uuid, question in reading["held"][0]["found"]["fields"].items()
                   if question["id"] == "visit_name"]
        edit = "Name this visit"
        [edited] = retain.run_bundle([{
            "id": f"{witness}-edit", "mode": "first-read", "input": source,
            "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": field, "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": edit}]}},
            }]},
        }])
        assert edited["kind"] == "read", edited
        application = edited["application"]
        with author.step("republish-selected-retype-rename"):
            result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        assert edit in open_and_save().stored_source
        worker("nova-reopened")
        if write_after_repeat:
            worker("nova-reopened-zero", row_count=0)


def _android_keyed_order(state, app_id, restore, keyed_id, control_id, values=False):
    """Read the installed app's local record and the case HQ receives from the same submission; with ``values``,
    the name and ``priority_note`` the first row's update block writes before the second row's create of the same
    case."""
    from proof.android import observe
    from proof.editors.conftest import write_evidence
    from proof.formplayer import hq as formplayer_hq
    from proof.observe.casedata import database_of_restore
    from proof.observe.record import Blobs

    database = database_of_restore(restore)
    blobs, sent, stored = Blobs(), [], []
    command = "m0-f1"
    with formplayer_hq.serve(state, None, app_id, database=database, label="keyed-order-android") as served:
        report = observe.app(
            served, blobs, label="keyed-order-android", archive=observe.release_archive(served),
            commands=[command], questions={
                "/data/decision": ["yes"], "/data/row_count": ["2"],
                "/data/changes/seed_key": ["one"],
            }, views=True, sent=sent, stored=stored,
        )
    walk = blobs.get_json(report["answer"])["walks"][command]
    [form] = [step["form"] for step in walk["steps"] if step["screen"] == "FormEntryActivity" and "form" in step]
    saved = form["saved"]
    assert saved["finishing"], (saved, walk)
    [submitted] = sent
    [received] = stored
    assert "raised" not in received and received["form"]["normal"], received
    assert len([block for block in etree.fromstring(submitted).iter(f"{CASE}case") if block.get("case_id") == keyed_id]) >= 2
    cases = {row["id"]: row for row in saved["cases"]}
    write_evidence("keyed-order-android-worker-and-hq", {
        "device": cases, "server": received["cases"], "submission": submitted.decode(),
    })
    # The Android proof normalizer masks embedded UUIDs in compound case IDs.
    # The original ID survives in the submission. Its restored marker is
    # unique to the physical case we seeded with that ID.
    [reused] = [row for row in cases.values() if row["properties"].get("retained_text") == "Kept from the previous type"]
    assert reused["type"] == "visit" and reused["name"] == "New record"
    assert received["cases"][keyed_id]["type"] == "case"
    assert cases[control_id]["name"] == "Independent record" and control_id not in received["cases"]
    if values:
        # The device applies the second row's create after the first row's update: the create's name and the
        # value its block writes stand there until the worker syncs. HQ applies both creates first, so the
        # update block's name and value stand at HQ.
        assert reused["properties"].get("priority_note") == "Value from the create block", reused
        server = received["cases"][keyed_id]
        assert server["name"] == "Name from the update block", server
        assert server["properties"].get("priority_note") == "Value from the update block", server


def _formplayer_keyed_order(state, app_id, form_title, runner, restore, keyed_id, control_id, decision_caption):
    """After Formplayer processes the actual submission, its next list uses its locally saved case type."""
    from corehq.form_processor.models import CommCareCase
    from proof.editors.conftest import write_evidence
    from proof.formplayer import apps, hq as formplayer_hq
    from proof.formplayer.walk import questions, screen_kind
    from proof.observe.casedata import database_of_restore

    database = database_of_restore(restore)
    with formplayer_hq.serve(
        state, None, app_id, runner=runner, database=database, label="keyed-order-formplayer",
    ) as served, served.run("keyed-order"):
        web = apps.web(runner, served)
        path = []
        list_path = None
        screen = web.navigate(path)
        for _ in range(5):
            kind = screen_kind(screen)
            if kind == "form":
                break
            path = list(map(str, screen["selections"]))
            if kind == "entities":
                list_path = path
                assert {keyed_id, control_id} <= {row["id"] for row in screen["entities"]}, screen
                choice = "native-selected-anchor"
            else:
                assert kind == "commands", screen
                names = [command["displayText"] for command in screen["commands"]]
                choice = str(names.index(form_title)) if form_title in names else "0"
                assert form_title in names or len(names) == 1, screen
            screen = web.navigate([*path, choice])
        assert screen_kind(screen) == "form" and screen["title"] == form_title and list_path is not None, screen
        session = screen["session_id"]
        visible = {q["caption"]: q for q in questions(screen["tree"]) if q["type"] == "question"}
        count = visible["How many records?"]["ix"]
        decision = visible[decision_caption]["ix"]
        changed = web.answer(session, count, "2")
        assert changed["status"] == "accepted", changed
        keys = [item["ix"] for item in questions(changed["tree"]) if item.get("caption") == "Record key"]
        assert len(keys) == 2, changed
        answers = {count: "2", decision: "yes", **{index: "one" for index in keys}}
        for index, value in answers.items():
            assert web.answer(session, index, value)["status"] == "accepted"
        result = web.submit(session, answers)
        assert result["status"] == "success", result
        [receipt] = served.hq.submissions
        blocks = [block for block in etree.fromstring(receipt.instance).iter(f"{CASE}case") if block.get("case_id") == keyed_id]
        assert len(blocks) >= 2, receipt.instance
        case = CommCareCase.objects.get_case(keyed_id, state.domain)
        assert case.type == "case" and case.case_json["retained_text"] == "Kept from the previous type"
        listed = web.navigate(list_path)
        assert screen_kind(listed) == "entities", listed
        ids = {row["id"] for row in listed["entities"]}
        assert control_id in ids and keyed_id not in ids, listed
        write_evidence("keyed-order-formplayer-worker-and-hq", {
            "worker_case_list": sorted(ids), "server_type": case.type, "submission": receipt.instance.decode(),
        })


@pytest.mark.parametrize("guard_shape", [
    "stored-guard-fallback", "independent-guard-type", "vellum-drops-case-relevance", "same-form-key",
    "same-form-key-no-sibling",
    "same-form-key-shared-prefix", "same-form-key-existing-same-type", "same-form-key-existing-other-type",
    "same-form-key-equal-overlap", "same-form-key-fixed-type-formula",
    "same-form-key-equal-root-answer", "same-form-key-fixed-consumer-type",
    "same-form-key-native-order-diverges", "same-form-key-disjoint-external-id",
    "same-form-key-native-order-diverges-values",
    pytest.param("same-form-key-native-order-diverges-android", marks=pytest.mark.reader("android"),
                 id="existing-keyed-order-on-installed-android"),
    pytest.param("same-form-key-native-order-diverges-values-android", marks=pytest.mark.reader("android"),
                 id="existing-keyed-values-on-installed-android"),
    pytest.param("same-form-key-native-order-diverges-formplayer", marks=pytest.mark.reader("formplayer"),
                 id="existing-keyed-order-in-formplayer"),
])
def test_guarded_retype_after_an_earlier_change(hq, core_runner, editor_driver, tmp_path, guard_shape, request):
    from dataclasses import replace

    from corehq import privileges
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.bases import _pages
    from proof.matrix.bases.new_app import BASE as CASE_LIST
    from proof.matrix.variants.questions import MENU_CASE, _block

    omit_inactive = guard_shape == "vellum-drops-case-relevance"
    independent_guard_type = guard_shape == "independent-guard-type"
    same_form_key = guard_shape.startswith("same-form-key")
    order_diverges = guard_shape.startswith("same-form-key-native-order-diverges")
    has_overlapping_values = guard_shape.startswith("same-form-key-native-order-diverges-values")
    disjoint_external_id = guard_shape == "same-form-key-disjoint-external-id"
    siblings = guard_shape != "same-form-key-no-sibling" and not order_diverges and not disjoint_external_id
    shared_prefix = guard_shape == "same-form-key-shared-prefix"
    shared_answer = guard_shape == "same-form-key-equal-root-answer"
    equal_overlap = guard_shape == "same-form-key-equal-overlap" or shared_answer
    fixed_type_formula = guard_shape == "same-form-key-fixed-type-formula"
    fixed_consumer_type = guard_shape == "same-form-key-fixed-consumer-type"
    existing_type = {
        "same-form-key-existing-same-type": "case",
        "same-form-key-existing-other-type": "visit",
    }.get(guard_shape, "case" if order_diverges else None)
    configuration = replace(CASE_LIST.configuration, privileges={"VELLUM_SAVE_TO_CASE", "CLOUDCARE"})
    with hq_check(configuration) as (state, record):
        author = Authoring(state, {}, CASE_LIST.id, editor_driver, state.operation)
        app_id = CASE_LIST.build(author)
        if guard_shape.endswith("-formplayer"):
            _pages.turn_web_apps_on(author, app_id)

        def source(name):
            form = XFormBuilder(name)
            form.new_question("decision", "Change the type again?", "string")
            if independent_guard_type:
                form.new_question("guard_choice", "Type after checking?", "string")
            if same_form_key:
                count = form.new_question("row_count", "How many records?", "int")
                row = form.new_group("changes", "Changes", "repeatGroup", repeat_count=count)
                row.new_question("seed_key", "Record key", "string")
            return form.tostring(xml_declaration=True).decode("utf-8")

        ops.upload_form_source(author, app_id, 0, 1, source, "guarded-type-change")

        def add_case_changes(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance']/*")
            xf = etree.QName(model).namespace
            model.insert(1, etree.Element(f"{{{xf}}}instance", id="commcaresession", src="jr://instance/session"))
            decision = "/data/decision = 'yes'"
            container = data.find("{*}changes") if same_form_key else data
            group = "/data/changes" if same_form_key else "/data"
            guard = "nova_guard_try_again_retype"
            target = "current()/../../../try_again/case/@case_id"
            guard_type = "'visit'" if omit_inactive else f"if({decision}, 'visit', 'case')"
            if independent_guard_type:
                guard_type = "if(/data/guard_choice = 'visit', 'visit', 'case')"
            first = ("first_change", "case", "<update><case_type/></update>", MENU_CASE,
                     [("update/case_type", "calculate=\"'visit'\"")])
            update_target = MENU_CASE
            if same_form_key:
                key = "current()/../../../seed_key"
                key_prefix = "nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:"
                identifier = (f"if(string-length({key}) &gt; 0 and string-length({key}) &lt;= 205, "
                              f"concat('{key_prefix}', {key}), '')")
                first = ("first_change", "case", "<create><case_type/><case_name/><owner_id/></create>", identifier, [
                    ("create/case_type", "calculate=\"concat('ca', 'se')\"" if fixed_type_formula else "calculate=\"'case'\""),
                    ("create/case_name", "calculate=\"'New record'\""),
                    ("create/owner_id", 'calculate="/data/meta/userID"'),
                ])
                update_target = "current()/../../../first_change/case/@case_id"
            leaves = "<case_type/>" + ("<source_note/>" if siblings else "")
            updates = [("update/case_type", "calculate=\"concat('ca', 'se')\"" if fixed_consumer_type
                        else f"calculate=\"'visit'\" relevant=\"{decision}\"")]
            if disjoint_external_id:
                leaves = "<external_id/>"
                updates = [("update/external_id", 'calculate="concat(\' external-\', position(/data/changes), \' \')"')]
            if order_diverges:
                name, case_type, create, identifier, writes = first
                first = (name, case_type, create + "<update><case_type/></update>", identifier,
                         [*writes, ("update/case_type", 'calculate="\'visit\'" relevant="position(/data/changes) = 1"')])
                updates = [("update/case_type", 'calculate="\'case\'" relevant="position(/data/changes) = 0"')]
            if has_overlapping_values:
                name, case_type, combined, identifier, writes = first
                combined = combined.replace("</update>", "<priority_note/></update>")
                first = (name, case_type, combined, identifier, [
                    *writes, ("update/priority_note", 'calculate="&apos;Value from the create block&apos;"'),
                ])
                leaves += "<priority_note/><case_name/>"
                updates.extend([
                    ("update/priority_note", 'calculate="&apos;Value from the update block&apos;" relevant="position(/data/changes) = 0"'),
                    ("update/case_name", 'calculate="&apos;Name from the update block&apos;" relevant="position(/data/changes) = 0"'),
                ])
            sibling_value = "/data/decision" if shared_answer else "'Kept sibling'"
            if siblings:
                updates.append(("update/source_note", f'calculate="{sibling_value}"'))
            if equal_overlap:
                name, case_type, create, identifier, writes = first
                first = (name, case_type, create + "<update><source_note/></update>", identifier,
                         [*writes, ("update/source_note", f'calculate="{sibling_value}"')])
            producers = [first]
            if shared_prefix:
                name, case_type, create, identifier, writes = first
                producers.append(("second_create", case_type, create, identifier, [
                    (path, expression.replace("New record", "Same case from the next block"))
                    for path, expression in writes
                ]))
            for name, case_type, inner, identifier, writes in [
                *producers,
                ("try_again", "case", f"<update>{leaves}</update>", update_target, updates),
                (guard, "visit", "<update><case_type/></update>",
                 f"if(not(starts-with({target}, 'nova-case-v1:')) or not({decision}), {target}, '')",
                 [("update/case_type", f'calculate="{guard_type}"')]),
            ]:
                if (fixed_consumer_type or order_diverges or disjoint_external_id) and name == guard:
                    continue
                content, binds = _block(name, case_type, inner, identifier, writes, group=group)
                container.extend(etree.fromstring(f'<nodes xmlns="{etree.QName(data).namespace}" xmlns:vellum="{VELLUM[1:-1]}">{content}</nodes>'.encode())[:])
                model.extend(etree.fromstring(f'<nodes xmlns="{xf}">{binds}</nodes>'.encode())[:])
            if omit_inactive:
                etree.SubElement(model, f"{{{xf}}}bind", nodeset=f"/data/{guard}/case", relevant=decision)

        ops.set_form_source(author, app_id, 0, 1, add_case_changes, what="guard a second change of the selected case type")
        form = operations.held_app(state, app_id).get_module(0).get_form(1)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors
        write_evidence(f"guarded-retype-{guard_shape}-vellum-source", saved.stored_source)
        if same_form_key:
            node = etree.fromstring(saved.stored_source.encode())
            [key_bind] = node.xpath("//*[local-name()='bind' and @nodeset='/data/changes/first_change/case/@case_id']")
            assert 'nova-case-v1:' in (key_bind.get("calculate") or ""), saved.stored_source
        if omit_inactive:
            xml = etree.fromstring(saved.stored_source.encode())
            guard_parent = xml.xpath("//*[local-name()='bind' and @nodeset='/data/nova_guard_try_again_retype/case']")
            assert not any(bind.get("relevant") for bind in guard_parent)
        form_id, xmlns = form.unique_id, form.xmlns

        def worker(stage, decision_caption="Change the type again?"):
            form = operations.held_app(state, app_id).get_form(form_id)
            assert form.unique_id == form_id and form.xmlns == xmlns
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                cases = [
                    ("nova-case-v1:synthetic-keyed:seed", "no"),
                    ("native-unkeyed-visit", "yes"),
                    ("nova-case-v1:synthetic-keyed:seed", "yes"),
                ]
                if same_form_key:
                    cases = [("native-selected-anchor", decision) for decision in ("no", "yes")]
                for selected_id, decision in cases:
                    seed = _case(selected_id, _create(
                        "case", "A selected anchor" if order_diverges else "Earlier name",
                    ).replace("u-1", "test_uuid"))
                    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
                    restore.append(etree.fromstring(seed.encode()))
                    case_id = "nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:one" if same_form_key else selected_id
                    existing = None
                    if existing_type:
                        existing = _case(case_id, _create(existing_type, "Before the keyed create").replace("u-1", "test_uuid")
                                         + "<update><retained_text>Kept from the previous type</retained_text></update>")
                        restore.append(etree.fromstring(existing.encode()))
                    control_id = "unrelated-existing-case"
                    control = None
                    if order_diverges:
                        control = _case(control_id, _create("case", "Independent record").replace("u-1", "test_uuid"))
                        restore.append(etree.fromstring(control.encode()))
                    answers = {"/data/decision": decision}
                    if independent_guard_type:
                        answers["/data/guard_choice"] = "case" if decision == "yes" else "visit"
                    if same_form_key:
                        answers["/data/row_count"] = "2"
                        answers["/data/changes/seed_key"] = "one"
                    run = _survey_run(core_runner, application["app"], form, answers, restore=etree.tostring(restore))
                    keyed = case_id.startswith("nova-case-v1:")
                    identity = "keyed" if keyed else "unkeyed"
                    write_evidence(f"guard-{stage}-{guard_shape}-{identity}-{decision}", run)
                    if decision == "yes" and keyed and not (fixed_consumer_type or order_diverges or disjoint_external_id):
                        assert run["end"] == "submission-refused", run
                        continue
                    assert run["end"] == "submitted", run
                    submission, _ = unmarked_submission(run)
                    if same_form_key:
                        transaction = etree.fromstring(submission)
                        ids = [block.get("case_id") for block in transaction.iter(f"{CASE}case")
                               if block.find(f"{CASE}create") is not None]
                        assert ids == [case_id] * (4 if shared_prefix else 2), ids
                    before = operations.process_case_blocks(state, _submission(seed))
                    assert before.refusal is None
                    existing_cases = [before.touched[selected_id].case]
                    if existing:
                        initial = operations.process_case_blocks(state, _submission(existing))
                        assert initial.refusal is None
                        existing_cases.append(initial.touched[case_id].case)
                    if control:
                        initial = operations.process_case_blocks(state, _submission(control))
                        assert initial.refusal is None
                        existing_cases.append(initial.touched[control_id].case)
                    after = operations.process_case_blocks(state, submission, cases=existing_cases)
                    assert after.refusal is None
                    observed = after.touched[case_id].case
                    if order_diverges:
                        device = etree.fromstring(form_step(run)["caseDb"].encode())
                        [row] = device.xpath("case[@case_id=$case_id]", case_id=case_id)
                        [unrelated_row] = device.xpath("case[@case_id=$case_id]", case_id=control_id)
                        assert control_id not in after.touched
                        assert unrelated_row.findtext("case_name") == "Independent record"
                        assert observed.case_json["retained_text"] == row.findtext("retained_text") == "Kept from the previous type"
                        if decision == "yes" and guard_shape.endswith("-android"):
                            _android_keyed_order(
                                state, app_id, etree.tostring(restore), case_id, control_id,
                                values=has_overlapping_values,
                            )
                        if decision == "yes" and guard_shape.endswith("-formplayer"):
                            _formplayer_keyed_order(
                                state, app_id, form.name["en"], request.getfixturevalue("formplayer_runner"),
                                etree.tostring(restore), case_id, control_id, decision_caption,
                            )
                        write_evidence(f"guard-{stage}-{guard_shape}-{decision}-primary-effects", {
                            "reused_id": case_id, "original_type": existing_type,
                            "hq": observed.type, "core": row.get("case_type"),
                            "unrelated_record": "Independent record",
                        })
                        if has_overlapping_values:
                            server_note = observed.case_json["priority_note"]
                            worker_note = row.findtext("priority_note")
                            write_evidence(f"keyed-case-write-priority-{stage}-{decision}", {
                                "hq": {"name": observed.name, "priority_note": server_note},
                                "device": {"name": row.findtext("case_name"), "priority_note": worker_note},
                            })
                            assert server_note == "Value from the update block"
                            assert worker_note == "Value from the create block"
                            assert observed.name == "Name from the update block"
                            assert row.findtext("case_name") == "New record"
                        assert (observed.type, row.get("case_type")) == ("case", "visit")
                        continue
                    if shared_prefix:
                        assert set(after.touched) == {selected_id, case_id}
                        assert observed.name == "Same case from the next block"
                    if existing:
                        assert observed.case_json["retained_text"] == "Kept from the previous type"
                    expected_type = "visit" if omit_inactive or (
                        decision == "yes" and not fixed_consumer_type and not disjoint_external_id
                    ) else "case"
                    if independent_guard_type:
                        expected_type = answers["/data/guard_choice"]
                    assert observed.type == expected_type
                    if siblings:
                        assert observed.case_json["source_note"] == (decision if shared_answer else "Kept sibling")
                    else:
                        assert "source_note" not in observed.case_json
                    device = etree.fromstring(form_step(run)["caseDb"].encode())
                    [row] = device.xpath("case[@case_id=$case_id]", case_id=case_id)
                    assert row.get("case_type") == expected_type
                    if disjoint_external_id:
                        assert observed.external_id == " external-1 "
                        assert row.findtext("external_id") == "external-1"
                    if shared_prefix:
                        assert row.findtext("case_name") == "Same case from the next block"
                    if existing:
                        assert row.findtext("retained_text") == "Kept from the previous type"

        worker("source")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "guard-journey@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        reading = retain.reading_input(answers, project, media, CASE_LIST, claims="full")
        write_evidence(f"guarded-retype-{guard_shape}-reader-source", reading)
        [held] = retain.run_bundle([{"id": "guarded-retype-fallback", "mode": "first-read", "input": reading,
                                   "holds": [{"key": "app", "pointer": "", "value": None}]}])
        assert held["kind"] == "read", held.get("findings")
        doc = held["held"][0]["found"]
        [guarded] = [effect for form in doc["forms"].values() for effect in form.get("caseOperations", ())
                     if effect["id"] == "try_again"]
        if same_form_key:
            assert guarded["target"]["kind"] == "op"
            assert ("noRetypeKeyGuard" in guarded["placement"]) is (fixed_consumer_type or order_diverges)
            if disjoint_external_id:
                assert [row["property"] for row in guarded["writes"]] == ["external_id"]
        else:
            assert guarded["placement"]["keepRetypeKeyGuard"] is True
        if omit_inactive:
            assert guarded["placement"]["fixedRetypeGuardType"] == "visit"
        elif independent_guard_type:
            [formula] = guarded["guardTypeExpressions"]
            [answer] = [field for field in doc["fields"].values() if field["id"] == "guard_choice"]
            assert formula["guard"] == "retype"
            assert formula["value"]["cond"]["left"] == {
                "kind": "term", "term": {"kind": "field", "uuid": answer["uuid"]},
            }
        elif not same_form_key:
            assert guarded["placement"]["skippedRetypeGuardType"] == "case"
        [question] = [field for field in doc["fields"].values() if field["id"] == "decision"]
        edited = "Apply the second change?"
        [publication] = retain.run_bundle([{"id": "guarded-retype-fallback-edit", "mode": "first-read", "input": reading,
            "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": edited}]}},
            }]}}])
        application = publication["application"]
        result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        reopened = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
        assert reopened.loaded and reopened.saved and not reopened.page_errors
        assert edited in reopened.stored_source
        worker("reopened", decision_caption=edited)
        if independent_guard_type:
            def source_after_edit():
                with (hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS),
                      api_rate_limits(state)):
                    current = retain.app_reads(author, app_id, credential)
                    data, files = retain.project_data_reads(author, app_id, credential)
                return retain.reading_input(current, data, files, CASE_LIST, claims="full")

            [published] = retain.run_bundle([{"id": "published-guarded-type", "mode": "first-read",
                "input": source_after_edit(), "holds": [{"key": "app", "pointer": "", "value": None}]}])
            assert published["kind"] == "read", published.get("findings")
            title = "Which type should the case have now?"
            later = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id, edit={
                "way": "builder-model", "path": "/data/guard_choice", "label": title,
            })
            assert later.loaded and later.saved and not later.page_errors
            baseline = {key: value for key, value in published["held"][0]["found"].items()
                        if key not in {"fieldParent", "refIndex"}}
            [review] = retain.run_bundle([{"id": "later-hq-guard-question", "mode": "first-read",
                "input": source_after_edit(), "expected": baseline, "reviewChanges": True}])
            assert review["review"]["kind"] == "changes", review
            target = review["review"]["target"]
            assert target["fields"][answer["uuid"]]["label"] == {
                "parts": [{"kind": "text", "text": title}],
            }
            [same_guard] = [effect for form in target["forms"].values()
                            for effect in form.get("caseOperations", ()) if effect["id"] == "try_again"]
            assert same_guard == guarded
            write_evidence("guarded-retype-later-hq-question-review", review["review"])


@pytest.mark.parametrize("rename_later", [False, True], ids=["rename-first", "rename-after-note"])
@pytest.mark.parametrize("owner_condition", [False, True], ids=["always-assign", "assign-or-rename-and-close"])
def test_vellum_keeps_the_name_and_later_owner_as_separate_writes(
    hq, core_runner, editor_driver, tmp_path, rename_later, owner_condition,
):
    from dataclasses import replace

    from corehq import privileges
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.bases import _pages
    from proof.matrix.bases.new_app import BASE as CASE_LIST
    from proof.matrix.variants.questions import _block

    config = replace(CASE_LIST.configuration, privileges={"VELLUM_SAVE_TO_CASE", "CLOUDCARE"})
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, CASE_LIST.id, editor_driver, state.operation)
        app_id = CASE_LIST.build(author)

        def source(name):
            form = XFormBuilder(name)
            form.new_question("full_name", "Full name", "string")
            form.new_question("decision", "Change the name?", "string")
            form.new_question("replacement", "New name", "string")
            return form.tostring(xml_declaration=True).decode()

        ops.upload_form_source(author, app_id, 0, 0, source, "conditional-name-and-owner")
        form = operations.held_app(state, app_id).get_module(0).get_form(0)
        form_id, xmlns = form.unique_id, form.xmlns

        def with_case_block(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance']/*")
            assigned = 'calculate="/data/meta/userID"'
            if owner_condition:
                assigned += ' relevant="/data/decision = &apos;no&apos;"'
            rows = [
                ("case_name", 'calculate="/data/replacement" relevant="/data/decision = &apos;yes&apos;"'),
                ("owner_id", assigned),
                ("note", 'calculate="/data/decision"'),
            ]
            if rename_later:
                rows.insert(0, rows.pop())
            update = "".join(f"<{property_name}/>" for property_name, _ in rows)
            close = "<close/>" if owner_condition else ""
            content, binds = _block(
                "record_change", "visit",
                f"<create><case_type/><case_name/><owner_id/></create><update>{update}</update>{close}",
                "uuid()", [
                    ("create/case_type", 'calculate="\'visit\'"'),
                    ("create/case_name", 'calculate="\'Original name\'"'),
                    ("create/owner_id", 'calculate="\'-\'"'),
                    *((f"update/{property_name}", bind) for property_name, bind in rows),
                    *((("close", 'relevant="/data/decision = &apos;yes&apos;"'),) if owner_condition else ()),
                ], group="/data",
            )
            parent = f'<nodes xmlns="{etree.QName(data).namespace}" xmlns:vellum="{VELLUM[1:-1]}">'
            data.extend(etree.fromstring(f"{parent}{content}</nodes>".encode())[:])
            parent = f'<nodes xmlns="{etree.QName(model).namespace}">'
            model.extend(etree.fromstring(f"{parent}{binds}</nodes>".encode())[:])

        ops.set_form_source(author, app_id, 0, 0, with_case_block, what="condition only the case rename")

        def editor(stage):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            raw = saved.stored_source
            model = etree.fromstring(raw.encode())
            [rename] = model.xpath("//*[local-name()='bind' and contains(@nodeset, 'record_change/case/update/case_name')]")
            [owner] = model.xpath("//*[local-name()='bind' and contains(@nodeset, 'record_change/case/update/owner_id')]")
            assert rename.get("relevant") == "/data/decision = 'yes'", raw
            assert owner.get("relevant") == ("/data/decision = 'no'" if owner_condition else None), raw
            [update] = model.xpath("//*[local-name()='record_change']/*[local-name()='case']/*[local-name()='update']")
            expected_order = ["note", "case_name", "owner_id"] if rename_later else ["case_name", "owner_id", "note"]
            assert [etree.QName(leaf).localname for leaf in update] == expected_order
            write_evidence(f"{stage}-name-condition-owner-source", raw)
            return raw

        def worker(stage):
            live = operations.held_app(state, app_id).get_form(form_id)
            assert live.xmlns == xmlns
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                for flag, expected in (("yes", "Renamed by worker"), ("no", "Original name")):
                    run = _survey_run(core_runner, application["app"], live, {
                        "/data/full_name": "Unrelated registration",
                        "/data/decision": flag, "/data/replacement": "Renamed by worker",
                    })
                    assert run["end"] == "submitted", run
                    raw, generated = unmarked_submission(run)
                    submitted = etree.fromstring(raw)
                    transaction, = submitted.xpath("//*[local-name()='record_change']/*[local-name()='case']")
                    worker_id = submitted.xpath("string(//*[local-name()='meta']/*[local-name()='userID'])")
                    assert worker_id and worker_id != "-"
                    expected_owner = "-" if owner_condition and flag == "yes" else worker_id
                    closed = owner_condition and flag == "yes"
                    case_id = transaction.get("case_id")
                    assert transaction.findtext(f"{CASE}create/{CASE}owner_id") == "-"
                    assert transaction.findtext(f"{CASE}update/{CASE}owner_id") == (None if closed else worker_id)
                    assert (transaction.find(f"{CASE}close") is not None) is closed
                    assert transaction.findtext(f"{CASE}update/{CASE}case_name") == (
                        expected if flag == "yes" else None
                    )
                    processed = operations.process_case_blocks(state, raw)
                    assert processed.refusal is None
                    saved = processed.touched[case_id].case
                    assert (saved.name, saved.owner_id, saved.case_json["note"], saved.closed) == (
                        expected, expected_owner, flag, closed,
                    )
                    db = etree.fromstring(form_step(run)["caseDb"].encode())
                    write_evidence(f"{stage}-{flag}-name-owner-device-cases", etree.tostring(db, encoding="unicode"))
                    [on_device] = [
                        row for row in db.xpath("case[@case_type='visit']")
                        if generated.get(row.get("case_id"), row.get("case_id")) == case_id
                    ]
                    assert on_device.get("owner_id") == expected_owner
                    assert on_device.findtext("case_name") == expected
                    assert on_device.findtext("note") == flag
                    [registration] = db.xpath("case[@case_type='case']")
                    assert registration.findtext("case_name") == "Unrelated registration"
                    write_evidence(f"{stage}-{flag}-name-and-owner", {
                        "caseName": saved.name, "owner": saved.owner_id, "note": saved.case_json["note"],
                    })

        editor("original")
        worker("original")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "rename-journey@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        reading = retain.reading_input(answers, project, media, CASE_LIST, claims="full")
        write_evidence("rename-and-owner-reader-source", reading)
        [held] = retain.run_bundle([{
            "id": "conditional-name-and-owner", "mode": "first-read", "input": reading,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert held["kind"] == "read", held.get("findings")
        doc = held["held"][0]["found"]
        [effect] = [effect for form in doc["forms"].values() for effect in form.get("caseOperations", ())
                    if effect["id"] == "record_change"]
        assert effect["renameCondition"]
        assert effect["ownerAfterCreate"]["nativeUpdate"]["position"] == (2 if rename_later else 1)
        assert effect["placement"].get("renameIndex") == (1 if rename_later else None)
        assert ("condition" in effect["ownerAfterCreate"]) is owner_condition
        [question] = [field for field in doc["fields"].values() if field["id"] == "decision"]
        [publication] = retain.run_bundle([{
            "id": "conditional-name-and-owner-edited", "mode": "first-read", "input": reading,
            "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": "Rename the record?"}]}},
            }]},
        }])
        application = publication["application"]
        result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        assert "Rename the record?" in editor("reopened")
        worker("reopened")


@pytest.mark.parametrize(
    ("utc_type", "canonical_first", "link_path"),
    [
        pytest.param("family", False, "absolute", id="family-two-spellings"),
        pytest.param("member", False, "absolute", id="member-two-spellings"),
        pytest.param("family", True, "absolute", id="family-canonical-first"),
        pytest.param("member", True, "absolute", id="member-canonical-first"),
        pytest.param("family", False, "relative", id="leading-relative-link"),
        pytest.param("family", False, "explicit-axis", id="relative-link-with-explicit-axes"),
        pytest.param("family", False, "detour", id="unsupported-parent-detour"),
    ],
)
def test_datetime_shaped_case_ids_stay_distinct_before_hq_receives_them(
    hq, core_runner, editor_driver, tmp_path, utc_type, canonical_first, link_path,
):
    from dataclasses import replace

    from corehq import privileges
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.bases import _pages
    from proof.matrix.bases.new_app import BASE as CASE_LIST
    from proof.matrix.variants.questions import _block

    received_id = "2013-03-09T03:30:09.007000Z"
    local_ids = ((received_id, "2013-03-09T06:30:09.007+03") if canonical_first
                 else ("2013-03-09T06:30:09.007+03", "2013-03-09T03:30:09.007Z"))
    witness = f"{utc_type}-canonical-first" if canonical_first else utc_type
    if link_path != "absolute":
        witness = f"{witness}-{link_path}"
    config = replace(CASE_LIST.configuration, privileges={"VELLUM_SAVE_TO_CASE", "CLOUDCARE"})
    parent_path = {
        "absolute": "/data/utc_time/case/@case_id",
        "relative": "../../../../utc_time/case/@case_id",
        "explicit-axis": "parent::node()/../../../child::utc_time/case/attribute::case_id",
        "detour": "/data/full_name/../utc_time/case/@case_id",
    }[link_path]
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, CASE_LIST.id, editor_driver, state.operation)
        app_id = CASE_LIST.build(author)

        def source(name):
            form = XFormBuilder(name)
            form.new_question("full_name", "Name of the registration", "string")
            return form.tostring(xml_declaration=True).decode()

        ops.upload_form_source(author, app_id, 0, 0, source, "date-shaped-identities")
        form = operations.held_app(state, app_id).get_module(0).get_form(0)

        def add_cases(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance']/*")
            xf = etree.QName(model).namespace
            for name, case_type, case_id, inner, writes in (
                ("local_time", "family", local_ids[0], "<update><local_seen/></update>",
                 [("update/local_seen", "'local'")]),
                ("utc_time", utc_type, local_ids[1], "<update><utc_seen/></update>",
                 [("update/utc_seen", "'utc'")]),
                ("visit", "visit", "visit-with-datetime-index",
                 f'<index><parent case_type="{utc_type}" relationship="child"/></index>',
                 [("index/parent", parent_path)]),
            ):
                create = "<create><case_type/><case_name/><owner_id/></create>"
                content, bindings = _block(name, case_type, create + inner, f"'{case_id}'", [
                    ("create/case_type", f'calculate="\'{case_type}\'"'),
                    ("create/case_name", f'calculate="\'{name}\'"'),
                    ("create/owner_id", 'calculate="/data/meta/userID"'),
                    *((leaf, f'calculate="{value}"') for leaf, value in writes),
                ], group="/data")
                main = f'<nodes xmlns="{etree.QName(data).namespace}" xmlns:vellum="{VELLUM[1:-1]}">'
                data.extend(etree.fromstring(f"{main}{content}</nodes>".encode())[:])
                binds = etree.fromstring(f'<nodes xmlns="{xf}">{bindings}</nodes>'.encode())
                assert binds[-1].get("nodeset").endswith("/@case_id")
                model.extend(binds[:-1])
                etree.SubElement(model, f"{{{xf}}}setvalue", {
                    "ref": f"/data/{name}/case/@case_id", "value": f"'{case_id}'",
                    "event": "jr:instance-first-load",
                })

        ops.set_form_source(author, app_id, 0, 0, add_cases, what="create a case for each written clock spelling")
        if link_path == "detour":
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            assert parent_path in saved.stored_source
            built = compare.build(state, app_id, record)
            if built.errors:
                reason = str(built.errors)
            else:
                with admitted(core_runner, arrange(built.files, tmp_path)) as installed:
                    assert installed.get("app"), installed
                    runs = core_runner.session(
                        installed["app"], restore=TEMPLATE_RESTORE.read_bytes(),
                    )["runs"]
                    assert all(run["end"] != "submitted" for run in runs), runs
                    reason = str(runs)
            assert "step other than" in reason, reason
            write_evidence("save-to-case-parent-step-after-child", {
                "path": parent_path, "source": saved.stored_source, "nativeRefusal": reason,
            })
            return

        def inspect(stage, label):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            assert label in saved.stored_source
            live = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (live.unique_id, live.xmlns) == (form.unique_id, form.xmlns)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path)) as app:
                assert app["admitted"], app["problems"]
                run = _survey_run(core_runner, app["app"], live, {"/data/full_name": "Independent registration"})
            assert run["end"] == "submitted", run
            raw, _ = unmarked_submission(run)
            blocks = etree.fromstring(raw).iter(f"{CASE}case")
            authored = {block.get("case_id"): block for block in blocks}
            assert authored[local_ids[0]].findtext(f"{CASE}update/{CASE}local_seen") == "local"
            assert authored[local_ids[1]].findtext(f"{CASE}update/{CASE}utc_seen") == "utc"
            applied = operations.process_case_blocks(state, raw)
            assert applied.refusal is None
            stored = applied.touched[received_id].case
            assert {row for row in applied.touched if row in (*local_ids, received_id)} == {received_id}
            [parent] = applied.touched["visit-with-datetime-index"].case.indices
            write_evidence(f"datetime-shaped-case-identities-{witness}-{stage}", {
                "source": saved.stored_source, "submission": raw.decode(),
                "device": form_step(run)["caseDb"], "receivedCaseId": stored.case_id,
                "receivedIndex": parent.referenced_id, "receivedType": stored.type,
            })
            assert parent.referenced_id == stored.case_id == received_id
            assert stored.type == utc_type
            assert (stored.case_json["local_seen"], stored.case_json["utc_seen"]) == ("local", "utc")
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            [first] = device.xpath("case[@case_id=$id]", id=local_ids[0])
            [second] = device.xpath("case[@case_id=$id]", id=local_ids[1])
            assert first.get("case_type") == "family" and second.get("case_type") == utc_type
            assert (first.findtext("local_seen"), first.findtext("utc_seen")) == ("local", None)
            assert (second.findtext("local_seen"), second.findtext("utc_seen")) == (None, "utc")
            assert device.xpath("string(case[@case_id='visit-with-datetime-index']/index/parent)") == local_ids[1]

        inspect("original", "Name of the registration")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "device-case-id-journey@example.invalid", edit_locations=True)

        def read_current():
            with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(answers, project, media, CASE_LIST, claims="full")

        reading = read_current()
        write_evidence(f"datetime-shaped-case-identities-{witness}-nova-source", reading)
        request = {"mode": "first-read", "input": reading,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [held] = retain.run_bundle([{"id": f"datetime-shaped-case-ids-{utc_type}", **request}])
        assert held["kind"] == "read", held.get("findings")
        doc = held["held"][0]["found"]
        [question] = [field for field in doc["fields"].values() if field["id"] == "full_name"]
        label = "Name for this visit"
        [publication] = retain.run_bundle([{
            "id": f"datetime-shaped-case-ids-{utc_type}-edit", **request,
            "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
            }]},
        }])
        assert publication["kind"] == "read", publication.get("findings")
        application = publication["application"]
        result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        inspect("reopened", label)
        [published] = retain.run_bundle([{
            **request, "id": f"datetime-shaped-case-ids-{utc_type}-published", "input": read_current(),
        }])
        assert published["kind"] == "read", published.get("findings")
        baseline = {key: value for key, value in published["held"][0]["found"].items()
                    if key not in {"fieldParent", "refIndex"}}
        later = "Name checked in HQ"
        changed = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id, edit={
            "way": "builder-model", "path": "/data/full_name", "label": later,
        })
        assert changed.loaded and changed.saved and not changed.page_errors
        [reviewed] = retain.run_bundle([{
            **request, "id": f"datetime-shaped-case-ids-{utc_type}-review", "input": read_current(),
            "expected": baseline, "reviewChanges": True,
        }])
        assert reviewed["kind"] == "read", reviewed.get("findings")
        assert reviewed["review"]["kind"] == "changes", reviewed["review"]
        assert reviewed["review"]["target"]["fields"][question["uuid"]]["label"] == {
            "parts": [{"kind": "text", "text": later}],
        }
        inspect("later-hq-edit", later)


def test_a_direct_link_keeps_the_entered_id_on_device_and_reaches_an_existing_hq_case(
    hq, core_runner, editor_driver, tmp_path,
):
    from dataclasses import replace

    from corehq import privileges
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.bases.new_app import BASE as CASE_LIST
    from proof.matrix.variants.questions import _block

    received_id = "2013-03-09T03:30:09.007000Z"
    entered_id = "2013-03-08T22:30:09.007-05:00"
    linked_id = "restored-clock-visit"
    configuration = replace(CASE_LIST.configuration, privileges={"VELLUM_SAVE_TO_CASE", "CLOUDCARE"})
    with hq_check(configuration) as (state, record):
        author = Authoring(state, {}, CASE_LIST.id, editor_driver, state.operation)
        app_id = CASE_LIST.build(author)

        def source(name):
            form = XFormBuilder(name)
            form.new_question("full_name", "Name of this record", "string")
            form.new_question("parent_key", "ID of the restored record", "string")
            return form.tostring(xml_declaration=True).decode()

        ops.upload_form_source(author, app_id, 0, 0, source, "restored-clock-link")

        def add_link(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance']/*")
            form_ns = etree.QName(data).namespace
            xf = etree.QName(model).namespace
            path = "/data/link_case/case"
            content, bindings = _block(
                "link_case", "case",
                "<create><case_type/><case_name/><owner_id/></create>"
                '<index><parent case_type="case" relationship="child"/></index>',
                f"'{linked_id}'", [
                    ("create/case_type", 'calculate="&apos;case&apos;"'),
                    ("create/case_name", 'calculate="&apos;Linked visit&apos;"'),
                    ("create/owner_id", 'calculate="/data/meta/userID"'),
                    ("index/parent", 'calculate="/data/parent_key"'),
                ], group="/data",
            )
            data.extend(etree.fromstring(
                f'<nodes xmlns="{form_ns}" xmlns:vellum="{VELLUM[1:-1]}">{content}</nodes>'.encode(),
            )[:])
            binds = etree.fromstring(f'<nodes xmlns="{xf}">{bindings}</nodes>'.encode())
            assert binds[-1].get("nodeset") == f"{path}/@case_id"
            model.extend(binds[:-1])
            etree.SubElement(model, f"{{{xf}}}setvalue", {
                "ref": f"{path}/@case_id", "value": f"'{linked_id}'", "event": "jr:instance-first-load",
            })

        ops.set_form_source(author, app_id, 0, 0, add_link, what="save the entered ID as an index")
        original = operations.held_app(state, app_id).get_module(0).get_form(0)
        initial = _case(received_id, _create("case", "Already restored").replace("u-1", "test_uuid"))
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(initial.encode()))

        def verify(stage, label):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, original.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            assert label in saved.stored_source
            held = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (held.unique_id, held.xmlns) == (original.unique_id, original.xmlns)
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], held, {
                    "/data/full_name": "Independent registration", "/data/parent_key": entered_id,
                }, restore=etree.tostring(restore))
            assert run["end"] == "submitted", run
            payload, _ = unmarked_submission(run)
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            assert device.xpath("string(case[@case_id=$id]/index/parent)", id=linked_id) == entered_id
            assert device.xpath("case[@case_id=$id]", id=received_id)
            assert not device.xpath("case[@case_id=$id]", id=entered_id)
            before = operations.process_case_blocks(state, _submission(initial))
            assert before.refusal is None
            received = operations.process_case_blocks(state, payload, cases=[before.touched[received_id].case])
            assert received.refusal is None, received.refusal
            [edge] = received.touched[linked_id].case.indices
            assert (edge.referenced_id, edge.referenced_type) == (received_id, "case")
            assert entered_id not in received.touched
            write_evidence(f"restored-clock-index-{stage}", {
                "formId": original.unique_id, "xmlns": original.xmlns,
                "deviceIndex": entered_id, "hqIndex": edge.referenced_id,
            })

        verify("original", "ID of the restored record")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "restored-clock-index@example.invalid", edit_locations=True)
            replies = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(replies, project, media, CASE_LIST, claims="full")
        write_evidence("restored-clock-index-source", source)
        request = {"id": "restored-clock-index", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [reading] = retain.run_bundle([request])
        assert reading["kind"] == "read", reading.get("findings")
        [question] = [field for field in reading["held"][0]["found"]["fields"].values()
                      if field["id"] == "parent_key"]
        label = "Existing record ID"
        [publication] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
            }],
        }}])
        application = publication["application"]
        result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        verify("reopened", label)


@pytest.mark.parametrize(("target", "witness"), [
    ("../../../kid/case/@case_id", "relative-steps"),
    ("parent::node()/../../child::kid/case/@case_id", "explicit-axes"),
    ("./../../../kid/case/@case_id", "leading-self"),
    ("/data/members/nova_operations/kid/case/@case_id", "absolute-current-row"),
    ("/data/members/kid/case/@case_id", "enclosing-repeat"),
    ("/data/members/kid/case/@case_id", "enclosing-repeat-without-visible-questions"),
], ids=["relative-steps", "explicit-axes", "leading-self", "absolute-current-row", "enclosing-repeat",
        "enclosing-repeat-without-visible-questions"])
def test_earlier_case_update_stays_in_each_repeat_row(hq, core_runner, editor_driver, tmp_path, target, witness):
    """A later block reads the case created in its own row, before and after first publish."""
    from dataclasses import replace

    from corehq import privileges

    from proof.editors import vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.variants.questions import _block

    group = "/data/members/nova_operations"
    nested = witness.startswith("enclosing-repeat")
    visible_question = witness == "enclosing-repeat"
    standard = "current()/../../../../member_name"
    case_ids = [f"nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:member-{i}" for i in range(2)]
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(
            state, editor_driver, "save_to_case_keyed_by_number_from_outside_its_row",
        )
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def change(root, _form):
            def binding(path):
                [found] = root.xpath("//*[local-name()='bind' and @nodeset=$path]", path=path)
                return found

            name = "/data/members/member_name"
            binding(name).set("calculate", "concat('member-', position(..))")
            [input_control] = root.xpath("//*[local-name()='input' and @ref=$path]", path=name)
            input_control.getparent().remove(input_control)
            key = binding(f"{group}/kid/case/@case_id")
            key.set("calculate", key.get("calculate").replace("/data/age", standard))
            copied_id = target.replace("../../", "../../../", 1)
            data, binds = _block("follow", "visit", "<update><saved_note/><copied_id/></update>", target, [
                ("update/saved_note", 'calculate="/data/members/member_name"' if nested
                 else 'calculate="current()/../../../../../member_name"'),
                ("update/copied_id", f'calculate="{copied_id}"'),
            ], group="/data/members/visits" if nested else group)
            [container] = root.xpath("//*[local-name()='members']/*[local-name()='nova_operations']")
            [model] = root.xpath("//*[local-name()='model']")
            instance_ns = etree.QName(container).namespace
            xforms_ns = etree.QName(model).namespace
            fields = etree.fromstring(f'<nodes xmlns="{instance_ns}" xmlns:vellum="{VELLUM[1:-1]}">{data}</nodes>'.encode())
            if nested:
                member = container.getparent()
                for node in list(container):
                    member.insert(member.index(container), node)
                member.remove(container)
                [control] = root.xpath("//*[local-name()='group' and @ref=$path]", path=group)
                body = control.getparent()
                body.remove(control)
                for node in model.xpath("./*[local-name()='bind' and starts-with(@nodeset, $path)]", path=group + "/"):
                    node.set("nodeset", node.get("nodeset").replace(group, "/data/members", 1))
                    search = node.get("calculate")
                    if search and "member_name" in search:
                        node.set("calculate", search.replace("../member_name", "member_name"))
                rows = etree.SubElement(member, f"{{{instance_ns}}}visits", attrib={"{http://openrosa.org/javarosa}template": ""})
                rows.extend(fields[:])
                controls = ''
                if visible_question:
                    etree.SubElement(rows, f"{{{instance_ns}}}visit_note")
                    controls = '<input ref="/data/members/visits/visit_note"><label>Visit note</label></input>'
                    binds += '<bind nodeset="/data/members/visits/visit_note" type="xsd:string"/>'
                content = (f'<group xmlns="{xforms_ns}" xmlns:jr="http://openrosa.org/javarosa"><label>Visits</label>'
                           '<repeat nodeset="/data/members/visits" jr:count="/data/household_size" jr:noAddRemove="true()">'
                           f'{controls}</repeat></group>')
                body.append(etree.fromstring(content.encode()))
            else:
                container.extend(fields[:])
            model.extend(etree.fromstring(f'<nodes xmlns="{xforms_ns}" xmlns:xsd="http://www.w3.org/2001/XMLSchema">{binds}</nodes>'.encode())[:])

        ops.set_form_source(author, app_id, 0, 0, change, what="write to the case created in each repeat row")

        def check(stage, title):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            current = operations.held_app(state, app_id).get_module(0).get_form(0)
            assert (current.unique_id, current.xmlns, current.name["en"]) == (form.unique_id, form.xmlns, title)
            built = compare.build(state, app_id, record)
            assert not built.errors, [check.response for check in built.form_validations]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as app:
                assert app["admitted"], app["problems"]
                run = _survey_run(core_runner, app["app"], current, {
                    "/data/full_name": "Case ID witness", "/data/household_size": "2", "/data/age": "30",
                })
            assert run["end"] == "submitted", run.get("refusal")
            raw, _ = unmarked_submission(run)
            from collections import Counter

            effects = {}
            writes_per_case = Counter()
            for block in etree.fromstring(raw).iter(f"{CASE}case"):
                if block.find(f"{CASE}update/{CASE}saved_note") is not None:
                    case_id = block.get("case_id")
                    assert block.findtext(f"{CASE}update/{CASE}copied_id") == case_id
                    effects[case_id] = block.findtext(f"{CASE}update/{CASE}saved_note")
                    writes_per_case[case_id] += 1
            assert writes_per_case == {case_id: 2 if nested else 1 for case_id in case_ids}
            assert effects == dict(zip(case_ids, ["member-0", "member-1"], strict=True)), effects
            applied = operations.process_case_blocks(state, raw)
            assert applied.refusal is None, applied.refusal
            assert {case_id: applied.touched[case_id].case.case_json["saved_note"] for case_id in case_ids} == effects
            assert [applied.touched[case_id].case.case_json["copied_id"] for case_id in case_ids] == case_ids
            write_evidence(f"repeat-earlier-case-{witness}-{stage}", {
                "form": saved.stored_source, "submission": raw.decode(), "cases": effects,
            })

        check("source", form.name["en"])
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "repeat-case-links@example.invalid", edit_locations=True)
            reads = retain.app_reads(author, app_id, credential)
            project_data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(reads, project_data, media, BASE, claims="full")
        write_evidence(f"repeat-earlier-case-{witness}-hq-source", source)
        request = {"id": f"repeat-earlier-case-{witness}", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [read] = retain.run_bundle([request])
        assert read["kind"] == "read", read.get("findings")
        doc = read["held"][0]["found"]
        form_uuid = doc["formOrder"][doc["moduleOrder"][0]][0]
        case_ops = doc["forms"][form_uuid]["caseOperations"]
        producer = next(op for op in case_ops if op["action"] == "create" and op["caseType"] == "visit")
        follow = next(op for op in case_ops if any(write["property"] == "saved_note" for write in op.get("writes", [])))
        assert follow["target"] == {"kind": "op", "opUuid": producer["uuid"]}
        assert (follow["forEach"] != producer["forEach"]) == nested
        copied = next(row for row in follow["writes"] if row["property"] == "copied_id")
        assert copied["value"] == {"kind": "id-of", "opUuid": producer["uuid"]}
        title = "Review household visits"
        [publication] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": state.domain,
            "mutations": [{"kind": "renameForm", "uuid": form_uuid, "newId": title}],
        }}])
        assert publication["kind"] == "read", publication.get("findings")
        application = publication["application"]
        result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        check("reopened", title)


@pytest.mark.parametrize(("conditional_retype", "selected_type", "menu_state", "create_id"), [
    pytest.param(False, "case", "kept", None, id="two-notes"),
    pytest.param(True, "case", "kept", None, id="optional-retype"),
    pytest.param(True, "household", "kept", None, id="optional-retype-secondary-case-type"),
    pytest.param(True, "household", "kept-origins", None, id="retype-retains-properties-from-both-menu-types"),
    pytest.param(True, "household", "kept", "fresh", id="secondary-case-type-with-selected-link"),
    pytest.param(True, "household", "kept", "fixed", id="selected-link-with-colliding-fixed-id"),
    pytest.param(True, "household", "renamed", None, id="optional-retype-renamed-type-menu"),
    pytest.param(True, "household", "mixed", None, id="mixed-types-settings-lose-unlisted-type"),
    pytest.param(True, "household", "mixed-flag-off", None, id="mixed-types-settings-keep-unlisted-with-flag-off"),
    pytest.param(True, "household", "mixed-offered", None, id="mixed-types-settings-drop-unlisted-beside-visible-additional"),
])
def test_save_to_case_uses_full_paths_for_blocks_with_the_same_name(
    hq, core_runner, editor_driver, tmp_path, conditional_retype, selected_type, menu_state, create_id,
):
    from contextlib import ExitStack
    from dataclasses import replace
    from urllib.parse import parse_qsl

    from corehq import privileges
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.editors import pages, vellum
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits, flags
    from proof.matrix import retain
    from proof.matrix.bases import _pages
    from proof.matrix.bases.new_app import BASE as CASE_LIST, registration_source
    from proof.matrix.variants.questions import MENU_CASE, _block

    witness = (
        "scoped-optional-retype-and-later-note"
        if conditional_retype else "same-case-block-name-in-two-groups"
    )
    if selected_type != "case":
        witness += f"-{selected_type}"
    if menu_state != "kept":
        witness += f"-{menu_state}-menu"
    if create_id is not None:
        witness += f"-{create_id}-link"
    linked_id = "retained-selected-link"
    multiple_origins = menu_state == "kept-origins"
    configuration = replace(
        CASE_LIST.configuration, privileges={"VELLUM_SAVE_TO_CASE", "CLOUDCARE"},
        flags={"CASE_SEARCH_ADVANCED"} if selected_type != "case" else set(),
    )
    with hq_check(configuration) as (state, record), ExitStack() as source_flags:
        author = Authoring(state, {}, CASE_LIST.id, editor_driver, state.operation)
        app_id = CASE_LIST.build(author)
        if selected_type != "case":
            _pages.new_case_module(author, app_id, name="Households", case_type=selected_type)
            for position in (0, 1):
                ops.upload_form_source(author, app_id, 1, position, registration_source, f"secondary-{position}")
            _pages.save_case_actions(author, app_id, 1, 0, name_path="/data/full_name")
            if menu_state in {"mixed-flag-off", "mixed-offered"}:
                _pages.new_case_module(author, app_id, name="Facilities", case_type="facility")
                for position in (0, 1):
                    ops.upload_form_source(author, app_id, 2, position, registration_source, f"facility-{position}")
                _pages.save_case_actions(author, app_id, 2, 0, name_path="/data/full_name")
            requested = {
                "mixed": ["case", selected_type],
                "mixed-flag-off": ["facility", selected_type],
                "mixed-offered": ["facility", selected_type],
            }.get(menu_state, [selected_type])
            _pages.save_module_attributes(author, app_id, 0, [
                ("additional_case_types", one) for one in requested
            ], "second case type")
            if menu_state not in {"kept", "kept-origins"}:
                _pages.save_module_attributes(author, app_id, 1, [
                    ("case_type", "historic_household"),
                ], "rename the secondary type menu")
            menu_id = operations.held_app(state, app_id).get_module(0).unique_id
            before = list(operations.held_app(state, app_id).get_module(0).search_config.additional_case_types)
            if menu_state == "mixed-flag-off":
                source_flags.enter_context(flags(replace(configuration, flags=set()), record))
            saved = pages.fresh_section_save(editor_driver, state, pages.MODULE_SETTINGS, app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            sent = [value for key, value in parse_qsl(saved.save.body.decode())
                    if key == "additional_case_types"]
            held = operations.held_app(state, app_id).get_module(0).search_config.additional_case_types
            expected = {
                "kept": ([selected_type], [selected_type]),
                "kept-origins": ([selected_type], [selected_type]),
                "renamed": ([], [selected_type]),
                "mixed": (["case"], ["case"]),
                "mixed-flag-off": ([], before),
                "mixed-offered": (["facility"], ["facility"]),
            }
            assert (sent, held) == expected[menu_state], (sent, held)
            write_evidence(f"{witness}-settings-save", {"requested": requested, "sent": sent, "held": held})
            if menu_state in {"mixed", "mixed-offered"}:
                return

        if multiple_origins:
            def source_registration(name, kind):
                source = XFormBuilder(name)
                source.new_question("full_name", "Name", "string")
                source.new_question("value", "Saved value", kind)
                return source.tostring(xml_declaration=True).decode()

            for index, property_name, kind in ((0, "quantity", "int"), (1, "classification", "string")):
                ops.upload_form_source(
                    author, app_id, index, 0,
                    lambda name: source_registration(name, kind), f"register-{property_name}",
                )
                _pages.save_case_actions(author, app_id, index, 0, updates={property_name: "/data/value"})
                pinned = operations.held_app(state, app_id).get_module(index).get_form(0)
                saved = vellum.fresh_open_and_save(editor_driver, state, app_id, pinned.unique_id)
                assert saved.loaded and saved.saved and not saved.page_errors, saved

        def authored_form(name):
            source = XFormBuilder(name)
            if conditional_retype:
                source.new_question("decision", "Change the case type?", "string")
            for group_name in ("arrival", "departure"):
                group = source.new_group(group_name, group_name.title())
                group.new_question("note", "Add a note", "string")
            return source.tostring(xml_declaration=True).decode("utf-8")

        ops.upload_form_source(author, app_id, 0, 1, authored_form, witness)

        def add_case_changes(source, _form):
            [model] = source.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance']/*")
            xf = "{" + etree.QName(model).namespace + "}"
            model.insert(1, etree.Element(f"{xf}instance", src="jr://instance/session", id="commcaresession"))
            if conditional_retype:
                group = model.xpath("./*[local-name()='bind'][@nodeset='/data/arrival']")
                assert len(group) <= 1
                if not group:
                    group = [etree.SubElement(model, f"{xf}bind", nodeset="/data/arrival")]
                group[0].set("relevant", "/data/decision = 'yes'")
            for group_name in ("arrival", "departure"):
                prop = f"{group_name}_note"
                path = f"/data/{group_name}"
                retype = conditional_retype and group_name == "arrival"
                editor_label = "visit" if conditional_retype and group_name == "departure" else "case"
                leaves = f"<{prop}/>" + ("<case_type/>" if retype else "")
                updates = [(f"update/{prop}", f'calculate="{path}/note"')]
                if retype:
                    updates.append(("update/case_type", 'calculate="&apos;visit&apos;"'))
                content, binds = _block(
                    "save_note", editor_label, f"<update>{leaves}</update>", MENU_CASE,
                    updates, group=path,
                )
                wrapper = f'<nodes xmlns="{etree.QName(data).namespace}" xmlns:vellum="{VELLUM[1:-1]}">{content}</nodes>'
                data.find(f"{{*}}{group_name}").extend(etree.fromstring(wrapper.encode())[:])
                models = f'<nodes xmlns="{etree.QName(model).namespace}">{binds}</nodes>'
                model.extend(etree.fromstring(models.encode())[:])
            if create_id is not None:
                runtime_id = "uuid()" if create_id == "fresh" else f"'{linked_id}'"
                content, bindings = _block(
                    "save_link", "case",
                    "<create><case_type/><case_name/><owner_id/></create>"
                    '<index><selected case_type="case" relationship="child"/></index>',
                    runtime_id, [
                        ("create/case_type", 'calculate="&apos;case&apos;"'),
                        ("create/case_name", 'calculate="&apos;Linked record&apos;"'),
                        ("create/owner_id", 'calculate="/data/meta/userID"'),
                        ("index/selected", f'calculate="{MENU_CASE}"'),
                    ], group="/data",
                )
                data.extend(etree.fromstring(
                    f'<nodes xmlns="{etree.QName(data).namespace}" xmlns:vellum="{VELLUM[1:-1]}">{content}</nodes>'.encode(),
                )[:])
                binds = etree.fromstring(f'<nodes xmlns="{xf[1:-1]}">{bindings}</nodes>'.encode())
                path = "/data/save_link/case/@case_id"
                assert binds[-1].get("nodeset") == path
                model.extend(binds[:-1])
                etree.SubElement(model, f"{xf}setvalue", {
                    "ref": path, "value": runtime_id, "event": "jr:instance-first-load",
                })

        ops.set_form_source(author, app_id, 0, 1, add_case_changes, what=witness)
        form = operations.held_app(state, app_id).get_module(0).get_form(1)
        form_id, xmlns = form.unique_id, form.xmlns
        selected = linked_id if create_id == "fixed" else "scoped-notes"
        expected = {"arrival_note": "Checked in", "departure_note": "On the way home"}

        def open_and_save():
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            xml = etree.fromstring(saved.stored_source.encode())
            blocks = xml.xpath("//*[local-name()='save_note']")
            assert [etree.QName(block.getparent()).localname for block in blocks] == ["arrival", "departure"]
            return saved.stored_source

        def worker(stage, source_type, decision=None):
            answers = {f"/data/{group}/note": expected[f"{group}_note"] for group in ("arrival", "departure")}
            observed = dict(expected)
            saved_leaf = {"quantity": "007"} if source_type == "case" else {"classification": "blue"}
            initial = _case(selected, _create(source_type, "Earlier name").replace("u-1", "test_uuid")
                            + ("<update>" + "".join(f"<{k}>{v}</{k}>" for k, v in saved_leaf.items()) + "</update>"
                               if multiple_origins else ""))
            restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
            restore.append(etree.fromstring(initial.encode()))
            if multiple_origins:
                observed.update(saved_leaf)
            if decision is not None:
                answers["/data/decision"] = decision
                if decision == "no":
                    del answers["/data/arrival/note"]
                    del observed["arrival_note"]
            expected_type = "visit" if decision == "yes" else source_type
            current = operations.held_app(state, app_id).get_form(form_id)
            assert current.xmlns == xmlns
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(
                    core_runner, application["app"], current,
                    answers,
                    restore=etree.tostring(restore),
                )
            if create_id == "fixed":
                write_evidence(f"{witness}-{stage}-run", run)
                assert run["end"] == "submission-refused", run
                assert form_step(run)["processing"]["message"] == f"Case {selected} cannot index itself"
                payload, _ = unmarked_submission(run)
                before = operations.process_case_blocks(state, _submission(initial))
                received = operations.process_case_blocks(state, payload, cases=[before.touched[selected].case])
                write_evidence(f"{witness}-{stage}-effect", {
                    "device_refusal": form_step(run)["processing"]["message"],
                    "received_type": received.touched[selected].case.type if selected in received.touched else None,
                    "server_refusal": repr(received.refusal),
                })
                return
            assert run["end"] == "submitted", run
            payload, tokens = unmarked_submission(run)
            before = operations.process_case_blocks(state, _submission(initial))
            assert before.refusal is None
            after = operations.process_case_blocks(state, payload, cases=[before.touched[selected].case])
            assert after.refusal is None
            server = after.touched[selected].case
            [device] = etree.fromstring(form_step(run)["caseDb"].encode()).xpath(
                "case[@case_id=$case_id]", case_id=selected,
            )
            assert {key: server.case_json[key] for key in observed} == observed
            assert {key: device.findtext(key) for key in observed} == observed
            assert server.type == device.get("case_type") == expected_type
            if decision == "no":
                assert "arrival_note" not in server.case_json
                assert device.find("arrival_note") is None
            if create_id == "fresh":
                [created_id] = [case_id for case_id in after.touched if case_id != selected]
                [edge] = after.touched[created_id].case.indices
                assert (edge.referenced_id, edge.referenced_type) == (selected, "case")
                device_id = next((token for token, value in tokens.items() if value == created_id), created_id)
                [device_link] = etree.fromstring(form_step(run)["caseDb"].encode()).xpath(
                    "case[@case_id=$case_id]/index/selected", case_id=device_id,
                )
                assert (device_link.text, device_link.get("case_type")) == (selected, "case")
            write_evidence(f"{witness}-{stage}", {"caseId": selected, "type": expected_type, "properties": observed})

        def exercise(stages):
            for origin in (("case", selected_type) if multiple_origins else (selected_type,)):
                prefix = f"{stages}-{origin}" if multiple_origins else stages
                for decision in (("no", "yes") if conditional_retype else (None,)):
                    stage = prefix if decision is None else f"{prefix}-{decision}"
                    worker(stage, origin, decision)

        open_and_save()
        exercise("hq-source")
        if create_id == "fixed":
            return
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "scoped-notes@example.invalid", edit_locations=True)
            captured = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(captured, project, media, CASE_LIST, claims="full")
        write_evidence(f"{witness}-reader-source", source)
        [reading] = retain.run_bundle([{
            "id": witness, "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert reading["kind"] == "read", reading.get("findings")
        if multiple_origins:
            [visit] = [case for case in reading["held"][0]["found"]["caseTypes"] if case["name"] == "visit"]
            types = {prop["name"]: prop.get("data_type") for prop in visit["properties"]}
            assert types["quantity"] == "int" and types["classification"] == "text", types
        if create_id == "fresh":
            [link] = [link for form in reading["held"][0]["found"]["forms"].values()
                      for change in form.get("caseOperations", []) for link in change.get("links", [])]
            assert link["targetType"] == "case"
            assert link["target"] == {"kind": "session"} and link["keepTargetId"] is True
        fields = reading["held"][0]["found"]["fields"]
        arrival = next(uuid for uuid, question in fields.items() if question["id"] == "arrival")
        renamed = "Arrival and check-in"
        [edited] = retain.run_bundle([{
            "id": f"{witness}-edited", "mode": "first-read", "input": source,
            "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                "kind": "updateField", "uuid": arrival, "targetKind": "group",
                "patch": {"label": {"parts": [{"kind": "text", "text": renamed}]}},
            }]},
        }])
        assert edited["kind"] == "read", edited
        application = edited["application"]
        with author.step("republish-scoped-notes"):
            result = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200 and result.response["success"], result
        assert renamed in open_and_save()
        if menu_state == "mixed-flag-off":
            reopened = pages.fresh_section_save(editor_driver, state, pages.MODULE_SETTINGS, app_id, menu_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
            held = operations.held_app(state, app_id).get_module(0).search_config.additional_case_types
            assert sorted(held) == sorted(requested)
        exercise("nova-reopened")


@pytest.mark.parametrize("linked", [True, False], ids=["linked", "independent"])
def test_basic_editor_index_name_reaches_the_build_only_if_it_has_a_parent(
    hq, core_runner, editor_driver, tmp_path, linked,
):
    import json
    from pathlib import Path

    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.hq import EditorRunFailed
    from proof.hq.configuration import Configuration
    from proof.hq.conftest import nova_shaped_upload

    from corehq import privileges
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain

    invalid = "invalid/child"
    fixture = Path(__file__).resolve().parents[1] / "hq-reads" / "targeted-migration-extension-children" / "app-source.json"
    response = json.loads(fixture.read_text())
    raw = response["body"]
    source = json.loads(raw) if isinstance(raw, str) else raw
    form = source["modules"][0]["forms"][0]
    actions = form["actions"]
    actions["open_case"]["name_update"]["question_path"] = "/data/patient_name"
    if not linked:
        actions["open_case"]["condition"]["type"] = "never"
        actions["update_case"]["condition"]["type"] = "never"
    _, child = actions["subcases"]
    child["name_update"]["question_path"] = "/data/contact_name"
    child["reference_id"] = invalid
    actions["subcases"] = [child]
    xml = XFormBuilder("Register")
    for name in ("patient_name", "contact_name"):
        xml.new_question(name, name.replace("_", " ").capitalize(), "string")
    authored = xml.tostring(xml_declaration=True)
    form["xmlns"] = xml.xmlns
    form.get("case_references_data", {}).pop("save", None)
    source["_attachments"][f"{form['unique_id']}.xml"] = authored.decode()

    with hq_check(Configuration(privileges={"CHILD_CASES"})) as (state, record):
        with state.operation("retain-basic-subcase-reference", b"basic-subcase-reference"):
            response = operations.apply_upload(state, nova_shaped_upload(source, source["name"]))
        assert response.status == 201 and response.response["success"], response
        app_id = response.response["app_id"]
        actual = operations.held_app(state, app_id)
        form_id = actual.get_module(0).get_form(0).unique_id
        current = operations.held_app(state, app_id).get_form(form_id)
        [kept] = current.actions.subcases
        assert kept.reference_id == invalid and current.requires == "none"
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            credential = operations.seed_api_user(state, "basic-connection-check@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        reader_source = retain.reading_input(answers, project, media, BASE, claims="full")
        [read] = retain.run_bundle([{"id": f"basic-connection-{linked}", "mode": "first-read", "input": reader_source}])
        expected = ("subcases-reference-id-invalid-xml-name" if linked
                    else "form-requires-none-with-child-cases-but-no-open")
        assert read["kind"] == "account" and f"forms-and-case-writes/{expected}" in {
            finding["code"] for finding in read["findings"]
        }, read
        if linked:
            with pytest.raises(ValueError, match="Invalid tag name") as problem:
                compare.build(state, app_id, record)
            with pytest.raises(EditorRunFailed, match="Invalid tag name"):
                pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form_id)
            write_evidence("basic-index-invalid-tag", {"saved": invalid, "build": str(problem.value)})
            return

        assert not current.actions.open_case.condition.is_active()
        built = compare.build(state, app_id, record)
        assert not built.errors, built.errors
        with admitted(core_runner, arrange(built.files, tmp_path)) as application:
            assert application["admitted"], application["problems"]
            run = _survey_run(core_runner, application["app"], current, {
                "/data/patient_name": "Untouched answer",
                "/data/contact_name": "Independent contact",
            })
        assert run["end"] == "submitted", run
        payload, _ = unmarked_submission(run)
        tree = etree.fromstring(payload)
        [created] = [node for node in tree.iter(f"{CASE}case") if node.find(f"{CASE}create") is not None]
        assert created.findtext(f"{CASE}create/{CASE}case_name") == "Independent contact"
        assert created.find(f"{CASE}index") is None
        submitted = operations.process_case_blocks(state, payload)
        assert submitted.refusal is None
        [case] = list(submitted.touched.values())
        assert case.case.name == "Independent contact" and case.case.indices == []
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        edited = operations.held_app(state, app_id).get_form(form_id)
        assert edited.requires == "case"
        [kept] = edited.actions.subcases
        assert kept.reference_id == invalid
        with pytest.raises(ValueError, match="Invalid tag name") as problem:
            compare.build(state, app_id, record)
        write_evidence("basic-index-unused-without-parent", {
            "saved": invalid, "caseId": case.case.case_id, "requiresBefore": current.requires,
            "requiresAfter": edited.requires, "buildAfter": str(problem.value),
        })


@pytest.mark.parametrize("mode", ["conflicting", "equal", "separate"])
def test_case_name_written_before_a_repeat_create_depends_on_native_order(
    hq, core_runner, editor_driver, tmp_path, mode,
):
    """Case creation and an earlier name change can differ for an existing shared key."""
    from dataclasses import replace
    from proof.editors import vellum
    from proof.matrix.variants.questions import _keyed_case_name_before_repeat

    create_name = "Repeat name"
    update_name = create_name if mode == "equal" else "Root name"
    keyed = f"nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:{create_name}"
    root_id = "existing-other-visit" if mode == "separate" else keyed
    existing = [keyed, root_id] if root_id != keyed else [keyed]
    initial_xml = [_case(case_id, _create("visit", "Before the form")) for case_id in existing]
    restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
    restore.extend(etree.fromstring(raw.encode()) for raw in initial_xml)
    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        variant = ("save_to_case_keyed_beside_root_close" if mode == "equal"
                   else "save_to_case_keyed_beside_root_rename")
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        if mode == "equal":
            author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
            _keyed_case_name_before_repeat(author, app_id, update_name)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                form = _republish_with_question_edit(state, editor_driver, app_id, form, f"keyed-name-{mode}")
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], form, {
                    "/data/full_name": root_id, "/data/weight": "2.5",
                    "/data/household_size": "1", "/data/members/member_name": create_name,
                }, restore=etree.tostring(restore))
            assert run["end"] == "submitted", run
            payload, _ = unmarked_submission(run)
            blocks = list(etree.fromstring(payload).iter(f"{CASE}case"))
            assert [block.get("case_id") for block in blocks] == [root_id, keyed, keyed]
            assert blocks[0].findtext(f"{CASE}update/{CASE}case_name") == update_name
            assert blocks[1].findtext(f"{CASE}create/{CASE}case_name") == create_name
            initial = operations.process_case_blocks(state, _submission(*initial_xml))
            assert initial.refusal is None, initial.refusal
            updated = operations.process_case_blocks(state, payload, cases=[r.case for r in initial.touched.values()])
            assert updated.refusal is None, updated.refusal
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            local = {case_id: device.xpath("string(case[@case_id=$id]/case_name)", id=case_id) for case_id in existing}
            remote = {case_id: updated.touched[case_id].case.name for case_id in existing}
            expected = {keyed: create_name, root_id: update_name} if mode == "separate" else {keyed: update_name}
            assert remote == expected
            assert local == ({keyed: create_name} if mode == "conflicting" else expected)
            write_evidence(f"case-name-before-keyed-create-{stage}", {
                "mode": mode, "deviceNames": local, "hqNames": remote,
            })


@pytest.mark.parametrize("variation", ["required-leaf", "conditional-ready-id", "edited-guard-type"])
def test_vellum_case_blocks_keep_only_their_supported_editor_attributes(
    hq, core_runner, editor_driver, tmp_path, variation,
):
    from dataclasses import replace
    from proof.editors import vellum

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, "save_to_case_open_condition")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)

        def edit(root, _form):
            if variation == "conditional-ready-id":
                [setvalue] = root.xpath("//*[local-name()='setvalue' and contains(@ref, 'make_household/case/@case_id')]")
                setvalue.set("if", "false()")
            elif variation == "required-leaf":
                [name] = root.xpath("//*[local-name()='bind' and contains(@nodeset, 'make_household/case/create/case_name')]")
                name.set("required", "true()")
            else:
                [existing] = root.xpath("//*[local-name()='bind' and contains(@nodeset, 'nova_guard_make_household_text/case/update/case_type')]")
                existing.set("calculate", "'visit'")

        def attributes(xml):
            root = etree.fromstring(xml.encode())
            (entered,) = root.xpath("//*[local-name()='bind' and contains(@nodeset, 'make_household/case/create/case_name')]")
            (identifier,) = root.xpath("//*[local-name()='setvalue' and contains(@ref, 'make_household/case/@case_id')]")
            (guard,) = root.xpath("//*[local-name()='bind' and contains(@nodeset, 'nova_guard_make_household_text/case/update/case_type')]")
            return {"required": entered.get("required"), "if": identifier.get("if"), "guard": guard.get("calculate")}

        ops.set_form_source(author, app_id, 0, 0, edit, what=variation)
        raw = operations.held_app(state, app_id).get_module(0).get_form(0)
        before = attributes(raw.source)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        reopened = operations.held_app(state, app_id).get_module(0).get_form(0)
        after = attributes(reopened.source)
        expected_type = "visit" if variation == "edited-guard-type" else "household"
        write_evidence(f"save-to-case-editor-leaves-{variation}", {
            "variation": variation, "before": before, "after": after, "raw": raw.source, "saved": reopened.source,
        })
        assert after == {"required": None, "if": None, "guard": f"'{expected_type}'"}
        if variation == "required-leaf":
            assert before["required"] == "true()"
        if variation == "conditional-ready-id":
            assert before["if"] == "false()"
        if variation == "edited-guard-type":
            assert before == after

        def observe(current, stage):
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], current, {
                    "/data/age": "30", "/data/full_name": "Native case",
                })
            assert run["end"] == "submitted", form_step(run).get("processing", run)
            submitted, generated = unmarked_submission(run)
            [create] = [node for node in etree.fromstring(submitted).iter(f"{CASE}case") if node.find(f"{CASE}create") is not None]
            case_id = create.get("case_id")
            receipt = operations.process_case_blocks(state, submitted)
            assert receipt.refusal is None, receipt.refusal
            remote = receipt.touched[case_id].case
            casedb = etree.fromstring(form_step(run)["caseDb"].encode())
            [device] = [node for node in casedb.xpath("case[@case_id]") if generated.get(node.get("case_id"), node.get("case_id")) == case_id]
            assert (remote.type, device.get("case_type")) == (expected_type, expected_type)
            assert (remote.name, device.findtext("case_name")) == ("Native case", "Native case")

        observe(reopened, "editor-source")
        if variation == "edited-guard-type":
            changed = _republish_with_question_edit(state, editor_driver, app_id, reopened, variation)
            assert attributes(changed.source) == after
            observe(changed, "nova-published-and-reopened")



def test_vellum_preserves_two_independently_saved_case_guard_types(
    hq, core_runner, editor_driver, tmp_path,
):
    from dataclasses import replace
    from proof.editors import vellum

    config = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, "save_to_case_child_link")
        author = Authoring(state, {}, BASE.id, editor_driver, state.operation)
        parent = "restored-household"
        initial = _case(parent, _create("household", "Parent household").replace("u-1", "test_uuid"))
        restore = etree.fromstring(TEMPLATE_RESTORE.read_bytes())
        restore.append(etree.fromstring(initial.encode()))

        def guard_types(root):
            return [
                (bind.get("nodeset").split("/")[-4].rsplit("_", 1)[1], bind.get("calculate"))
                for bind in root.xpath("//*[local-name()='bind' and contains(@nodeset, 'nova_guard_make_household')]")
                if bind.get("nodeset").endswith("/update/case_type")
            ]

        def edit_type(root, _form):
            [last] = root.xpath(
                "//*[local-name()='bind' and contains(@nodeset, 'nova_guard_make_household_text/case/update/case_type')]"
            )
            last.set("calculate", "'visit'")

        ops.set_form_source(author, app_id, 0, 0, edit_type, what="the text guard promotes the linked case")

        def observe(current, stage):
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, current.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            assert guard_types(etree.fromstring(saved.stored_source.encode())) == [
                ("type", "'household'"), ("text", "'visit'"),
            ]
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as application:
                assert application["admitted"], application["problems"]
                run = _survey_run(core_runner, application["app"], current, {
                    "/data/age": "30", "/data/full_name": parent,
                }, restore=etree.tostring(restore))
            assert run["end"] == "submitted", form_step(run).get("processing", run)
            submission, keys = unmarked_submission(run)
            [created, first, last] = etree.fromstring(submission).iter(f"{CASE}case")
            case_id = created.get("case_id")
            assert first.get("case_id") == last.get("case_id") == case_id
            assert [block.findtext(f"{CASE}update/{CASE}case_type") for block in (first, last)] == [
                "household", "visit",
            ]
            assert created.findtext(f"{CASE}index/{CASE}parent") == parent
            seed = operations.process_case_blocks(state, _submission(initial))
            assert seed.refusal is None
            result = operations.process_case_blocks(state, submission, cases=[seed.touched[parent].case])
            assert result.refusal is None, result.refusal
            server = result.touched[case_id].case
            assert (server.type, server.name) == ("visit", parent)
            assert [index.referenced_id for index in server.indices] == [parent]
            device = etree.fromstring(form_step(run)["caseDb"].encode())
            [recorded] = [row for row in device.xpath("case[@case_id]") if keys.get(row.get("case_id"), row.get("case_id")) == case_id]
            assert (recorded.get("case_type"), recorded.findtext("case_name")) == ("visit", parent)
            assert recorded.findtext("index/parent") == parent
            write_evidence(f"two-saved-case-guard-types-{stage}", {
                "worker": form_step(run), "editor": saved.stored_source, "hqType": server.type,
            })

        observe(form, "hq-source")
        changed = _republish_with_question_edit(state, editor_driver, app_id, form, "two-saved-case-guard-types")
        observe(changed, "nova-reopened")
