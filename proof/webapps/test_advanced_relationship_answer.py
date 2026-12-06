"""Observe how an advanced index uses the raw answer in HQ's authored form."""

import pytest
from lxml import etree

from proof.hq import operations
from proof.hq.test_case_processing import _case, _create, _person, _submission
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.webapps import hq as webapps_hq


def test_an_advanced_index_forwards_the_unrestricted_relationship_answer(
    hq, core_runner, webapps_documents, evidence,
):
    document = webapps_documents["hq-advanced"]
    change = next(
        row.change for row in registry.load_variants()
        if row.id == "hq-advanced/open-relationship-by-question"
    )
    with webapps_hq.authored_project(document, "A") as project:
        authoring = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        ops.set_json(authoring, project.app_id, change["pointer"], change["value"])
        form = operations.held_app(project.unit, project.app_id).modules[1].forms[0]
        source = form.render_xform()
        root = etree.fromstring(source.encode() if isinstance(source, str) else source)
        relations = root.xpath("//*[local-name()='bind'][contains(@nodeset, '/parent/@relationship')]/@calculate")
        note, = root.xpath("//*[local-name()='bind'][@nodeset='/data/notes']")
        assert relations == ["/data/notes"] and not note.get("constraint"), (relations, note.attrib)

        parent = operations.process_case_blocks(project.unit, _submission(_person("loaded-parent")))
        assert parent.refusal is None
        parent_case = parent.touched["loaded-parent"].case

        def submit(answer, owner):
            body = _create("member", "Ordered case").replace("<owner_id>u-1</owner_id>", f"<owner_id>{owner}</owner_id>")
            body += f'<index><parent case_type="person" relationship="{answer}">loaded-parent</parent></index>'
            return operations.process_case_blocks(
                project.unit, _submission(_case("child-" + answer, body)), cases=[parent_case],
            )

        observations = {}
        for answer, owner in [("child", "u-1"), ("extension", "-")]:
            result = submit(answer, owner)
            assert result.refusal is None
            case = result.touched["child-" + answer].case
            index, = case.indices
            observations[answer] = {
                "owner": case.owner_id,
                "relationship": index.relationship,
                "target": index.referenced_id,
            }
            assert observations[answer] == {"owner": owner, "relationship": answer, "target": "loaded-parent"}

        for invalid in ("other", "child extension"):
            with pytest.raises(KeyError, match=invalid):
                submit(invalid, "u-1")
        evidence("advanced-relationship-answer", {
            "relationships": relations, "note": dict(note.attrib),
            "valid": observations, "invalid": "KeyError",
        })


