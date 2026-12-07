"""Stock Case Management and signed worker forms over the retained mixed writers."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.formplayer import apps, hq as formplayer
from proof.formplayer.walk import questions, screen_kind
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.author import READER
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe import casedata, publish

BASE = "hq-case-management"
HOUSEHOLD = "mixed-members"
CASE_NS = "{http://commcarehq.org/case/transaction/v2}"


def _prepare(state, document):
    with state.operation("mixed-members:source", BASE.encode()):
        app_id, refusal, _ = publish.create_authored(state, document)
        assert refusal is None
    authoring = Authoring(state, {}, base=BASE, operation=state.operation)
    _pages.delete_form(authoring, app_id, 0, 3)
    _pages.turn_web_apps_on(authoring, app_id)
    # The Basic Case Management page retains, but does not offer an author a
    # control to add, a historical case preload. The retained variant has it.
    preload = {"/data/village_seen": "village", "/data/members": "members"}
    ops.set_json(authoring, app_id, "/modules/0/forms/1/actions/case_preload/preload", preload)
    _pages.save_case_management(authoring, app_id, 0, 1)
    _pages.save_case_management(
        authoring, app_id, 0, 2,
        diff={"update_case": {"add": {"members": [{"question_path": "/data/visit_note", "update_mode": "always"}]}}},
    )
    numeric, text = operations.held_app(state, app_id).get_module(0).forms[1:3]
    assert dict(numeric.actions.case_preload.preload) == preload
    assert numeric.actions.update_case.update["members"].question_path == "/data/members"
    assert numeric.actions.update_case.update["members"].update_mode == "edit"
    assert text.actions.update_case.update["members"].question_path == "/data/visit_note"
    return app_id


def _database(document):
    seed = casedata.document_case_database(document)
    row = next(case for case in seed.cases if case.case_type == "household")
    return replace(seed, cases=(replace(row, case_id=HOUSEHOLD, properties=(("members", "3"), ("village", "west"))),))


def _open(web, name):
    screen = web.navigate(["0"])
    if screen_kind(screen) == "entities":
        screen = web.navigate([*map(str, screen["selections"]), HOUSEHOLD])
    assert screen_kind(screen) == "commands", screen
    ordinal = next(i for i, command in enumerate(screen["commands"]) if command["displayText"] == name)
    screen = web.navigate([*map(str, screen["selections"]), str(ordinal)])
    if screen_kind(screen) == "entities":
        assert [row["id"] for row in screen["entities"]] == [HOUSEHOLD], screen
        screen = web.navigate([*map(str, screen["selections"]), HOUSEHOLD])
    return screen


def _fields(screen):
    assert screen_kind(screen) == "form" and HOUSEHOLD in screen["selections"], screen
    return {q["binding"]: q for q in questions(screen["tree"])}


def _submit(served, web, screen, answers, writes_expected, stored_expected):
    from corehq.form_processor.models import CommCareCase

    sent = len(served.hq.submissions)
    reply = web.submit(screen["session_id"], answers)
    assert reply["status"] == "success", reply
    submission, = served.hq.submissions[sent:]
    root = etree.fromstring(submission.instance)
    writes = [
        item.text for node in root.iter(f"{CASE_NS}case") if node.get("case_id") == HOUSEHOLD
        for item in node.findall(f"{CASE_NS}update/{CASE_NS}members")
    ]
    assert writes == writes_expected, etree.tostring(root)
    case = CommCareCase.objects.get_case(HOUSEHOLD, served.domain)
    assert case.get_case_property("members") == stored_expected
    return writes


def _edit_the_imported_number(state, app_id, editor_driver, evidence):
    from corehq import privileges

    from proof.editors import pages

    author = Authoring(state, {}, base=BASE, operation=state.operation, driver=editor_driver)
    with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        with author.step("seed-round-trip-reader"):
            credential = operations.seed_api_user(state, READER, edit_locations=True)

    def read_source():
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            captured = retain.app_reads(author, app_id, credential)
            project_data, media = retain.project_data_reads(author, app_id, credential)
        return retain.reading_input(captured, project_data, media, registry.base(BASE), claims="full")

    source = read_source()
    evidence("mixed-members-hq-source", source)
    reading = {
        "id": "mixed-members-read",
        "mode": "first-read",
        "input": source,
        "holds": [{"key": "app", "pointer": "", "value": None}],
    }
    [read] = retain.run_bundle([reading])
    assert read["kind"] == "read", read.get("findings")
    doc = read["held"][0]["found"]
    [number] = [uuid for uuid, field in doc["fields"].items() if field["id"] == "members" and field["kind"] == "int"]
    update = "People in this household"
    [published] = retain.run_bundle([{
        **reading,
        "id": "mixed-members-nova-edit",
        "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
            "kind": "updateField", "uuid": number, "targetKind": "int",
            "patch": {"label": {"parts": [{"kind": "text", "text": update}]}},
        }]},
    }])
    assert published["kind"] == "read", published.get("findings")
    app = published["application"]

    def identities():
        return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                for menu in operations.held_app(state, app_id).modules]

    before = identities()
    original_order = list(operations.held_app(state, app_id).get_module(0).get_form(1).actions.case_preload.preload)
    assert original_order == ["/data/village_seen", "/data/members"], original_order
    with author.step("mixed-members-nova-upload"):
        reply = operations.apply_upload(state, nova_shaped_upload(app, app["name"], app_id=app_id))
    assert reply.status == 200 and reply.response["success"], reply
    after_order = list(operations.held_app(state, app_id).get_module(0).get_form(1).actions.case_preload.preload)
    assert after_order == original_order, after_order
    evidence("mixed-members-opening-order", {"hq": original_order, "republished": after_order})
    numeric = before[0][1][1][0]
    opened = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, numeric)
    assert opened.save and opened.save.status == 200 and not opened.refused, opened
    assert update in ops.builder_save(author, app_id, 0, 1).stored_source
    assert identities() == before
    return (author, reading, read_source, update)


def _review_later_hq_edit(author, app_id, reading, read_source, evidence):
    [published] = retain.run_bundle([{**reading, "id": "mixed-members-published", "input": read_source()}])
    assert published["kind"] == "read", published.get("findings")
    baseline = {
        key: value for key, value in published["held"][0]["found"].items()
        if key not in {"fieldParent", "refIndex"}
    }
    label = "Count household members"
    saved = ops.builder_save(author, app_id, 0, 1, edit={
        "path": "/data/members", "label": label, "way": "builder-model",
    })
    assert label in saved.stored_source
    [read] = retain.run_bundle([{
        **reading, "id": "mixed-members-later-hq-edit", "input": read_source(),
        "expected": baseline, "reviewChanges": True,
    }])
    assert read["kind"] == "read", read.get("findings")
    review = read["review"]
    assert review["kind"] == "changes", review
    [field] = [field for field in review["target"]["fields"].values()
               if field["id"] == "members" and field["kind"] == "int"]
    assert field["label"]["parts"] == [{"kind": "text", "text": label}], field
    evidence("mixed-members-hq-edit", {"label": label})



@pytest.mark.parametrize("through_nova", [False, True], ids=["hq-source", "same-app-nova-edit"])
def test_case_management_preserves_mixed_writers_and_reopens_the_number(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence, through_nova,
):
    document = formplayer_documents[BASE]
    config = document.exports["minimum"].configuration.hq()
    config = replace(config, privileges=config.privileges | {"CLOUDCARE"})
    observed = {}
    with hq_check(config) as (state, _):
        app_id = _prepare(state, document)
        edited = _edit_the_imported_number(state, app_id, editor_driver, evidence) if through_nova else None
        with formplayer.serve(state, None, app_id, runner=formplayer_runner, database=_database(document)) as served:
            with served.run("number-write"):
                web = apps.web(formplayer_runner, served)
                screen = _open(web, "Followup Form")
                fields = _fields(screen)
                assert fields["/data/members"]["datatype"] == "int", fields
                if edited is not None:
                    assert fields["/data/members"]["caption"] == edited[3], fields["/data/members"]
                observed["originalStartingAnswer"] = fields["/data/members"].get("answer")
                observed["numberWrite"] = _submit(
                    served, web, screen, {fields["/data/members"]["ix"]: "8"}, ["8"], "8",
                )
                reopened = _open(apps.web(formplayer_runner, served), "Followup Form")
                assert _fields(reopened)["/data/members"]["answer"] == 8
            for value in ("7", "007", "7.5", "several"):
                with served.run(f"text-write-{value}"):
                    web = apps.web(formplayer_runner, served)
                    screen = _open(web, "Followup")
                    fields = _fields(screen)
                    visited = fields["/data/visited"]
                    choices = [text.lower() for text in visited["choices"]]
                    _submit(served, web, screen, {
                        visited["ix"]: str(choices.index("yes") + 1),
                        fields["/data/visit_note"]["ix"]: value,
                        fields["/data/new_member"]["ix"]: "New member",
                        fields["/data/member_left"]["ix"]: "2",
                    }, [value], value)
                    # Reopen from a fresh restore after HQ commits the text.
                    web = apps.web(formplayer_runner, served)
                    next_screen = _open(web, "Followup Form")
                    if value in ("7", "007"):
                        question = _fields(next_screen)["/data/members"]
                        assert question["datatype"] == "int" and question["answer"] == 7, question
                        observed[value] = {"answer": question["answer"]}
                        if value == "007":
                            # The typed question shows 7, but the numeric comparison in
                            # the only-if-changed write must leave the stored 007 alone.
                            observed[value]["unchangedWrites"] = _submit(served, web, next_screen, {}, [], value)
                    else:
                        assert screen_kind(next_screen) == "notification" and next_screen.get("status") == "error", next_screen
                        fault = next_screen["exception"]
                        assert "members" in fault and f"Invalid cast of data [{value}] to type Integer" in fault, fault
                        observed[value] = {"openingError": fault}
        if edited is not None:
            author, reading, read_source, _ = edited
            _review_later_hq_edit(author, app_id, reading, read_source, evidence)
    assert observed["originalStartingAnswer"] == 3, observed
    evidence("mixed-members", observed)


@pytest.mark.parametrize(
    "starting", ["case-property", "decimal-formula"],
)
def test_vellum_integer_defaults_cast_the_actual_value_and_keep_the_saved_case(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence, starting,
):
    from proof.editors import vellum
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq.configuration import Configuration
    from proof.matrix.bases.hq_case_management import _source

    document = formplayer_documents[BASE]
    with hq_check(Configuration(privileges={"CLOUDCARE"}, flags={"SAVE_ONLY_EDITED_FORM_FIELDS"})) as (state, _):
        base = registry.base("hq-new-app")
        author = Authoring(state, {}, base=base.id, operation=state.operation, driver=editor_driver)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Household counts")
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_case_module(author, app_id, name="Households", case_type="household")
        _pages.new_form(author, app_id, 0, case_action="update")
        for pos, question, updates in [
            (0, ("name", "Name", "string"), {"name_path": "/data/name"}),
            (1, ("members", "Members", "int"), {"updates": {"members": "/data/members"}}),
            (2, ("members", "Revised measurement", "decimal"), {"updates": {"members": "/data/members"}}),
        ]:
            ops.upload_form_source(author, app_id, 0, pos, _source(question), f"integer-default-cast-{pos}")
            _pages.save_case_actions(author, app_id, 0, pos, **updates)
        _pages.save_case_management(
            author, app_id, 0, 1,
            diff={"update_case": {"add": {"members": [{"question_path": "/data/members", "update_mode": "edit"}]}}},
        )
        def vellum_decimal(root, _form):
            [bind] = root.xpath("//*[local-name()='bind' and @nodeset='/data/members']")
            assert bind.get("type") == "xsd:decimal"
            bind.set("type", "xsd:double")

        ops.set_form_source(author, app_id, 0, 2, vellum_decimal, what="Vellum decimal question bind")
        decimal_form = operations.held_app(state, app_id).get_module(0).get_form(2)
        decimal_saved = vellum.fresh_open_and_save(editor_driver, state, app_id, decimal_form.unique_id)
        assert decimal_saved.loaded and decimal_saved.saved and not decimal_saved.page_errors, decimal_saved
        [decimal_bind] = etree.fromstring(decimal_saved.stored_source.encode()).xpath(
            "//*[local-name()='bind' and @nodeset='/data/members']",
        )
        assert decimal_bind.get("type") == "xsd:double"

        selected = "instance('commcaresession')/session/data/case_id"
        property_read = f"instance('casedb')/casedb/case[@case_id = {selected}]/members"
        formula = property_read if starting == "case-property" else f"number({property_read}) + 0.5"

        def add_default(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            namespace = etree.QName(model).namespace
            first = model.find(f"{{{namespace}}}instance")
            for ident, source in (("casedb", "casedb"), ("commcaresession", "session")):
                first.addnext(etree.Element(f"{{{namespace}}}instance", id=ident, src=f"jr://instance/{source}"))
            etree.SubElement(model, f"{{{namespace}}}setvalue", event="xforms-ready", ref="/data/members", value=formula)

        ops.set_form_source(author, app_id, 0, 1, add_default, what="integer question's starting value")
        form = operations.held_app(state, app_id).get_module(0).get_form(1)
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        [default] = etree.fromstring(saved.stored_source.encode()).xpath(
            "//*[local-name()='setvalue' and @ref='/data/members']",
        )
        assert (default.get("event"), default.get("value")) == ("xforms-ready", formula)
        for stage in ("hq-source", "nova-reopened"):
            if stage == "nova-reopened":
                later_review = republish_linked_form(
                    author, base, app_id, 0, 1, "/data/members", f"integer-native-default-{starting}",
                    capture_source=lambda source: evidence(f"integer-starting-value-{starting}-reader-source", source),
                    first_edit=("Review the household count", {
                        "label": {"parts": [{"kind": "text", "text": "Review the household count"}]},
                    }),
                )
                current = operations.held_app(state, app_id).get_module(0).get_form(1)
                assert (current.unique_id, current.xmlns) == (form.unique_id, form.xmlns)
                assert current.actions.update_case.update["members"].update_mode == "edit"

            observed = {}
            for lexeme in ("007", "7.0", "-7.75", "2147483648", "several"):
                database = _database(document)
                row, = database.cases
                database = replace(database, cases=(replace(
                    row, properties=(("members", lexeme), ("village", "west")),
                ),))
                with formplayer.serve(state, None, app_id, runner=formplayer_runner, database=database) as served:
                    with served.run(f"integer-default-{stage}-{starting}-{lexeme}"):
                        web = apps.web(formplayer_runner, served)
                        screen = _open(web, "Followup Form")
                        if starting == "case-property" and lexeme != "007":
                            assert screen_kind(screen) == "notification" and screen.get("status") == "error", screen
                            exception = screen["exception"]
                            assert f"Invalid cast of data [{lexeme}] to type Integer" in exception, exception
                            observed[lexeme] = {"openingError": exception}
                            continue
                        question = _fields(screen)["/data/members"]
                        if stage == "nova-reopened":
                            assert question["caption"] == "Review the household count"
                        observed[lexeme] = {"answer": question.get("answer")}
                        if lexeme == "007":
                            assert _submit(served, web, screen, {}, [], lexeme) == []
                            fresh = _open(web, "Followup Form")
                            assert _submit(served, web, fresh, {_fields(fresh)["/data/members"]["ix"]: "8"}, ["8"], "8") == ["8"]
            if starting == "case-property":
                assert observed["007"] == {"answer": 7}
            else:
                assert observed == {
                    "007": {"answer": 7}, "7.0": {"answer": 7}, "-7.75": {"answer": -7},
                    "2147483648": {"answer": 2147483647}, "several": {"answer": None},
                }
            evidence(f"integer-starting-value-{starting}-{stage}", {"saved": saved.stored_source, "observed": observed})
        later_review()
