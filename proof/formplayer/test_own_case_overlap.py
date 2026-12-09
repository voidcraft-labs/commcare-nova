"""A Save to Case update and Case Management write the same household property."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.formplayer import apps, hq as formplayer
from proof.formplayer.walk import questions, screen_kind
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish

BASE = "hq-case-management"
CASE_ID = "household-order"
CASE_NS = "{http://commcarehq.org/case/transaction/v2}"
AUTHORED = "From the authored block"
MANAGED = "From Case Management"


def _database(document):
    base = casedata.document_case_database(document)
    household = next(case for case in base.cases if case.case_type == "household")
    return replace(base, cases=(
        replace(household, case_id=CASE_ID, properties=(("note", "Original"),)),
    ))


def _open_followup(web, title):
    screen = web.navigate(["0"])
    if screen_kind(screen) == "entities":
        screen = web.navigate([*map(str, screen["selections"]), CASE_ID])
    assert screen_kind(screen) == "commands", screen
    ordinal = next(
        index for index, command in enumerate(screen["commands"]) if command["displayText"] == title
    )
    screen = web.navigate([*map(str, screen["selections"]), str(ordinal)])
    if screen_kind(screen) == "entities":
        assert [row["id"] for row in screen["entities"]] == [CASE_ID], screen
        screen = web.navigate([*map(str, screen["selections"]), CASE_ID])
    assert screen_kind(screen) == "form" and CASE_ID in screen["selections"], screen
    return screen


def _worker(unit, app_id, document, runner, stage, cases, *, title="Followup", note_relevance=False,
            case_name=None, close_when=None, managed_close_when=None, written="note"):
    from corehq.form_processor.models import CommCareCase

    observations = {}
    with formplayer.serve(unit, document, app_id, runner=runner, database=_database(document), label=stage) as served:
        for visited, notes, final, blocks, *given in cases:
            managed = given[0] if given else (MANAGED if visited == "yes" else None)
            branch = f"{visited}-blank" if visited == "yes" and managed is None else visited
            with served.run(f"{stage}-{branch}"):
                web = apps.web(runner, served)
                form = _open_followup(web, title)
                fields = {node.get("binding"): node for node in questions(form["tree"])}
                assert {"/data/visited", "/data/new_member", "/data/member_left"} <= fields.keys(), fields
                selected = fields["/data/visited"]
                values = [choice.lower() for choice in selected["choices"]]
                assert set(values) == {"yes", "no"}, selected
                answers = {
                    fields["/data/new_member"]["ix"]: AUTHORED,
                    fields["/data/member_left"]["ix"]: "2",
                    selected["ix"]: str(values.index(visited) + 1),
                }
                if note_relevance:
                    answered = web.answer(form["session_id"], selected["ix"], answers[selected["ix"]])
                    assert answered["status"] == "accepted", answered
                    fields = {node.get("binding"): node for node in questions(answered["tree"])}
                    assert ("/data/visit_note" in fields) is (visited == "yes"), fields
                if managed is not None:
                    answers[fields["/data/visit_note"]["ix"]] = managed
                sent = len(served.hq.submissions)
                reply = web.submit(form["session_id"], answers)
                assert reply["status"] == "success", str({
                    "stage": stage, "choice": visited, "notification": reply.get("notification"),
                    "message": reply.get("submitResponseMessage"), "errors": reply.get("errors"),
                    "instances": [item.instance.decode() for item in served.hq.submissions[sent:]],
                })
                submission, = served.hq.submissions[sent:]
                root = etree.fromstring(submission.instance)
                selected_blocks = [block for block in root.iter(f"{CASE_NS}case") if block.get("case_id") == CASE_ID]
                writes = [
                    value.text for block in selected_blocks
                    for value in block.findall(f"{CASE_NS}update/{CASE_NS}{written}")
                ]
                assert writes == notes, etree.tostring(root)
                assert len(selected_blocks) == blocks, etree.tostring(root)
                observed = CommCareCase.objects.get_case(CASE_ID, served.domain)
                kept = observed.external_id if written == "external_id" else observed.get_case_property(written)
                assert kept == final, (written, kept, etree.tostring(root))
                if close_when is not None:
                    expected = ([0] if visited in close_when else []) + (
                        [1] if managed_close_when and visited in managed_close_when else []
                    )
                    assert observed.closed is bool(expected), observed
                    close_blocks = [i for i, block in enumerate(selected_blocks) if block.find(f"{CASE_NS}close") is not None]
                    assert close_blocks == expected, etree.tostring(root)
                if case_name is not None:
                    assert observed.name == case_name
                    assert [
                        node.text for block in selected_blocks
                        for node in block.findall(f"{CASE_NS}update/{CASE_NS}case_name")
                    ] == [case_name], etree.tostring(root)
                observations[branch] = {
                    "writes": writes, "case": CASE_ID, "final": kept, "blocks": len(selected_blocks),
                }
    return observations


def _republish_overlap(unit, app_id, stage, editor_driver, evidence, *, base=BASE, menu=0, form_index=2,
                       review_question=None):
    from corehq import privileges

    from proof.editors import pages, vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain, registry

    original = operations.held_app(unit, app_id)
    original_menus = [one.unique_id for one in original.modules]
    original_ids = [(form.unique_id, form.xmlns) for form in original.get_forms()]
    form_id = original.modules[menu].forms[form_index].unique_id
    advanced = original.modules[menu].forms[form_index].doc_type == "AdvancedForm"
    authoring = Authoring(unit, {}, base, editor_driver, unit.operation)
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, f"{stage}-reader@example.invalid", edit_locations=True)
        answers = retain.app_reads(authoring, app_id, credential)
        project, media = retain.project_data_reads(authoring, app_id, credential)
    reading = retain.reading_input(answers, project, media, registry.base(base), claims="full")
    evidence(f"{stage}-reader-source", reading)
    [result] = retain.run_bundle([{
        "id": f"{stage}-read", "mode": "first-read", "input": reading,
        "holds": [{"key": "app", "pointer": "", "value": None}],
    }])
    assert result["kind"] == "read", result.get("findings")
    doc = result["held"][0]["found"]
    form = doc["formOrder"][doc["moduleOrder"][menu]][form_index]
    title = "Review this visit"
    [result] = retain.run_bundle([{
        "id": f"{stage}-publish", "mode": "first-read", "input": reading,
        "emitApplication": {
            "appId": app_id, "domain": unit.domain,
            "mutations": [{"kind": "renameForm", "uuid": form, "newId": title}],
        },
    }])
    application = result["application"]
    uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
    assert uploaded.status == 200 and uploaded.response["success"], uploaded
    imported = operations.held_app(unit, app_id).modules[menu].forms[form_index]
    evidence(f"{stage}-published-form", imported.source)
    saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id)
    assert saved.loaded and saved.saved and not saved.page_errors, saved
    # Survey forms can hold native Save to Case in Vellum. HQ only presents
    # the separate Case Management tab for forms whose menu uses cases.
    if original.modules[menu].forms[form_index].uses_cases:
        page = pages.ADVANCED_CASE_MANAGEMENT if advanced else pages.CASE_MANAGEMENT
        saved = pages.fresh_section_save(editor_driver, unit, page, app_id, form_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
    reopened = operations.held_app(unit, app_id)
    assert [one.unique_id for one in reopened.modules] == original_menus
    assert [(form.unique_id, form.xmlns) for form in reopened.get_forms()] == original_ids
    assert reopened.modules[menu].forms[form_index].name["en"] == title
    evidence(f"{stage}-reopened-form", reopened.modules[menu].forms[form_index].source)
    if review_question is not None:
        def read_current(suffix, **extra):
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(authoring, app_id, credential)
                project, media = retain.project_data_reads(authoring, app_id, credential)
            source = retain.reading_input(answers, project, media, registry.base(base), claims="full")
            (current,) = retain.run_bundle([{
                "id": f"{stage}-{suffix}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}], **extra,
            }])
            assert current["kind"] == "read", current.get("findings")
            return current

        baseline = read_current("review-baseline")["held"][0]["found"]
        expected = {key: value for key, value in baseline.items() if key not in {"fieldParent", "refIndex"}}
        (field,) = [uuid for uuid in expected["fieldOrder"][form]
                    if expected["fields"][uuid]["id"] == review_question.removeprefix("/data/")]
        later_label = "Record what happened at this visit"
        later = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id, edit={
            "way": "builder-model", "path": review_question, "label": later_label,
        })
        assert later.loaded and later.saved and not later.page_errors, later
        review = read_current("review-later-edit", expected=expected, reviewChanges=True)["review"]
        assert review["kind"] == "changes", review
        assert review["target"]["fields"][field]["label"] == {"parts": [{"kind": "text", "text": later_label}]}
        assert review["target"]["forms"][form]["caseOperations"] == expected["forms"][form]["caseOperations"]
        evidence(f"{stage}-later-hq-edit", {"form": form_id, "label": later_label})
    return title


def test_an_authored_update_precedes_case_management_for_the_same_case(
    hq, core_runner, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from proof.matrix.ops import set_form_source, set_json
    from proof.matrix.registry import named_change

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("own-case-overlap:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        ordinary = _worker(unit, app_id, document, formplayer_runner, "ordinary", [
            ("yes", [MANAGED], MANAGED, 1),
            ("no", [None], "", 1),
        ])
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        fixed = {}
        for stage, change in (
            ("fixed", "save_to_case_own_case_beside_a_fixed_write"),
            ("positioned-fixed", "save_to_case_positioned_fixed_write_beside_own"),
            ("computed", "save_to_case_computed_write_beside_own"),
            ("positioned-computed", "save_to_case_positioned_computed_write_beside_own"),
        ):
            with unit.fork():
                named_change(change)(authoring, app_id)
                first = f"Member: {AUTHORED}" if stage.endswith("computed") else "fixed"
                controls = [
                    ("yes", [first, MANAGED], MANAGED, 2),
                    ("no", [first, None], "", 2),
                ]
                fixed[stage] = _worker(unit, app_id, document, formplayer_runner, stage, controls)
                if stage.endswith("computed"):
                    title = _republish_overlap(unit, app_id, stage, editor_driver, evidence)
                    fixed[f"{stage}-reopened"] = _worker(
                        unit, app_id, document, formplayer_runner, f"{stage}-reopened", controls, title=title,
                    )
        with unit.fork():
            stage = "computed-relevant"
            named_change("save_to_case_positioned_computed_write_beside_own")(authoring, app_id)

            def show_note(root, _held):
                [bind] = root.xpath("//*[local-name()='bind' and @nodeset='/data/visit_note']")
                bind.set("relevant", "/data/visited = 'yes'")

            set_form_source(authoring, app_id, 0, 2, show_note, what="Show the note for an actual visit")
            first = f"Member: {AUTHORED}"
            controls = [
                ("yes", [first, MANAGED], MANAGED, 2),
                ("yes", [first, None], "", 2, None),
                ("no", [first], first, 2, None),
            ]
            fixed[stage] = _worker(
                unit, app_id, document, formplayer_runner, stage, controls, note_relevance=True,
            )
            title = _republish_overlap(unit, app_id, stage, editor_driver, evidence)
            fixed[f"{stage}-reopened"] = _worker(
                unit, app_id, document, formplayer_runner, f"{stage}-reopened", controls,
                title=title, note_relevance=True,
            )
        with unit.fork():
            named_change("save_to_case_positioned_beside_own")(authoring, app_id)
            positioned = _worker(unit, app_id, document, formplayer_runner, "positioned", [
                ("yes", [AUTHORED, MANAGED], MANAGED, 2),
                ("no", [AUTHORED, None], "", 2),
            ])
        named_change("save_to_case_own_case_beside")(authoring, app_id)
        paired = _worker(unit, app_id, document, formplayer_runner, "paired", [
            ("yes", [AUTHORED, MANAGED], MANAGED, 2),
            ("no", [AUTHORED, None], "", 2),
        ])
        # Remove the actual managed update and the unrelated basic subcase.
        # A blank managed row above is a different submission from no block.
        set_json(authoring, app_id, "/modules/0/forms/2/actions/update_case/condition/type", "never")
        set_json(authoring, app_id, "/modules/0/forms/2/actions/subcases", [])
        authored_only = _worker(unit, app_id, document, formplayer_runner, "authored-only", [
            ("no", [AUTHORED], AUTHORED, 1),
        ])
    evidence("own-case-overlap", {
        "ordinary": ordinary, "paired": paired, "positioned": positioned, "authoredOnly": authored_only, **fixed,
    })


def test_an_authored_external_id_precedes_case_management_for_the_same_case(
    hq, core_runner, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    """HQ's Case Management tab saves the household's external id from ``visit_note``, and a Save to Case block HQ's
    form builder keeps writes it from ``new_member`` earlier in the form. Formplayer sends both blocks in the form's
    order and HQ's server applies both updates in that order (``casexml/apps/case/xform.py::order_updates``), so the
    appended block's row stands where it is sent, blank included; Nova reads, publishes and reads back both after
    HQ's editors save the form."""
    from proof.matrix.registry import named_change

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("own-case-external-id:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        named_change("save_to_case_external_id_beside_own")(authoring, app_id)
        controls = [
            ("yes", [AUTHORED, MANAGED], MANAGED, 2),
            ("no", [AUTHORED, None], "", 2),
        ]
        observed = {"source": _worker(
            unit, app_id, document, formplayer_runner, "external-id", controls, written="external_id",
        )}
        title = _republish_overlap(unit, app_id, "external-id", editor_driver, evidence)
        observed["reopened"] = _worker(
            unit, app_id, document, formplayer_runner, "external-id-reopened", controls, title=title,
            written="external_id",
        )
    evidence("own-case-external-id-overlap", observed)


@pytest.mark.parametrize("scope", [
    "typed-leaf", "leaf-constraint", "leaf-relevance", "block-relevance", "transaction-relevance", "wrapper-relevance",
])
def test_the_authored_update_keeps_its_scope_beside_basic_case_management(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence, scope,
):
    """The stock editor keeps leaf and group relevance and drops unsupported binds on Save to Case."""
    from proof.hq import operations
    from proof.matrix import ops, registry

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    condition = "/data/visited = 'yes'"
    xform = "{http://www.w3.org/2002/xforms}"

    with hq_check(configuration) as (state, _):
        with state.operation("overlap:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(state, document)
            assert refusal is None
        author = Authoring(state, {}, BASE, editor_driver, state.operation)
        registry.named_change("save_to_case_positioned_fixed_write_beside_own")(author, app_id)

        def prepare(root, _held):
            [model] = root.xpath("//*[local-name()='model']")
            [leaf] = root.xpath("//*[@nodeset='/data/again/case/update/note']")
            before = "/data/again"
            if scope == "typed-leaf":
                leaf.set("type", "xsd:string")
            elif scope == "leaf-constraint":
                leaf.set("constraint", ". = 'fixed'")
            elif scope == "leaf-relevance":
                leaf.set("relevant", condition)
            elif scope in {"block-relevance", "transaction-relevance"}:
                path = before if scope == "block-relevance" else f"{before}/case"
                etree.SubElement(model, f"{xform}bind", nodeset=path, relevant=condition)
            else:
                [block] = root.xpath("//*[local-name()='again']")
                parent = block.getparent()
                [body] = root.xpath("//*[local-name()='body']")
                name = "nova_condition_overlap"
                wrapper = etree.Element(f"{{{etree.QName(parent).namespace}}}{name}")
                parent.replace(block, wrapper)
                wrapper.append(block)
                path = f"/data/{name}"
                for bind in root.xpath("//*[starts-with(@nodeset, '/data/again/')]"):
                    bind.set("nodeset", path + bind.get("nodeset")[len("/data"):])
                etree.SubElement(model, f"{xform}bind", nodeset=path, relevant=condition)
                etree.SubElement(body, f"{xform}group", ref=path)

        ops.set_form_source(author, app_id, 0, 2, prepare, what=f"Save to Case with {scope}")
        uploaded = operations.held_app(state, app_id).modules[0].forms[2].source
        saved = ops.builder_save(author, app_id, 0, 2)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        evidence(f"positioned-{scope}-source", {"uploaded": uploaded, "saved": saved.stored_source})

        path, attr, value, kept = {
            "typed-leaf": ("/data/again/case/update/note", "type", "xsd:string", False),
            "leaf-constraint": ("/data/again/case/update/note", "constraint", ". = 'fixed'", False),
            "leaf-relevance": ("/data/again/case/update/note", "relevant", condition, True),
            "block-relevance": ("/data/again", "relevant", condition, False),
            "transaction-relevance": ("/data/again/case", "relevant", condition, False),
            "wrapper-relevance": ("/data/nova_condition_overlap", "relevant", condition, True),
        }[scope]
        read_attr = f"//*[@nodeset=$path]/@{attr}"
        assert etree.fromstring(uploaded.encode()).xpath(read_attr, path=path) == [value]
        assert etree.fromstring(saved.stored_source.encode()).xpath(read_attr, path=path) == ([value] if kept else [])

        without_first = 1 if scope == "wrapper-relevance" else 2
        controls = [
            ("yes", ["fixed", MANAGED], MANAGED, 2),
            ("no", [None] if kept else ["fixed", None], "", without_first),
        ]
        before = _worker(state, app_id, document, formplayer_runner, scope, controls)
        title = _republish_overlap(state, app_id, f"positioned-{scope}", editor_driver, evidence,
                                   review_question="/data/new_member" if kept else None)
        after = _worker(state, app_id, document, formplayer_runner, f"{scope}-reopened", controls, title=title)
        assert before == after


def test_an_authored_rename_and_property_update_precede_case_management(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from proof.matrix import registry  # noqa: F401 (initialize the matrix bases)
    from proof.matrix.variants.questions import MENU_CASE, _block, _edit, _with_blocks

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("own-case-overlap:rename", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        name = "Renamed household"
        block = _block(
            "again", "household", "<update><case_name/><note/></update>", MENU_CASE,
            [("update/case_name", f'calculate="&apos;{name}&apos;"'),
             ("update/note", 'calculate="concat(&apos;Member: &apos;, /data/new_member)"')],
        )
        _edit(
            authoring, app_id, "a rename beside a managed property",
            lambda source: _with_blocks(
                source, [block], data_before="<visited />", binds_before="<itext>", group_after="<h:body>",
            ),
            form=2,
        )
        first = f"Member: {AUTHORED}"
        controls = [
            ("yes", [first, MANAGED], MANAGED, 2),
            ("no", [first, None], "", 2),
        ]
        native = _worker(unit, app_id, document, formplayer_runner, "author-rename", controls, case_name=name)
        title = _republish_overlap(unit, app_id, "author-rename", editor_driver, evidence)
        reopened = _worker(
            unit, app_id, document, formplayer_runner, "author-rename-reopened", controls,
            title=title, case_name=name,
        )
        assert reopened == native
    evidence("own-case-overlap-with-rename", native)


@pytest.mark.parametrize(("key", "leaf"), [("name", "case_name"), ("owner_id", "owner_id")])
def test_authored_and_managed_blocks_can_write_the_same_name_or_owner(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence, key, leaf,
):
    from corehq.form_processor.models import CommCareCase

    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.variants.questions import MENU_CASE, _block, _edit, _with_blocks

    is_name = key == "name"
    initial = casedata.USER_ID
    authored = "Name from Save to Case" if is_name else "save-to-case-owner"
    managed = "Name from Case Management" if is_name else "case-management-owner"
    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation(f"create overlapping {key} writers", document.id.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
            if not is_name:
                operations.seed_mobile_worker(unit, "authored-owner", authored)
                operations.seed_mobile_worker(unit, "managed-owner", managed)
        author = Authoring(unit, {}, BASE, editor_driver, unit.operation)
        block = _block("earlier_facet", "household", f"<update><{leaf}/></update>", MENU_CASE,
                       [(f"update/{leaf}", f'calculate="&apos;{authored}&apos;"')])
        _edit(author, app_id, "save the same facet before Case Management",
              lambda source: _with_blocks(source, [block], data_before="<visited />", binds_before="<itext>",
                                          group_after="<h:body>"), form=2)

        def show_managed_answer(root, _form):
            bind, = root.xpath("//*[local-name()='bind' and @nodeset='/data/visit_note']")
            bind.set("relevant", "/data/visited = 'yes'")

        ops.set_form_source(author, app_id, 0, 2, show_managed_answer, what="Show the later answer for an actual visit")
        ops.set_json(author, app_id, f"/modules/0/forms/2/actions/update_case/update/{key}", {
            "question_path": "/data/visit_note", "update_mode": "always", "doc_type": "ConditionalCaseUpdate",
        })

        def observe(stage, title):
            results = {}
            for choice, typed in [("yes", managed), ("yes", None), ("no", None)]:
                branch = f"{choice}-{'answered' if typed else 'blank'}"
                with formplayer.serve(unit, document, app_id, runner=formplayer_runner,
                                      database=_database(document), label=f"{stage}-{branch}") as served, served.run(branch):
                    web = apps.web(formplayer_runner, served)
                    form = _open_followup(web, title)
                    fields = {node.get("binding"): node for node in questions(form["tree"])}
                    visited = fields["/data/visited"]
                    selected = str([label.lower() for label in visited["choices"]].index(choice) + 1)
                    changed = web.answer(form["session_id"], visited["ix"], selected)
                    assert changed["status"] == "accepted", changed
                    fields = {node.get("binding"): node for node in questions(changed["tree"])}
                    answers = {visited["ix"]: selected, fields["/data/new_member"]["ix"]: "New member",
                               fields["/data/member_left"]["ix"]: "2"}
                    if typed is not None:
                        answers[fields["/data/visit_note"]["ix"]] = typed
                    reply = web.submit(form["session_id"], answers)
                    assert reply["status"] == "success", reply
                    submitted, = served.hq.submissions
                    payload = etree.fromstring(submitted.instance)
                    values = [value.text for row in payload.iter(f"{CASE_NS}case") if row.get("case_id") == CASE_ID
                              for value in row.findall(f"{CASE_NS}update/{CASE_NS}{leaf}")]
                    assert values == ([authored, typed] if choice == "yes" else [authored]), etree.tostring(payload)
                    case = CommCareCase.objects.get_case(CASE_ID, served.domain)
                    final = case.name if is_name else case.owner_id
                    expected = authored if choice == "no" else typed if typed else "" if is_name else initial
                    assert final == expected
                    results[branch] = {"writes": values, "final": final}
            return results

        native = observe("source", "Followup")
        title = _republish_overlap(unit, app_id, f"authored-and-managed-{key}", editor_driver, evidence)
        assert observe("reopened", title) == native
    evidence(f"authored-and-managed-{key}-effect", native)


@pytest.mark.parametrize(("combine", "managed_close"), [
    pytest.param(False, None, id="close-only"),
    pytest.param(True, None, id="write-and-close"),
    pytest.param(False, "yes", id="both-close-or-neither"),
    pytest.param(True, "no", id="one-close-per-branch"),
])
def test_hq_applies_managed_updates_after_an_authored_conditional_close(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence, combine, managed_close,
):
    from proof.editors import vellum
    from proof.hq import operations
    from proof.matrix.registry import base
    from proof.matrix.bases import _pages
    from proof.matrix import registry  # noqa: F401 (initialize the matrix bases)
    from proof.matrix.variants.questions import MENU_CASE, _block, _edit, _with_blocks

    document = formplayer_documents[BASE]
    configuration = replace(document.exports["minimum"].configuration.hq(),
                            privileges=document.exports["minimum"].configuration.hq().privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("own-case-overlap:close", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=base(BASE).id, operation=unit.operation)
        form_id = operations.held_app(unit, app_id).modules[0].forms[2].unique_id
        update = "<update><note/></update>" if combine else ""
        writes = [("update/note", "calculate=\"'Author note'\"")] if combine else []
        block = _block(
            "complete", "household", f"{update}<close/>", MENU_CASE,
            [*writes, ("close", "relevant=\"/data/visited = 'yes'\"")],
        )
        _edit(authoring, app_id, "close before Case Management",
              lambda source: _with_blocks(
                  source, [block], data_before="<visited />", binds_before="<itext>", group_after="<h:body>",
              ), form=2)
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        if managed_close is not None:
            def add_managed_close(actions):
                actions["close_case"]["condition"] = {
                    "type": "if", "question": "/data/visited", "answer": managed_close, "operator": "=",
                }

            _pages.save_case_management(
                authoring, app_id, 0, 2, change=add_managed_close, what="an independent managed close",
            )
        written_first = ["Author note"] if combine else []
        control = [
            ("yes", [*written_first, MANAGED], MANAGED, 2),
            ("no", [*written_first, None], "", 2),
        ]
        observed = _worker(
            unit, app_id, document, formplayer_runner, "hq-close-before-managed", control, close_when={"yes"},
            managed_close_when={managed_close} if managed_close is not None else None,
        )
        evidence("manage-after-close", observed)
        title = _republish_overlap(unit, app_id, "authored-close", editor_driver, evidence)
        republished = _worker(
            unit, app_id, document, formplayer_runner, "nova-close-before-managed", control,
            title=title, close_when={"yes"}, managed_close_when={managed_close} if managed_close is not None else None,
        )
        assert republished == observed


@pytest.mark.parametrize(("combine", "date_source", "worker_source"), [
    pytest.param(False, "offset", "literal", id="close-only"),
    pytest.param(True, "offset", "literal", id="write-and-close"),
    pytest.param(False, "unzoned", "literal", id="text-without-a-zone"),
    pytest.param(False, "unpadded", "literal", id="unpadded-calendar-day"),
    pytest.param(False, "crossing-offset", "literal", id="offset-crosses-midnight"),
    pytest.param(False, "microseconds", "literal", id="receiver-truncates-extra-precision"),
    pytest.param(False, "start", "literal", id="time-of-opening"),
    pytest.param(False, "offset", "cleared", id="no-attributed-worker"),
    pytest.param(False, "offset", "session", id="worker-from-session"),
    pytest.param(False, "now", "literal", id="evaluated-now"),
    pytest.param(False, "completion", "literal", id="time-of-completion"),
])
def test_editor_keeps_date_and_worker_attribution_on_an_authored_close(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence, combine, date_source, worker_source,
):
    from datetime import datetime, timezone

    from corehq.form_processor.models import CommCareCase

    from proof.editors import vellum
    from proof.hq import operations
    from proof.matrix import registry  # noqa: F401 (initialize the matrix bases)
    from proof.matrix.variants.questions import MENU_CASE, _block, _edit, _with_blocks

    document = formplayer_documents[BASE]
    minimum = document.exports["minimum"].configuration.hq()
    configuration = replace(minimum, privileges=minimum.privileges | {"VELLUM_SAVE_TO_CASE"})
    attributed_at = ("2026-04-05T01:34:56.000+05:30" if date_source == "crossing-offset"
                     else "2026-04-05T12:34:56.000")
    date_calculation = {
        "offset": f"'{attributed_at}Z'",
        "unzoned": f"'{attributed_at}'",
        "unpadded": "'2026-4-5T12:34:56.000Z'",
        "crossing-offset": f"'{attributed_at}'",
        "microseconds": "'2026-04-05T12:34:56.9999999Z'",
        "start": "/data/meta/timeStart",
        "now": "now()",
        "completion": "/data/meta/timeEnd",
    }[date_source]
    attributed_user = "synthetic-attributed-worker"
    with hq_check(configuration) as (unit, _):
        with unit.operation("authored-case-close-attribution", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, BASE, operation=unit.operation)
        source_form = operations.held_app(unit, app_id).modules[0].forms[2]
        update = "<update><note/></update>" if combine else ""
        writes = [("update/note", "calculate=\"'Author note'\"")] if combine else []
        data, bindings = _block("complete", "household", f"{update}<close/>", MENU_CASE, writes)
        bindings = bindings.replace("/data/meta/timeEnd", date_calculation)
        if worker_source == "cleared":
            bindings = bindings.replace(' calculate="/data/meta/userID"', "")
        else:
            worker_calculation = ("instance('commcaresession')/session/context/userid"
                                  if worker_source == "session" else f"'{attributed_user}'")
            bindings = bindings.replace("/data/meta/userID", worker_calculation)
        _edit(
            authoring, app_id, "set a close date and worker in Form Builder",
            lambda source: _with_blocks(source, [(data, bindings)], data_before="<visited />",
                                        binds_before="<itext>", group_after="<h:body>"),
            form=2,
        )
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, source_form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        def worker(stage, title):
            with formplayer.serve(unit, document, app_id, runner=formplayer_runner,
                                  database=_database(document), label=stage) as served:
                with served.run("close-with-attribution"):
                    web = apps.web(formplayer_runner, served)
                    opening_clock = "2026-04-05T09:00:00.000Z"
                    completion_clock = "2026-04-05T18:00:00.000Z"
                    formplayer_runner.set_clock(opening_clock)
                    try:
                        form = _open_followup(web, title)
                    finally:
                        formplayer_runner.set_clock()
                    fields = {node.get("binding"): node for node in questions(form["tree"])}
                    selected = fields["/data/visited"]
                    yes = next(str(i + 1) for i, choice in enumerate(selected["choices"]) if choice.lower() == "yes")
                    formplayer_runner.set_clock(completion_clock)
                    try:
                        reply = web.submit(form["session_id"], {
                            selected["ix"]: yes,
                            fields["/data/new_member"]["ix"]: AUTHORED,
                            fields["/data/member_left"]["ix"]: "2",
                            fields["/data/visit_note"]["ix"]: MANAGED,
                        })
                    finally:
                        formplayer_runner.set_clock()
                    assert reply["status"] == "success", reply
                    [submitted] = served.hq.submissions
                    root = etree.fromstring(submitted.instance)
                    selected_blocks = [case for case in root.iter(f"{CASE_NS}case") if case.get("case_id") == CASE_ID]
                    [closed] = [case for case in selected_blocks if case.find(f"{CASE_NS}close") is not None]
                    expected_worker = attributed_user if worker_source == "literal" else _database(document).user_id
                    assert (closed.get("user_id") or "") == ("" if worker_source == "cleared" else expected_worker)
                    def instant(text):
                        parsed = datetime.fromisoformat(text)
                        return parsed.astimezone(timezone.utc) if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)

                    expected = {
                        "start": opening_clock,
                        "now": completion_clock,
                        "completion": completion_clock,
                        "microseconds": "2026-04-05T12:34:56.999999Z",
                    }.get(date_source, attributed_at)
                    meta_start = root.xpath("*[local-name()='meta']/*[local-name()='timeStart']/text()")[0]
                    meta_end = root.xpath("*[local-name()='meta']/*[local-name()='timeEnd']/text()")[0]
                    assert instant(meta_start) == instant(opening_clock), root
                    assert instant(meta_end) == instant(completion_clock), root
                    emitted = closed.get("date_modified")
                    if date_source == "unpadded":
                        assert emitted == "2026-4-5T12:34:56.000Z"
                    else:
                        assert instant(emitted) == instant(expected), etree.tostring(root)
                    row = CommCareCase.objects.get_case(CASE_ID, served.domain)
                    observation = {
                        "instance": submitted.instance.decode(), "closed": row.closed,
                        "modifiedAt": row.modified_on.isoformat(), "modifiedBy": row.modified_by,
                        "closedAt": row.closed_on.isoformat(), "closedBy": row.closed_by,
                        "note": row.get_case_property("note"),
                    }
                    evidence(stage, observation)
                    assert row.closed and row.closed_by == expected_worker, observation
                    assert instant(row.closed_on.isoformat()) == instant(expected), observation
                    assert row.get_case_property("note") == MANAGED, observation

                    assert row.modified_by == (_database(document).user_id if combine else expected_worker), observation

        worker("hq-authored-close-attribution", "Followup")
        title = _republish_overlap(unit, app_id, "close-attribution", editor_driver, evidence)
        worker("nova-republished-close-attribution", title)


@pytest.mark.parametrize(("advanced", "direct", "shared"), [
    pytest.param(False, False, False, id="basic"),
    pytest.param(True, False, False, id="advanced"),
    pytest.param(True, True, False, id="advanced-selected-close"),
    pytest.param(True, True, True, id="advanced-shared-selected-close"),
])
def test_positioned_expression_target_runs_before_managed_case_update(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence, advanced, direct, shared,
):
    from corehq.form_processor.models import CommCareCase

    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.bases import _pages
    from proof.matrix.registry import base
    from proof.matrix import registry  # noqa: F401 (initialize the matrix bases)
    from proof.matrix.variants.questions import SESSION_INSTANCE, _block, _change

    document = formplayer_documents[base("hq-advanced" if advanced else BASE).id]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    menu, form_index = (1, 0) if advanced else (0, 2)
    case_type, property_name = ("member", "notes") if advanced else ("household", "note")
    choice_path = "/data/notes" if advanced else "/data/new_member"
    menu_title = "Member visits" if advanced else "Households"
    form_title = "Visit with a case update"
    shared_title = "Start the same visit again"
    datum = "case_id_load_member1" if advanced else "case_id"
    selected, other, parent = "overlap-selected", "overlap-other", "overlap-parent"
    different = "overlap-different-type"
    stamp = "2025-12-01T08:00:00.000Z"

    def record(case_id, kind, properties, indices=()):
        return casedata.CaseRecord(
            case_id, kind, case_id, casedata.USER_ID, stamp, stamp, None, properties, indices,
        )

    held = ((("parent", "household", parent, "child"),) if advanced else ())
    cases = tuple(
        record(case_id, case_type, ((property_name, "Before"), ("age", "15")), held)
        for case_id in (selected, other)
    )
    cases = (*cases, record(different, "retired_type", ((property_name, "Before"),)))
    if advanced:
        cases = (record(parent, "household", ()), *cases)
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), cases)

    def open_form(web, title, chosen_case):
        remaining = [menu_title, title]
        screen = web.navigate()
        for _ in range(6):
            kind = screen_kind(screen)
            if kind == "form":
                if title != shared_title:
                    assert screen["title"] == title, screen
                assert chosen_case in screen["selections"], screen
                return screen
            if kind == "commands":
                command, = [index for index, value in enumerate(screen["commands"])
                            if value["displayText"] == remaining[0]]
                remaining.pop(0)
                screen = web.navigate([*screen["selections"], str(command)])
            elif kind == "entities":
                ids = {entity["id"] for entity in screen["entities"]}
                case_id = chosen_case if chosen_case in ids else parent
                assert case_id in ids, screen
                screen = web.navigate([*screen["selections"], case_id])
            else:
                raise AssertionError(screen)
        raise AssertionError(f"Formplayer did not open {title}.")

    with hq_check(configuration) as (unit, _):
        with unit.operation("make an authored update beside Case Management", document.id.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
            app = operations.held_app(unit, app_id)
            app.cloudcare_enabled = True
            app.save()
        author = Authoring(unit, {}, document.id, editor_driver, unit.operation)
        ops.set_json(author, app_id, f"/modules/{menu}/forms/{form_index}/name/en", form_title)
        selected_id = f"instance('commcaresession')/session/data/{datum}"
        expression = selected_id if direct else (
            f"if({choice_path} = 'other', '{other}', if({choice_path} = 'different', '{different}',"
            f" {selected_id}))"
        )
        update = f"<update><{property_name}/></update>"
        binds = [(f"update/{property_name}", f'calculate="concat(\'Authored: \', {choice_path})"')]
        if direct:
            update += "<close/>"
            binds.append(("close", f'relevant="{choice_path} = \'same\'"'))
        data, binds = _block(
            "earlier", case_type, update, expression, binds,
            group="/data/when_needed",
        )
        marker = "<notes />" if advanced else "<new_member />"
        gate = f"""<bind nodeset="/data/when_needed" relevant="{choice_path} != 'skip'"/>"""
        _change(
            author, app_id, "position an update inside a relevant section",
            (marker, f"<when_needed>{data}</when_needed>\n{marker}", 1),
            ("<itext>", f"{gate}{binds}\n<itext>", 1),
            ("</instance>\n", f"</instance>\n{SESSION_INSTANCE}\n", 1),
            ("<h:body>", '<h:body>\n<group ref="/data/when_needed"/>', 1),
            menu=menu, form=form_index,
        )

        if shared:
            from corehq.apps.app_manager.models import LoadUpdateAction

            parent_form = operations.held_app(unit, app_id).modules[menu].forms[form_index]
            _pages.new_form(author, app_id, menu, form_type="shadow")
            _pages.save_form_attributes(author, app_id, menu, form_index + 1,
                                        [("shadow_parent", parent_form.unique_id)], "reuse the existing visit")
            ops.set_json(author, app_id, f"/modules/{menu}/forms/{form_index + 1}/name/en", shared_title)

            def reuse_case_selection(app):
                source = app.modules[menu].forms[form_index]
                reuse = app.modules[menu].forms[form_index + 1]
                reuse.extra_actions.load_update_cases = [
                    LoadUpdateAction.wrap(load.to_json()) for load in source.actions.load_update_cases
                ]

            _pages.change_app_model(author, app_id, "Choose the household and member when reusing the form",
                                    reuse_case_selection)

        def observe(stage, title):
            for choice in ("same", "other", "different", "skip"):
                with formplayer.serve(unit, document, app_id, runner=formplayer_runner,
                                      database=database, label=f"{stage}-{choice}") as served, served.run(choice):
                    web = apps.web(formplayer_runner, served)
                    chosen = other if shared and choice == "same" else selected
                    command = shared_title if shared and choice == "same" else title
                    screen = open_form(web, command, chosen)
                    fields = {node.get("binding"): node for node in questions(screen["tree"])}
                    answers = {fields[choice_path]["ix"]: choice}
                    managed = choice if advanced else "Managed response"
                    if not advanced:
                        visited = fields["/data/visited"]
                        yes = [word.lower() for word in visited["choices"]].index("yes") + 1
                        answers[visited["ix"]] = str(yes)
                        answers[fields["/data/visit_note"]["ix"]] = managed
                    reply = web.submit(screen["session_id"], answers)
                    assert reply["status"] == "success", str({
                        "stage": stage, "choice": choice, "notification": reply.get("notification"),
                        "message": reply.get("submitResponseMessage"), "errors": reply.get("errors"),
                    })
                    submission, = served.hq.submissions
                    updates = [
                        (block.get("case_id"), value.text)
                        for block in etree.fromstring(submission.instance).iter(f"{CASE_NS}case")
                        for value in block.findall(f"{CASE_NS}update/{CASE_NS}{property_name}")
                        if block.get("case_id") in {selected, other, different}
                    ]
                    target = chosen if direct else {"other": other, "different": different}.get(choice, chosen)
                    expected = [] if choice == "skip" else [(target, f"Authored: {choice}")]
                    assert updates == [*expected, (chosen, managed)], submission.instance
                    stored = {
                        case_id: CommCareCase.objects.get_case(case_id, served.domain).get_case_property(property_name)
                        for case_id in (selected, other, different)
                    }
                    expected_rows = {selected: "Before", other: "Before", different: "Before"}
                    expected_rows.update(expected)
                    expected_rows[chosen] = managed
                    assert stored == expected_rows, (updates, stored)
                    assert CommCareCase.objects.get_case(chosen, served.domain).closed is (direct and choice == "same")
                    if shared:
                        payload = etree.fromstring(submission.instance)
                        assert etree.QName(payload).namespace == parent_form.xmlns
                    evidence(f"positioned-expression-{stage}-{choice}", {"updates": updates, "cases": stored})

        observe("source", form_title)
        title = _republish_overlap(
            unit, app_id, "expression", editor_driver, evidence, base=document.id, menu=menu, form_index=form_index,
        )
        observe("reopened", title)


@pytest.mark.parametrize(("kind", "answer", "target", "editor_type"), [
    pytest.param("xsd:int", "317", "317", "household", id="whole-number"),
    pytest.param("xsd:double", "3.25", "3.25", "household", id="decimal"),
    pytest.param("xsd:decimal", "3.25", "3.25", "household", id="raw-decimal-bind"),
    pytest.param("xsd:date", "2025-12-02", "2025-12-02", "household", id="date"),
    pytest.param("xsd:string", "existing-worker-labeled-case", "existing-worker-labeled-case",
                 "commcare-user", id="worker-label-on-an-ordinary-case"),
])
def test_editor_keeps_a_case_id_from_a_typed_answer(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
    kind, answer, target, editor_type,
):
    from corehq.form_processor.models import CommCareCase

    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.registry import base
    from proof.matrix import registry  # noqa: F401 (initialize the matrix bases)
    from proof.matrix.variants.questions import _block, _change

    document = formplayer_documents[base(BASE).id]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    database = _database(document)
    [primary] = database.cases
    database = replace(database, cases=(
        primary,
        replace(primary, case_id=target, case_type="retired_type"),
    ))
    title = "Visit a case named by an answer"
    with hq_check(configuration) as (unit, _):
        with unit.operation("author a case update governed by an answer", kind.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
            app = operations.held_app(unit, app_id)
            app.cloudcare_enabled = True
            app.save()
        author = Authoring(unit, {}, BASE, editor_driver, unit.operation)
        ops.set_json(author, app_id, "/modules/0/forms/2/name/en", title)
        nodes, binds = _block(
            "answer_update", editor_type, "<update><note/></update>", "/data/target_id",
            [("update/note", "calculate=\"'Updated by the identifier'\"")],
            group="/data/targets",
        )
        _change(
            author, app_id, "select a case by the saved value of an answer",
            ("<new_member />", f"<target_id/><targets>{nodes}</targets><new_member />", 1),
            ("<itext>", f'<bind nodeset="/data/target_id" type="{kind}"/>{binds}<itext>', 1),
            ("<h:body>", '<h:body><input ref="/data/target_id"><label>Target case</label></input>'
                        '<group ref="/data/targets"/>', 1),
            menu=0, form=2,
        )

        def observe(stage, form_title):
            with formplayer.serve(unit, document, app_id, runner=formplayer_runner, database=database,
                                  label=f"typed-id-{stage}") as served, served.run(stage):
                web = apps.web(formplayer_runner, served)
                opened = _open_followup(web, form_title)
                fields = {node.get("binding"): node for node in questions(opened["tree"])}
                visited = fields["/data/visited"]
                no = [word.lower() for word in visited["choices"]].index("no") + 1
                reply = web.submit(opened["session_id"], {
                    fields["/data/target_id"]["ix"]: answer, visited["ix"]: str(no),
                    fields["/data/member_left"]["ix"]: "2",
                })
                assert reply["status"] == "success", reply
                [submission] = served.hq.submissions
                source = etree.fromstring(submission.instance)
                changed = [
                    block.get("case_id") for block in source.iter(f"{CASE_NS}case")
                    if block.findtext(f"{CASE_NS}update/{CASE_NS}note") == "Updated by the identifier"
                ]
                assert changed == [target], submission.instance
                assert CommCareCase.objects.get_case(target, served.domain).get_case_property("note") == "Updated by the identifier"
                assert CommCareCase.objects.get_case(CASE_ID, served.domain).get_case_property("note") == ""
                evidence(f"typed-case-id-{stage}", {"target": target, "changed": changed, "label": editor_type})

        def observe_case_synced_after_opening():
            with formplayer.serve(unit, document, app_id, runner=formplayer_runner, database=_database(document),
                                  label="typed-id-late-case") as served, served.run("case-created-after-opening"):
                web = apps.web(formplayer_runner, served)
                opened = _open_followup(web, title)
                fields = {node.get("binding"): node for node in questions(opened["tree"])}
                with unit.committing():
                    formplayer.save_cases(unit, replace(database, cases=database.cases[1:]), served.worker)
                visited = fields["/data/visited"]
                no = [word.lower() for word in visited["choices"]].index("no") + 1
                reply = web.submit(opened["session_id"], {
                    fields["/data/target_id"]["ix"]: answer, visited["ix"]: str(no),
                    fields["/data/member_left"]["ix"]: "2",
                })
                evidence("typed-case-id-after-opening", reply)
                assert reply["status"] != "success", reply
                assert not served.hq.submissions
                assert CommCareCase.objects.get_case(target, served.domain).get_case_property("note") == "Original"

        observe("source", title)
        if kind == "xsd:decimal":
            from proof.editors import vellum

            form = operations.held_app(unit, app_id).modules[0].forms[2]
            saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors, saved
            after = etree.fromstring(operations.held_app(unit, app_id).modules[0].forms[2].source.encode())
            [bind] = after.xpath("//*[local-name() = 'bind' and @nodeset = '/data/target_id']")
            assert bind.get("type") in (None, "xsd:string"), etree.tostring(bind)
            evidence("native-editor-decimal-bind", {"before": kind, "after": bind.get("type")})
            return
        if kind == "xsd:int":
            observe_case_synced_after_opening()
        nova_title = _republish_overlap(unit, app_id, f"typed-id-{kind.replace(':', '-')}", editor_driver, evidence)
        observe("reopened", nova_title)


def test_registration_cannot_update_its_new_case_before_the_managed_create(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from corehq import privileges

    from proof.editors import vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.bases import _pages
    from proof.matrix.variants.questions import _block, _edit, _with_blocks

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("own-case-overlap:registration", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        registration = operations.held_app(unit, app_id).modules[0].forms[0]
        _pages.save_case_management(
            authoring, app_id, 0, 0,
            diff={"update_case": {"add": {"note": [{"question_path": "/data/head_name", "update_mode": "always"}]}}},
            what="save the name to the managed registration note",
        )
        datum = registration.session_var_for_action("open_case")
        new_case = f"instance('commcaresession')/session/data/{datum}"
        block = _block(
            "registration_note", "household", "<update><note/></update>", new_case,
            [("update/note", 'calculate="/data/household_ref"')],
        )
        _edit(
            authoring, app_id, "save a registration note to the case the form opens",
            lambda source: _with_blocks(
                source, [block], data_before="<head_name />", binds_before="<itext>", group_after="<h:body>",
            ),
        )
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, registration.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        retained = operations.held_app(unit, app_id).modules[0].forms[0]
        evidence("registration-overlap-vellum", retained.source)
        assert datum in retained.source, retained.source
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, "registration-order@example.invalid", edit_locations=True)
            answers = retain.app_reads(authoring, app_id, credential)
            project, media = retain.project_data_reads(authoring, app_id, credential)
        source = retain.reading_input(answers, project, media, registry.base(BASE), claims="full")
        evidence("registration-overlap-source", source)
        [account] = retain.run_bundle([{"id": "registration-overlap", "mode": "first-read", "input": source}])
        evidence("registration-overlap-nova-account", account.get("findings"))

        with formplayer.serve(
            unit, document, app_id, runner=formplayer_runner, database=_database(document),
            label="registration-overlap",
        ) as served, served.run("registration-overlap"):
            web = apps.web(formplayer_runner, served)
            screen = web.navigate(["0"])
            command = next(
                index for index, node in enumerate(screen["commands"])
                if node["displayText"] == registration.name["en"]
            )
            form = web.navigate([*map(str, screen["selections"]), str(command)])
            assert screen_kind(form) == "form", form
            fields = {node.get("binding"): node for node in questions(form["tree"])}
            answers = {
                fields["/data/head_name"]["ix"]: "Managed value",
                fields["/data/household_ref"]["ix"]: "Authored value",
                fields["/data/first_member"]["ix"]: "First member",
            }
            sent = len(served.hq.submissions)
            result = web.submit(form["session_id"], answers)
            submissions = served.hq.submissions[sent:]
            evidence("registration-overlap-response", result)
            evidence("registration-overlap-submissions", [item.instance.decode() for item in submissions])
            assert result["status"] == "error", repr(result)
            notice = result["notification"]["message"]
            assert notice.startswith("Unable to update or close case ") and "it wasn't found" in notice, result
            assert submissions == [], submissions
        assert account["kind"] == "account" and [
            (finding["standing"], finding["cause"], finding["code"]) for finding in account["findings"]
        ] == [("fix-in-hq", "breaks-when-run", "questions/savetocase-reaches-registration-case-before-managed-create")], account.get("findings")


def test_authored_registration_can_update_the_case_its_earlier_block_creates(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from corehq import privileges
    from corehq.form_processor.models import CommCareCase

    from proof.editors import vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.bases import _pages
    from proof.matrix.variants.questions import OPS, _block, _edit, _with_blocks

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (unit, _):
        with unit.operation("authored-registration-overlap", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, BASE, editor_driver, unit.operation)
        registration = operations.held_app(unit, app_id).modules[0].forms[0]

        def move_case_changes_to_vellum(actions):
            for key in ("open_case", "update_case"):
                actions[key]["condition"] = {"type": "never"}
            actions["subcases"] = []

        _pages.save_case_management(authoring, app_id, 0, 0, change=move_case_changes_to_vellum,
                                    what="make the registration changes in Form Builder")
        path = f"{OPS}/open_household/case/@case_id"
        create, binding = _block(
            "open_household", "household",
            "<create><case_type>household</case_type><case_name/><owner_id/></create><update><note/></update>",
            "uuid()",
            [("create/case_name", 'calculate="/data/head_name"'),
             ("create/owner_id", 'calculate="/data/meta/userID"'),
             ("update/note", 'calculate="/data/head_name"')],
        )
        binding = binding.replace(f'<bind nodeset="{path}" calculate="uuid()"/>',
                                  f'<setvalue event="xforms-ready" ref="{path}" value="uuid()"/>')
        update = _block(
            "registration_note", "household", "<update><note/></update>", path,
            [("update/note", 'calculate="/data/household_ref"')],
        )
        _edit(
            authoring, app_id, "update a household after its Save to Case create",
            lambda source: _with_blocks(
                source, [(create, binding), update], data_before="<head_name />", binds_before="<itext>",
                group_after="<h:body>", instances=(),
            ),
        )
        saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, registration.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        def walk(stage, title):
            with formplayer.serve(
                unit, document, app_id, runner=formplayer_runner, database=_database(document),
                label=stage,
            ) as served, served.run(stage):
                web = apps.web(formplayer_runner, served)
                screen = web.navigate(["0"])
                command = next(
                    index for index, node in enumerate(screen["commands"])
                    if node["displayText"] == title
                )
                form = web.navigate([*map(str, screen["selections"]), str(command)])
                assert screen_kind(form) == "form", form
                fields = {node.get("binding"): node for node in questions(form["tree"])}
                sent = len(served.hq.submissions)
                result = web.submit(form["session_id"], {
                    fields["/data/head_name"]["ix"]: "New household",
                    fields["/data/household_ref"]["ix"]: "Checked by registration",
                    fields["/data/first_member"]["ix"]: "First member",
                })
                evidence(f"{stage}-response", result)
                assert result["status"] == "success", repr(result)
                [submission] = served.hq.submissions[sent:]
                evidence(f"{stage}-submission", submission.instance.decode())
                root = etree.fromstring(submission.instance)
                created, updated = list(root.iter(f"{CASE_NS}case"))
                assert created.get("case_id") == updated.get("case_id")
                assert [block.findtext(f"{CASE_NS}update/{CASE_NS}note") for block in (created, updated)] == [
                    "New household", "Checked by registration",
                ]
                case = CommCareCase.objects.get_case(created.get("case_id"), served.domain)
                assert case.name == "New household"
                assert case.get_case_property("note") == "Checked by registration"

        walk("authored-registration-overlap", registration.name["en"])
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, "authored-order@example.invalid", edit_locations=True)
            answers = retain.app_reads(authoring, app_id, credential)
            project, media = retain.project_data_reads(authoring, app_id, credential)
        source = retain.reading_input(answers, project, media, registry.base(BASE), claims="full")
        evidence("authored-registration-overlap-source", source)
        [read] = retain.run_bundle([{"id": "authored-registration-overlap", "mode": "first-read", "input": source}])
        evidence("authored-registration-overlap-nova-read", read)
        assert read["kind"] == "read", read.get("findings")
        title = _republish_overlap(
            unit, app_id, "authored-registration-overlap", editor_driver, evidence, form_index=0,
        )
        walk("republished-authored-registration-overlap", title)