@pytest.mark.parametrize("scenario", [
    "named-link-to-selected-member", "two-question-links", "earlier-open",
    "question-before-open-index", "question-after-open-index", "question-link-and-explicit-owner",
    "question-link-with-case-sharing", "question-link-in-a-repeat", "question-link-from-a-calculate",
    "question-link-on-a-registration", "question-link-from-multi-select",
    "question-link-and-blank-owner", "question-link-and-edited-spaces", "question-link-with-relocated-answer",
])
def test_advanced_case_management_keeps_question_links_outside_the_first_default_parent(
    hq, core_runner, webapps_documents, editor_driver, tmp_path, evidence, scenario,
):
    from dataclasses import replace

    from proof.core.test_session import form_step
    from proof.editors import compare, pages, vellum
    from proof.editors.test_advanced_label_write import HOUSEHOLD, MEMBER, _restore, _seed
    from proof.editors.test_remaining_save_to_case import _survey_run
    from proof.matrix.variants.forms_and_case_writes import _condition, _index, _open, _visit_outcome
    from proof.observe.build import arrange
    from proof.observe.sessions import admitted, unmarked_submission

    document = webapps_documents["hq-advanced"]
    edited_owner = scenario == "question-link-and-edited-spaces"
    blank_owner = scenario == "question-link-and-blank-owner"
    relocated = scenario == "question-link-with-relocated-answer"
    has_explicit_owner = scenario == "question-link-and-explicit-owner" or blank_owner or edited_owner

    def privileges_for_owner(configuration):
        if not edited_owner:
            return configuration
        return replace(configuration, flags=configuration.flags | {"SAVE_ONLY_EDITED_FORM_FIELDS"})

    with webapps_hq.authored_project(document, "A", configure=privileges_for_owner) as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, document.id, operation=state.operation)
        _visit_outcome(author, app_id)
        repeated = scenario == "question-link-in-a-repeat"
        calculated = scenario == "question-link-from-a-calculate"
        registration = scenario == "question-link-on-a-registration"
        multiple = scenario == "question-link-from-multi-select"
        if scenario == "question-link-with-case-sharing":
            ops.set_json(author, app_id, "/case_sharing", True)

        def add_fields(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance' and not(@id)]/*")
            [body] = root.xpath("//*[local-name()='body']")
            xforms = etree.QName(model).namespace
            fields = ["first_relationship", "second_relationship"]
            if has_explicit_owner:
                fields.append("distinct_owner")
            namespace = etree.QName(data).namespace
            if relocated:
                alternate = etree.SubElement(data, f"{{{namespace}}}storage")
                etree.SubElement(body, f"{{{xforms}}}group", ref="/data/storage")
            for node in fields:
                moved = relocated and node == "first_relationship"
                etree.SubElement(alternate if moved else data, f"{{{namespace}}}{node}")
                path = f"/data/storage/{node}" if moved else f"/data/{node}"
                bind = etree.SubElement(model, f"{{{xforms}}}bind", nodeset=path, type="xsd:string")
                bind.set("relevant", "/data/visit_outcome = 'new'")
                if edited_owner and node == "distinct_owner":
                    bind.set("calculate", "' '")
                    continue
                element = "select" if multiple and node == "first_relationship" else "input"
                prompt = etree.SubElement(body, f"{{{xforms}}}{element}", ref=path)
                etree.SubElement(prompt, f"{{{xforms}}}label").text = node.replace("_", " ").capitalize()
                if element == "select":
                    for kind in ("child", "extension"):
                        item = etree.SubElement(prompt, f"{{{xforms}}}item")
                        etree.SubElement(item, f"{{{xforms}}}label").text = kind.capitalize()
                        etree.SubElement(item, f"{{{xforms}}}value").text = kind
            if calculated:
                etree.SubElement(data, f"{{{etree.QName(data).namespace}}}computed_relationship")
                etree.SubElement(model, f"{{{xforms}}}bind", nodeset="/data/computed_relationship",
                                 calculate="/data/first_relationship", type="xsd:string")
            if repeated:
                qualified = etree.QName(data).namespace
                template = etree.SubElement(data, f"{{{qualified}}}member_rows")
                template.set("{http://openrosa.org/javarosa}template", "")
                etree.SubElement(template, f"{{{qualified}}}member_name")
                etree.SubElement(model, f"{{{xforms}}}bind", nodeset="/data/member_rows/member_name", type="xsd:string")
                group = etree.SubElement(body, f"{{{xforms}}}group")
                etree.SubElement(group, f"{{{xforms}}}label").text = "Members"
                repeat = etree.SubElement(group, f"{{{xforms}}}repeat", nodeset="/data/member_rows")
                prompt = etree.SubElement(repeat, f"{{{xforms}}}input", ref="/data/member_rows/member_name")
                etree.SubElement(prompt, f"{{{xforms}}}label").text = "Member name"

        ops.set_form_source(author, app_id, 1, 0, add_fields, what="enter link kinds only when opening a case")
        load = "open_household_0" if scenario == "earlier-open" else (
            "load_household0" if registration else "load_member1"
        )
        answer_path = "/data/storage/first_relationship" if relocated else "/data/first_relationship"
        first = _index(load, "question", "/data/computed_relationship" if calculated else answer_path)
        first["reference_id"] = "sponsor"
        second = _index("load_household0", "question", "/data/second_relationship")
        second["reference_id"] = "referrer"
        has_static_open_index = scenario in ("question-before-open-index", "question-after-open-index")
        opens_earlier_case = scenario == "earlier-open" or has_static_open_index
        if has_static_open_index:
            second = {**second, "tag": "open_household_0", "relationship": "child", "relationship_question": ""}
        links = [first, second] if scenario == "two-question-links" or has_static_open_index else [first]
        if scenario == "question-after-open-index":
            links.reverse()
        name_path = "/data/member_rows/member_name" if repeated else "/data/notes"
        child = _open("open_member_1", "member", name_path, links)
        if repeated:
            child["repeat_context"] = "/data/member_rows"
        child["open_condition"] = _condition("if", "/data/visit_outcome", "new")
        if has_explicit_owner:
            child["case_properties"]["owner_id"] = {
                "doc_type": "ConditionalCaseUpdate", "question_path": "/data/distinct_owner",
                "update_mode": "edit" if edited_owner else "always",
            }
        opens = [_open("open_household_0", "household", "/data/notes", [])] if opens_earlier_case else []
        ops.set_json(author, app_id, "/modules/1/forms/0/actions/open_cases", [*opens, child])
        if registration:
            previous_loads = operations.held_app(state, app_id).modules[1].forms[0].actions.load_update_cases
            ops.set_json(author, app_id, "/modules/1/forms/0/actions/load_update_cases", [previous_loads[0].to_json()])
        form = operations.held_app(state, app_id).modules[1].forms[0]
        saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        written = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert written.loaded and written.saved and not written.page_errors, written
        form = operations.held_app(state, app_id).modules[1].forms[0]
        assert [(link.tag, link.reference_id, link.relationship, link.relationship_question)
                for link in form.actions.open_cases[-1].case_indices] == [
                    (link["tag"], link["reference_id"], link["relationship"], link["relationship_question"]) for link in links
                ]
        def observe(form, stage):
            built = compare.build(state, app_id, state.record)
            assert not built.errors, built.errors
            transaction_ns = "http://commcarehq.org/case/transaction/v2"
            findings = {}
            with admitted(core_runner, arrange(built.files, tmp_path / scenario / stage)) as app:
                assert app["admitted"], app["problems"]
                for index, (outcome, first_answer, second_answer) in enumerate([
                    ("1", "extension", "child"), ("1", "child", "extension"), ("2", None, None),
                ]):
                    name = f"Member relationship observation {index}"
                    answers = {"/data/notes": name, "/data/visit_outcome": outcome, name_path: name}
                    if first_answer is not None:
                        answers[answer_path] = {"child": "1", "extension": "2"}[first_answer] if multiple else first_answer
                        answers["/data/second_relationship"] = second_answer
                        if has_explicit_owner and not edited_owner:
                            answers["/data/distinct_owner"] = "" if blank_owner else " assigned-owner "
                    run = _survey_run(core_runner, app["app"], form, answers, restore=_restore(),
                                      repeat_rows=2 if repeated else 0)
                    assert run["end"] == "submitted", run
                    payload, _ = unmarked_submission(run)
                    loaded = operations.process_case_blocks(state, _submission(*_seed()))
                    assert loaded.refusal is None
                    if first_answer is not None and scenario in ("earlier-open", "question-after-open-index"):
                        [broken] = etree.fromstring(payload).xpath("//*[local-name()='sponsor']")
                        assert broken.get("relationship") == "@relationship"
                        with pytest.raises(KeyError, match="@relationship"):
                            operations.process_case_blocks(state, payload, cases=[entry.case for entry in loaded.touched.values()])
                        findings[str(index)] = {"submission": payload.decode(), "failure": "KeyError: @relationship"}
                        continue
                    submitted = operations.process_case_blocks(state, payload, cases=[entry.case for entry in loaded.touched.values()])
                    assert submitted.refusal is None, submitted.refusal
                    opened = [entry.case for entry in submitted.touched.values() if entry.case.name == name]
                    children = [case for case in opened if case.type == "member"]
                    if first_answer is None:
                        assert not children
                        continue
                    assert len(children) == (2 if repeated else 1), (children, payload)
                    expected_target = HOUSEHOLD if registration else MEMBER
                    for the_child in children:
                        assert ("sponsor", expected_target, first_answer) in {
                            (edge.identifier, edge.referenced_id, edge.relationship) for edge in the_child.indices
                        }
                    the_child = children[0]
                    [raw_child] = etree.fromstring(payload).xpath("//*[local-name()='case' and @case_id=$id]", id=the_child.case_id)
                    expected = {("sponsor", expected_target, first_answer)}
                    if scenario == "two-question-links":
                        expected.add(("referrer", HOUSEHOLD, second_answer))
                    if scenario == "question-before-open-index":
                        expected.add(("referrer", next(case.case_id for case in opened if case.type == "household"), "child"))
                    assert {(edge.identifier, edge.referenced_id, edge.relationship) for edge in the_child.indices} == expected
                    final_answer = second_answer if scenario == "two-question-links" else first_answer
                    create_owner = raw_child.findtext(f"{{{transaction_ns}}}create/{{{transaction_ns}}}owner_id")
                    assert create_owner == ("-" if final_answer == "extension" else raw_child.get("user_id"))
                    if has_explicit_owner:
                        updated_owner = raw_child.findtext(f"{{{transaction_ns}}}update/{{{transaction_ns}}}owner_id")
                        assert updated_owner == (" " if edited_owner else "" if blank_owner else " assigned-owner ")
                        assert the_child.owner_id == (updated_owner or raw_child.get("user_id"))
                        if blank_owner or edited_owner:
                            step = form_step(run)
                            marked = etree.fromstring(step["submission"].encode())
                            [raw_device_case] = [
                                block for block in marked.iter(f"{{{transaction_ns}}}case")
                                if block.findtext(f"{{{transaction_ns}}}create/{{{transaction_ns}}}case_name") == name
                            ]
                            db = etree.fromstring(step["caseDb"].encode())
                            [device] = db.xpath("case[@case_id=$id]", id=raw_device_case.get("case_id"))
                            assert device.get("owner_id") == "", etree.tostring(device)
                    else:
                        assert the_child.owner_id == create_owner
                    findings[str(index)] = {"owner": the_child.owner_id, "links": sorted(expected), "submission": payload.decode()}
            evidence(f"advanced-relationship-{scenario}-{stage}", findings)

        observe(form, "hq-authored")
        if scenario in ("earlier-open", "question-after-open-index"):
            return

        from corehq import privileges
        from proof.hq import redis as hq_redis
        from proof.hq.conftest import nova_shaped_upload
        from proof.hq.seams import also_granted, api_rate_limits
        from proof.matrix import retain

        identity = (form.get_module().unique_id, form.unique_id, form.xmlns)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("question-relationship-reader-api"):
                credential = operations.seed_api_user(state, "question-relationship@example.invalid")
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, tables, media, registry.base("hq-advanced"), claims="full")
        request = {"id": scenario, "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [read] = retain.run_bundle([request])
        assert read["kind"] == "read", read.get("findings")
        doc = read["held"][0]["found"]
        form_uuid = doc["formOrder"][doc["moduleOrder"][1]][0]
        accepted = {
            link["identifier"]: doc["fields"][link["relationshipQuestion"]]["id"]
            for case in doc["forms"][form_uuid]["caseOperations"]
            for link in case.get("links", []) if "relationshipQuestion" in link
        }
        assert accepted == {link["reference_id"]: link["relationship_question"].rsplit("/", 1)[1]
                            for link in links if link["relationship"] == "question"}
        title = "Review the new member's connections"
        [edit] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": state.domain,
            "mutations": [{"kind": "renameForm", "uuid": form_uuid, "newId": title}],
        }}])
        assert edit["kind"] == "read", edit.get("findings")
        application = edit["application"]
        with author.step("question-relationship-in-place-publish"):
            published = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert published.status == 200 and published.response["success"], published
        saved = pages.fresh_section_save(editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        written = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert written.loaded and written.saved and not written.page_errors, written
        reopened = operations.held_app(state, app_id).modules[1].forms[0]
        assert (reopened.get_module().unique_id, reopened.unique_id, reopened.xmlns) == identity
        assert reopened.name["en"] == title
        observe(reopened, "nova-republished")


@pytest.mark.parametrize(("constraint", "picker"), [
    (". = 'child' or . = 'extension'", "name"),
    ("'extension' = . or . = 'child'", "name"),
    (". = 'child'", "name"),
    (". = 'extension'", "name"),
    (". = 'child' or . = 'extension'", "separate-text"),
    (". = 'child' or . = 'extension'", "inline-select"),
], ids=["both", "reordered", "only-child", "only-extension", "separate-text", "inline-select"])
def test_hq_build_requires_the_optional_relationship_answer_when_it_names_the_case(
    hq, core_runner, webapps_documents, editor_driver, tmp_path, constraint, picker,
):
    from corehq import privileges

    from proof.editors import compare, pages, vellum
    from proof.editors.test_advanced_label_write import HOUSEHOLD, _restore, _seed
    from proof.editors.test_remaining_save_to_case import _survey_run
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.observe.build import arrange
    from proof.observe.sessions import admitted, unmarked_submission

    document = webapps_documents["hq-advanced"]
    with webapps_hq.authored_project(document, "A") as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        registry.named_change("open_relationship_from_optional_constrained_text")(author, project.app_id)

        question_path = "/data/notes" if picker == "name" else "/data/link_kind"

        def store_constraint(root, _form):
            [note] = root.xpath("//*[local-name()='bind'][@nodeset='/data/notes']")
            if picker == "name":
                note.set("constraint", constraint)
                return
            note.attrib.pop("constraint")
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance' and not(@id)]/*")
            [body] = root.xpath("//*[local-name()='body']")
            etree.SubElement(data, f"{{{etree.QName(data).namespace}}}link_kind")
            xforms = etree.QName(note).namespace
            bind = etree.SubElement(model, f"{{{xforms}}}bind", nodeset=question_path, type="xsd:string", required="true()")
            prompt = etree.SubElement(body, f"{{{xforms}}}{'select1' if picker == 'inline-select' else 'input'}", ref=question_path)
            etree.SubElement(prompt, f"{{{xforms}}}label").text = "Relationship"
            if picker == "inline-select":
                for value in ("child", "extension"):
                    item = etree.SubElement(prompt, f"{{{xforms}}}item")
                    etree.SubElement(item, f"{{{xforms}}}label").text = value.capitalize()
                    etree.SubElement(item, f"{{{xforms}}}value").text = value
            else:
                bind.set("constraint", constraint)

        ops.set_form_source(author, project.app_id, 1, 0, store_constraint, what="save the accepted relationships")
        if picker != "name":
            ops.set_json(author, project.app_id,
                         "/modules/1/forms/0/actions/open_cases/0/case_indices/0/relationship_question",
                         question_path)
        form = operations.held_app(project.unit, project.app_id).modules[1].forms[0]
        stored_note, = etree.fromstring(form.source.encode()).xpath(
            "//*[local-name()='bind'][@nodeset=$path]", path=question_path,
        )
        assert stored_note.get("required") == (None if picker == "name" else "true()")

        source = form.render_xform()
        root = etree.fromstring(source.encode() if isinstance(source, str) else source)
        note, = root.xpath("//*[local-name()='bind'][@nodeset=$path]", path=question_path)
        assert note.get("required") == "true()"
        assert note.get("constraint") == (None if picker == "inline-select" else constraint)
        assert root.xpath(
            "//*[local-name()='bind'][contains(@nodeset, '/parent/@relationship')]/@calculate"
        ) == [question_path]
        original = (form.get_module().unique_id, form.unique_id, form.xmlns)
        state = project.unit
        app_id = project.app_id

        def worker_links(phase, current):
            built = compare.build(state, app_id, state.record)
            assert not built.errors, built.errors
            with admitted(core_runner, arrange(built.files, tmp_path / phase)) as opened:
                assert opened["admitted"], opened["problems"]
                for answer in ("child", "extension"):
                    if f"'{answer}'" not in constraint:
                        continue
                    case_name = answer if picker == "name" else "Created member"
                    entered = str(("child", "extension").index(answer) + 1) if picker == "inline-select" else answer
                    run = _survey_run(core_runner, opened["app"], current, {
                        "/data/notes": case_name,
                        question_path: entered,
                    }, restore=_restore())
                    assert run["end"] == "submitted", run
                    payload, _ = unmarked_submission(run)
                    parents = operations.process_case_blocks(state, _submission(*_seed()))
                    assert parents.refusal is None
                    processed = operations.process_case_blocks(
                        state, payload, cases=[entry.case for entry in parents.touched.values()],
                    )
                    assert processed.refusal is None, processed.refusal
                    [created] = [entry.case for entry in processed.touched.values()
                                 if entry.case.name == case_name]
                    [link] = [link for link in created.indices if link.identifier == "parent"]
                    assert (link.referenced_id, link.relationship) == (HOUSEHOLD, answer)

        worker_links("hq-authored", form)
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("retained-relationship-api"):
                credential = operations.seed_api_user(state, "relationship@example.org")
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
            reading = retain.reading_input(answers, tables, media, registry.base("hq-advanced"), claims="full")
            options = {
                "mode": "first-read", "input": reading,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            [read] = retain.run_bundle([{"id": "relationship-question-source", **options}])
            assert read["kind"] == "read", read.get("findings")
            doc = read["held"][0]["found"]
            menu = doc["moduleOrder"][1]
            form_uuid = doc["formOrder"][menu][0]
            [question] = [
                doc["fields"][field] for field in doc["fieldOrder"][form_uuid]
                if doc["fields"][field]["id"] == question_path.rsplit("/", 1)[-1]
            ]
            [link] = [link for operation in doc["forms"][form_uuid]["caseOperations"]
                      for link in operation.get("links", []) if "relationshipQuestion" in link]
            assert link["relationshipQuestion"] == question["uuid"] and link["identifier"] == "parent", link
            [edit] = retain.run_bundle([{
                "id": "relationship-question-label-edit", **options,
                "emitApplication": {"appId": app_id, "domain": state.domain, "mutations": [{
                    "kind": "updateField", "uuid": question["uuid"], "targetKind": question["kind"],
                    "patch": {"label": {"parts": [{"kind": "text", "text": "Relationship reviewed in Nova"}]}},
                }]},
            }])
            assert edit["kind"] == "read", edit.get("findings")
            application = edit["application"]
            with author.step("relationship-question-in-place-publish"):
                result = operations.apply_upload(
                    state, nova_shaped_upload(application, application["name"], app_id=app_id),
                )
            assert result.status == 200 and result.response["success"], result
            reopened = pages.fresh_section_save(
                editor_driver, state, pages.ADVANCED_CASE_MANAGEMENT, app_id, form.unique_id,
            )
            assert reopened.save and reopened.save.status == 200 and not reopened.refused
            saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
            assert saved.loaded and saved.saved and not saved.page_errors
            held = operations.held_app(state, app_id).modules[1].forms[0]
            assert (held.get_module().unique_id, held.unique_id, held.xmlns) == original
            source = held.render_xform()
            root = etree.fromstring(source.encode() if isinstance(source, str) else source)
            assert root.xpath(
                "//*[local-name()='bind'][contains(@nodeset, '/parent/@relationship')]/@calculate"
            ) == [question_path]
            assert "Relationship reviewed in Nova" in etree.tostring(root, encoding="unicode")
            worker_links("nova-republished", held)
