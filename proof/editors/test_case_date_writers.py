"""Case dates written from different questions retain their native transaction semantics."""

import base64
import json
from dataclasses import replace
from datetime import datetime

import pytest
from lxml import etree

from proof.core.client import load_answer_table
from proof.core.test_session import commands, form_step
from proof.editors import compare, pages
from proof.editors.conftest import corpus_document, write_evidence
from proof.editors.test_advanced_index_identifier import LOOKUP_FORM
from proof.editors.test_hidden_datetime_day import CLOCK, DAY, NEXT_CLOCK
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits, build_seams
from proof.matrix import ops, registry, retain
from proof.matrix.author import READER
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import BASE, _child, _condition, _source
from proof.observe import casedata, publish
from proof.observe.build import arrange
from proof.observe.sessions import _replace_all, admitted, unmarked_submission

CASE = "{http://commcarehq.org/case/transaction/v2}"
HOUSEHOLD = "selected-household"
INITIAL = "2022-07-01T08:00:00.000000Z"
LITERAL_TIMESTAMP = "2025-04-05T12:34:56.000000Z"
SEED = casedata.CaseDatabase(
    casedata.USER_ID, casedata.USERNAME, (),
    (casedata.CaseRecord(HOUSEHOLD, "household", "Selected household", casedata.USER_ID, INITIAL, INITIAL, None, ()),),
)


def _households(author, *followups):
    app_id = _pages.new_app(author)
    _pages.rename_app(author, app_id, "Visit dates")
    _pages.new_case_module(author, app_id, name="Households", case_type="household")
    for position, source in enumerate((_source(("head", "Head of household", "string")), *followups)):
        if position > 1:
            _pages.new_form(author, app_id, 0, case_action="update")
        ops.upload_form_source(author, app_id, 0, position, source, f"visit-dates-{position}")
        ops.builder_save(author, app_id, 0, position)
    _pages.save_case_actions(author, app_id, 0, 0, name_path="/data/head")
    return app_id


def _round_trip(
    author, app_id, question, observe, *, case_management=False, check_claims=None, checked_names=(), check_places=None,
):
    """Publish to the source app, read after the editors save, then edit in Nova and publish again."""
    from corehq import privileges

    unit = author.state

    def identities():
        return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.get_forms()])
                for menu in operations.held_app(unit, app_id).get_modules()]

    original = identities()
    writers = [(menu, index, form_id) for menu, (_, forms) in enumerate(original)
               for index, (form_id, _) in enumerate(forms) if (menu, index) != (0, 0)]
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        with author.step("seed-visit-dates-reader"):
            credential = operations.seed_api_user(unit, READER, edit_locations=True)

    def read(stage, document=None, **options):
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, project, media, BASE, claims="full")
        if stage == "source":
            write_evidence(f"{author.base}-source", source)
        # A new builder must still be able to bring in the edited app. Only
        # the original builder's matched read can lead to a later publish.
        requests = [{
            "id": f"{author.base}-{stage}", "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }]
        if document is not None:
            requests.append({
                "id": f"{author.base}-{stage}-adopted", "mode": "read-back",
                "input": {**source, "appId": document["doc"]["appId"], "identity": "match", "document": document},
                "expected": document["doc"], "canon": True,
            })
        requests[-1].update(options)
        fresh, *matched = retain.run_bundle(requests)
        assert fresh["kind"] == "read", fresh.get("findings")
        if check_claims is not None:
            check_claims(json.loads(answers["source"].body), fresh["claims"])
        if document is None:
            return fresh["held"][0]["found"], fresh
        [current] = matched
        assert current["kind"] == "read" and current["differences"] == [], current
        return fresh["held"][0]["found"], current

    def save_writers():
        app = operations.held_app(unit, app_id)
        for menu, index, form_id in writers:
            kind = app.get_form(form_id).form_type
            if case_management:
                section = pages.CASE_MANAGEMENT if kind == "module_form" else pages.ADVANCED_CASE_MANAGEMENT
                tab = pages.fresh_section_save(author.driver, unit, section, app_id, form_id)
                assert tab.save and tab.save.status == 200 and not tab.refused, tab
            if kind == "shadow_form":
                continue  # Its questions live on the original form.
            saved = ops.builder_save(author, app_id, menu, index)
            assert saved.loaded and saved.saved and saved.stored_source and not saved.page_errors, saved
        assert identities() == original

    def publish(stage, application):
        with author.step(f"upload-{stage}"):
            sent = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"], sent
        assert identities() == original
        observe(f"{stage}-uploaded")
        save_writers()
        observe(stage)

    save_writers()
    observe("source")
    target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
    source, first = read("source", emitApplication=target)
    changes = first["firstPublish"]
    assert "case-names-checked" in changes, changes
    assert "date-and-time-saved-as-hq-stores-it" not in changes, changes
    places = {row["id"]: row["places"] for row in first["firstPublishPlaces"]}
    if checked_names:
        assert set(places) == set(changes) and "owner-rule-given-to-worker" not in changes, changes
        expected = {f"/form/{position}/actions" for position in checked_names}
        actual = {path for path in places["case-names-checked"] if path.endswith("/actions")}
        assert actual == expected, places
    if check_places is not None:
        check_places(places)
    write_evidence(f"{author.base}-first-publish", first["firstPublishPlaces"])
    publish("published", first["application"])
    adopted = first["document"]
    [field] = [item for item in adopted["doc"]["fields"].values() if item["id"] == question]
    label = {"parts": [{"kind": "text", "text": "Record the household visit"}]}
    fresh, edited = read("after-editor-save", adopted, emitApplication={**target, "mutations": [{
        "kind": "updateField", "uuid": field["uuid"], "targetKind": field["kind"], "patch": {"label": label},
    }]})
    assert edited["document"]["doc"]["fields"][field["uuid"]]["label"] == label
    assert edited["document"]["identity"] == adopted["identity"]
    publish("republished", edited["application"])
    last, _ = read("after-republish", edited["document"])
    [changed] = [item for item in last["fields"].values() if item["id"] == question]
    assert changed["label"] == label
    return source, fresh, last


def _metadata_writes(root, form):
    """Cross the two writer types. Only the opening date is parsed as a date on the server."""
    [opened] = root.iter(f"{CASE}date_opened")
    path = "/data/nova_operations/opened/case/update"
    [binding] = root.xpath("//*[local-name()='bind' and @nodeset=$path]", path=f"{path}/date_opened")
    for key, question in (
        ("last_modified", "comment" if form.id == 1 else "visited"), ("case_id", "reference"), ("status", "stage"),
    ):
        opened.addnext(etree.Element(f"{CASE}{key}"))
        binding.addnext(etree.Element(binding.tag, nodeset=f"{path}/{key}", calculate=f"/data/{question}"))


def _additional_writer(_root, form):
    from proof.matrix.variants.questions import MENU_CASE, _block, _with_blocks

    # The hidden clock keeps the instant in both branches. Core wraps a Date
    # as a day in the untyped update, while a String keeps the whole timestamp.
    remark = (
        f"if(/data/ending = '19-06-14', date('{NEXT_CLOCK}'), "
        f"if(/data/ending = '19-06-15', '{NEXT_CLOCK}', concat('saved-', /data/ending)))"
    )
    calculations = [
        ("date_opened", "recorded", "concat('20', /data/ending)"),
        ("last_modified", "remark", remark),
        ("status", "stage", "'reviewed'"),
        ("case_id", "reference", "'local-ref'"),
    ]
    hidden = form.id == 3
    anchor = "<ending />" if hidden else "<visit_day />"
    writes = [
        (key, f"'{LITERAL_TIMESTAMP}'" if form.id == 5 and key == "last_modified"
         else f"/data/{field if hidden else 'visit_day'}")
        for key, field, _ in calculations
    ]
    if hidden:
        # Read the generated update before the device replaces last_modified
        # with the transaction date. The prefix keeps HQ from parsing this copy.
        writes.append(("seen_copy", "concat('seen=', /data/nova_operations/opened/case/update/last_modified)"))
    update = "".join(f"<{key}/>" for key, _ in writes)
    block = _block(
        "opened", "household", f"<update>{update}</update>", MENU_CASE,
        [(f"update/{key}", f'calculate="{value}"') for key, value in writes],
    )
    source = _with_blocks(form.source, [block], data_before=anchor, binds_before="<itext>", group_after="<h:body>")
    if not hidden:
        return source
    fields = "".join(f"<{field}/>" for _, field, _ in calculations)
    binds = ""
    for _, field, value in calculations:
        clock_type = ' type="xsd:dateTime"' if field == "remark" else ""
        binds += f'<bind nodeset="/data/{field}"{clock_type} calculate="{value}"/>'
    return source.replace(anchor, anchor + fields, 1).replace("<itext>", binds + "<itext>", 1)


def _sync_block(case):
    from casexml.apps.case.xml import V2
    from casexml.apps.phone.data_providers.case.utils import CaseSyncUpdate
    from casexml.apps.phone.xml import get_case_element

    return get_case_element(case, CaseSyncUpdate(case, None).required_updates, V2)


def _fresh_restore(unit, core_runner, case, case_id=HOUSEHOLD, *, user_id=casedata.USER_ID):
    """Run HQ's V2 sync writer and a fresh Core sandbox over the case HQ actually processed."""
    block = _sync_block(case)
    restore = casedata.restore(replace(SEED, user_id=user_id, cases=()), unit.domain, [block])
    [sent] = etree.fromstring(restore).findall(f"{CASE}case")
    assert sent.get("case_id") == case_id
    assert datetime.fromisoformat(sent.get("date_modified")) == datetime.fromisoformat(CLOCK)
    result = core_runner.evaluate(
        formBase64=base64.b64encode(LOOKUP_FORM).decode(),
        restoreBase64=base64.b64encode(restore).decode(), instances=["casedb"],
    )
    [device] = etree.fromstring(result["instance"]["casedb"].encode()).findall(f"case[@case_id='{case_id}']")
    return sent, device, {"restore": restore.decode(), "caseDb": result["instance"]["casedb"]}


def _restored_dates(unit, core_runner, case, opened, properties):
    sent, device, evidence = _fresh_restore(unit, core_runner, case)
    assert sent.findtext(f"{CASE}update/{CASE}date_opened") == opened
    for key, expected in properties.items():
        assert sent.findtext(f"{CASE}update/{CASE}{key}") == expected
    assert sent.find(f"{CASE}update/{CASE}case_id") is None
    assert device.findtext("date_opened") == opened
    assert [leaf.text for leaf in device.findall("last_modified")] == [DAY]
    assert device.get("status") == "open" and device.findtext("status") == properties["status"]
    assert device.findtext("seen_copy") == properties.get("seen_copy")
    assert device.find("case_id") is None
    return evidence


def _check_metadata_submission(unit, core_runner, run, opening, properties, day, instant):
    """Compare the local case and HQ's reading of the same serialized submission, including refusals."""
    submission, tokens = unmarked_submission(run)
    step = form_step(run)
    root = etree.fromstring(submission)
    [block] = [case for case in root.iter(f"{CASE}case") if case.find(f"{CASE}update/{CASE}date_opened") is not None]
    assert block.get("case_id") == HOUSEHOLD
    for key, expected in {"date_opened": opening, **properties}.items():
        [leaf] = block.findall(f"{CASE}update/{CASE}{key}")
        assert (leaf.text or "") == expected, submission
    if "seen_copy" in properties:
        hidden = root.findtext("{*}remark")
        if properties["last_modified"] == NEXT_CLOCK[:10]:
            assert datetime.fromisoformat(hidden) == datetime.fromisoformat(NEXT_CLOCK)
        else:
            assert hidden == properties["last_modified"]

    # The serialized form exists even if Core cannot then materialize its casedb.
    applied = operations.process_case_blocks(unit, submission, cases=casedata.hq_cases(SEED, unit.domain))
    row = {"submitted": submission.decode(), "worker": step, "end": run["end"], "refusal": str(applied.refusal)}
    if day is None:
        assert run["end"] == "end-of-form-navigation-failed", row
        assert step["error"]["class"] == "java.lang.NullPointerException"
        assert "IAnswerData" in step["error"]["message"]
    else:
        assert run["end"] == "submitted", row
        [device] = etree.fromstring(step["caseDb"].encode()).findall(f"case[@case_id='{HOUSEHOLD}']")
        assert device.findtext("date_opened") == day
        [modified] = device.findall("last_modified")
        assert tokens.get(modified.text, modified.text) == DAY
        assert device.get("status") == "open" and device.findtext("status") == properties["status"]
        assert device.findtext("case_id") == properties["case_id"]
        assert device.findtext("seen_copy") == properties.get("seen_copy")

    if instant is None:
        assert applied.refusal is not None and "Field: opened_on" in str(applied.refusal), row
        return row
    assert applied.refusal is None and set(applied.touched) == {HOUSEHOLD}, row
    case = applied.touched[HOUSEHOLD].case
    assert case.opened_on == datetime.fromisoformat(instant)
    assert not case.closed and case.case_id == HOUSEHOLD
    # CaseXmlParser.parse overwrites last_modified with the transaction date.
    # HQ instead keeps the custom value, and RESTRICTED_PROPERTIES excludes case_id.
    received = {key: value for key, value in properties.items() if key != "case_id"}
    if received["last_modified"] == NEXT_CLOCK:
        received["last_modified"] = "2025-04-06T01:30:00.000000Z"
    assert case.case_json == received
    row["server"] = {"opened": case.opened_on, "properties": case.case_json}
    row.update(_restored_dates(unit, core_runner, case, instant[:10], received))
    return row


def test_numeric_text_and_hidden_case_dates_survive_republishing(hq, core_runner, editor_driver, tmp_path):
    """A shared property cannot coerce each writer to a date or drop an invalid update."""
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE"})) as (unit, record):
        author = Authoring(unit, {}, "mixed-case-dates", editor_driver, unit.operation)
        app_id = _households(
            author,
            _source(("members", "Members", "int"), ("comment", "Visit comment", "string"),
                    ("reference", "Reference", "string"), ("stage", "Stage", "int")),
            _source(("visited", "Visit number", "int"), ("visit_note", "Visit note", "string"),
                    ("reference", "Reference", "int"), ("stage", "Stage", "string")),
            _source(("ending", "Date without the century", "string")),
            _source(("visit_day", "Opening day", "date")),
            _source(("visit_day", "Opening day with a saved note", "date")),
        )
        registry.named_change("save_to_case_date_opened_from_a_number_and_text")(author, app_id)
        for index in (1, 2):
            ops.set_form_source(author, app_id, 0, index, _metadata_writes, what="metadata beside the opening day")
        for index in (3, 4, 5):
            ops.set_form_source(author, app_id, 0, index, _additional_writer, what="hidden and date writers")
        forms = operations.held_app(unit, app_id).get_module(0).forms
        restore = casedata.restore(SEED, unit.domain)
        # CaseXmlParser.updateCase parses the day on the device. SqlCaseUpdateStrategy
        # uses iso8601.parse_date after the receiver normalizes timestamp text to UTC.
        cases = [
            (1, "members", "2024", "Annual visit", None, "2024-01-01T00:00:00Z"),
            (1, "members", "42", "Annual visit", None, None),
            (2, "visit_note", "2024-02-29", "37", "2024-02-29", "2024-02-29T00:00:00Z"),
            (2, "visit_note", "2024-02-29T00:10:15+05:30", "37", None, "2024-02-28T18:40:15Z"),
            (2, "visit_note", "2024-02-30", "37", None, None),
            (2, "visit_note", "", "37", None, None),
            (3, "ending", "19-06-13", "saved-19-06-13", "2019-06-13", "2019-06-13T00:00:00Z"),
            (3, "ending", "19-06-14", "2025-04-06", "2019-06-14", "2019-06-14T00:00:00Z"),
            (3, "ending", "19-06-15", NEXT_CLOCK, "2019-06-15", "2019-06-15T00:00:00Z"),
            (4, "visit_day", "2020-12-31", "2020-12-31", "2020-12-31", "2020-12-31T00:00:00Z"),
            (5, "visit_day", "2020-12-31", LITERAL_TIMESTAMP, "2020-12-31", "2020-12-31T00:00:00Z"),
        ]
        companions = {
            1: {"reference": "007", "stage": "5"},
            2: {"reference": "26", "stage": "closed"},
            3: {"reference": "local-ref", "stage": "reviewed"},
            4: {"reference": "2020-12-31", "stage": "2020-12-31"},
            5: {"reference": "2020-12-31", "stage": "2020-12-31"},
        }

        def observe(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            evidence = []
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as installed:
                assert installed["admitted"], installed["problems"]
                scripts = {}
                for index, question, answer, shadow, day, instant in cases:
                    table = load_answer_table()
                    answers = {question: answer, "visited": "37", "comment": "Annual visit"}
                    if index in (1, 2):
                        answers.update(companions[index])
                    table["novaKinds"].update({key: [value] for key, value in answers.items()})
                    trace = core_runner.session(
                        installed["app"], restore=restore, clock=CLOCK, answer_table=table,
                        question_kinds={f"/data/{key}": key for key in answers},
                        script=scripts.get(forms[index].xmlns),
                    )
                    # Discover each route from this build once, then replay only the requested form.
                    if not scripts:
                        scripts = {step["xmlns"]: [one["script"]] for one in trace["runs"] if (step := form_step(one))}
                    [run] = [one for one in trace["runs"]
                             if (step := form_step(one)) and step.get("xmlns") == forms[index].xmlns]
                    properties = {"status": companions[index]["stage"], "case_id": companions[index]["reference"],
                                  "last_modified": shadow}
                    if index == 3:
                        properties["seen_copy"] = f"seen={shadow}"
                    evidence.append(_check_metadata_submission(
                        unit, core_runner, run, "20" + answer if index == 3 else answer, properties, day, instant,
                    ))
            write_evidence(f"mixed-case-dates-{stage}-worker", evidence)

        def check_claims(source, claims):
            from proof.checks import parity

            # Decide the roles from Vellum's saved XML, independently of the reader.
            # Each block also updates three other properties. The Hidden Value
            # and the Date questions do not participate in the number/text pair.
            found = parity.source_uses(source)
            roles = list(parity._mixed_opening_dates(found.uses, parity.manifest()))
            assert sorted((one.use.artifact, one.entries[0].id) for one in roles) == sorted(
                (form, entry) for form in ("form:0.1", "form:0.2")
                for entry in (parity.SAVE_TO_CASE_UPDATE, parity.MIXED_WRITERS)
            )
            assert parity.join(roles, claims) == []
            assert sorted(record.artifact for record in parity.records_of(claims)
                          if record.entry == parity.MIXED_WRITERS) == ["form:0.1", "form:0.2"]

        for doc in _round_trip(author, app_id, "visit_note", observe, check_claims=check_claims):
            operations_in_app = [op for form in doc["forms"].values() for op in form.get("caseOperations", [])]
            writes = [write for op in operations_in_app for write in op.get("writes", [])]
            [(writer, copy)] = [(op, write["value"]) for op in operations_in_app for write in op.get("writes", [])
                                if write["property"] == "seen_copy"]
            # A direct read of the Hidden Value also prints a Date as a day in
            # concat(). Keep the reference to the generated update itself.
            assert copy["kind"] == "concat"
            node = copy["parts"][1]["term"]["node"]
            assert node["kind"] == "form-case-effect" and node["operation"] == writer["uuid"]
            assert node["facet"] == {"role": "property", "name": "last_modified"}
            for name in ("date_opened", "last_modified", "case_id", "status"):
                rows = [write for write in writes if write["property"] == name]
                if name == "last_modified":
                    # A marked update holds the literal as submitted text, even though
                    # six fractional digits also match HQ's storage format for a clock.
                    [literal] = [row for row in rows if row["value"]["term"]["kind"] == "literal"]
                    assert literal["reservedName"] and literal["value"]["term"] == {
                        "kind": "literal", "value": LITERAL_TIMESTAMP,
                    }
                    rows.remove(literal)
                # Only the Date question's opening-day write could be authored directly in Nova.
                kinds = [doc["fields"][row["value"]["term"]["uuid"]]["kind"] for row in rows]
                assert sorted(kinds) == ["date"] * (1 if name == "last_modified" else 2) + ["hidden", "int", "text"]
                for kind, row in zip(kinds, rows, strict=True):
                    assert row.get("reservedName", False) == (name != "date_opened" or kind != "date"), row


def _clock(name, **calculations):
    def add_clock(root, _form):
        [model] = root.xpath("//*[local-name()='model']")
        [data] = model.xpath("./*[local-name()='instance'][1]/*")
        for field, expression in {name: "now()", **calculations}.items():
            etree.SubElement(data, f"{{{etree.QName(data).namespace}}}{field}")
            bind = etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind", {
                "nodeset": f"/data/{field}", "calculate": expression,
            })
            if field == name:
                bind.set("type", "xsd:dateTime")

    return add_clock


def test_basic_close_and_child_keep_the_day_of_the_hidden_clock(hq, core_runner, editor_driver, tmp_path):
    """Closing the chosen case and creating a child each save a day from their own typed Hidden Value."""
    from corehq.apps.app_manager.models import ConditionalCaseUpdate

    def close(actions):
        actions["close_case"]["condition"] = _condition(type="always").to_json()

    def add_member(actions):
        child = _child("/data/member_name", reference_id="parent")
        child["case_properties"] = {"joined_on": ConditionalCaseUpdate(question_path="/data/recorded_at").to_json()}
        actions["subcases"] = [child]

    with hq_check(Configuration(privileges={"CHILD_CASES"})) as (unit, record):
        author = Authoring(unit, {}, "basic-hidden-days", editor_driver, unit.operation)
        app_id = _households(
            author, _source(("reason", "Reason for closing", "string")), _source(("member_name", "Member name", "string")),
        )
        _pages.new_case_module(author, app_id, name="Members", case_type="member")
        _pages.delete_form(author, app_id, 1, 0)
        ops.upload_form_source(author, app_id, 1, 0, _source(("note", "Member note", "string")), "member-follow-up")
        ops.builder_save(author, app_id, 1, 0)
        _pages.save_case_actions(author, app_id, 1, 0, updates={"note": "/data/note"})
        for position in (1, 2):
            ops.set_form_source(author, app_id, 0, position, _clock("recorded_at"), what="hidden visit clock")
        _pages.save_case_management(
            author, app_id, 0, 1, change=close,
            diff={"update_case": {"add": {"final_visit": [{"question_path": "/data/recorded_at", "update_mode": "always"}]}}},
        )
        _pages.save_case_management(author, app_id, 0, 2, change=add_member)
        forms = operations.held_app(unit, app_id).get_module(0).forms
        restore = casedata.restore(SEED, unit.domain)

        def observe(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            table = load_answer_table()
            table["novaKinds"]["member-name"] = ["Sam"]
            with admitted(core_runner, arrange(built.files, tmp_path / stage)) as installed:
                assert installed["admitted"], installed["problems"]
                trace = core_runner.session(
                    installed["app"], restore=restore, clock=CLOCK, answer_table=table,
                    question_kinds={"/data/member_name": "member-name"},
                )
            evidence = []
            for index, key in ((1, "final_visit"), (2, "joined_on")):
                [run] = [one for one in trace["runs"]
                         if (step := form_step(one)) and step.get("xmlns") == forms[index].xmlns]
                assert run["end"] == "submitted", run
                submission, tokens = unmarked_submission(run)
                payload = etree.fromstring(submission)
                assert datetime.fromisoformat(payload.findtext("{*}recorded_at")) == datetime.fromisoformat(CLOCK)
                [block] = [case for case in payload.iter(f"{CASE}case") if case.find(f"{CASE}update/{CASE}{key}") is not None]
                assert block.findtext(f"{CASE}update/{CASE}{key}") == DAY
                case_id = block.get("case_id")
                devices = etree.fromstring(form_step(run)["caseDb"].encode())
                [device] = [row for row in devices.findall("case")
                            if tokens.get(row.get("case_id"), row.get("case_id")) == case_id]
                saved_day = device.findtext(key)
                assert tokens.get(saved_day, saved_day) == DAY
                applied = operations.process_case_blocks(unit, submission, cases=casedata.hq_cases(SEED, unit.domain))
                assert applied.refusal is None, applied.refusal
                server = applied.touched[case_id].case
                assert server.case_json == {key: DAY}
                if key == "final_visit":
                    assert case_id == HOUSEHOLD and server.closed and device.get("status") == "closed"
                    assert set(applied.touched) == {HOUSEHOLD}
                else:
                    assert case_id != HOUSEHOLD and server.type == device.get("case_type") == "member"
                    assert server.name == device.findtext("case_name") == "Sam"
                    [link] = server.indices
                    assert (link.identifier, link.referenced_type) == ("parent", "household")
                    assert link.referenced_id == device.findtext("index/parent") == HOUSEHOLD
                    assert devices.find(f"case[@case_id='{HOUSEHOLD}']/joined_on") is None
                evidence.append({"submission": submission.decode(), "device": form_step(run)["caseDb"],
                                 "case": case_id, "properties": server.case_json})
            write_evidence(f"basic-hidden-days-{stage}-worker", evidence)

        _round_trip(author, app_id, "reason", observe, case_management=True)


def _worker_runs(unit, core_runner, built, directory, database, *, fixtures=(), **answers):
    """Run each command independently from the same restore on this build."""
    table = load_answer_table()
    table["novaKinds"].update({name: [value] for name, value in answers.items()})
    with admitted(core_runner, arrange(built.files, directory)) as installed:
        assert installed["admitted"], installed["problems"]
        trace = core_runner.session(
            installed["app"], restore=casedata.restore(database, unit.domain, fixtures), clock=CLOCK, answer_table=table,
            question_kinds={f"/data/{name}": name for name in answers},
        )
    return trace["runs"]


def _followups(unit, core_runner, built, directory, forms, database, **answers):
    runs = _worker_runs(unit, core_runner, built, directory, database, **answers)
    for form in forms[1:]:
        [run] = [one for one in runs if (step := form_step(one)) and step.get("xmlns") == form.xmlns]
        assert run["end"] == "submitted", run
        yield run


def _saved_values(unit, core_runner, run, database, expected, case_id=HOUSEHOLD):
    """Each submitted value must agree with local storage, HQ processing and a fresh sync."""
    submission, tokens = unmarked_submission(run)
    payload = etree.fromstring(submission)
    local = form_step(run)["caseDb"]
    [device] = etree.fromstring(local.encode()).findall(f"case[@case_id='{case_id}']")
    for key, value in expected.items():
        [block] = [case for case in payload.iter(f"{CASE}case") if case.find(f"{CASE}update/{CASE}{key}") is not None]
        assert block.get("case_id") == case_id
        [leaf] = block.findall(f"{CASE}update/{CASE}{key}")
        assert leaf.text == value
        stored = device.findtext(key)
        assert tokens.get(stored, stored) == value
    applied = operations.process_case_blocks(unit, submission, cases=casedata.hq_cases(database, unit.domain))
    assert applied.refusal is None, applied.refusal
    assert set(applied.touched) == {case_id}
    server = applied.touched[case_id].case
    sent, restored, evidence = _fresh_restore(unit, core_runner, server, case_id)
    for key, value in expected.items():
        assert sent.findtext(f"{CASE}update/{CASE}{key}") == restored.findtext(key) == value
    evidence.update({"submission": submission.decode(), "device": local, "opened": server.opened_on,
                     "properties": server.case_json})
    return payload, server, restored, evidence


def test_basic_integer_and_text_answers_keep_name_and_case_ids(hq, core_runner, editor_driver, tmp_path):
    """Numbers compare numerically. Choice codes, days, times and coordinates share the same text IDs."""
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from proof.matrix.bases.hq_questions import _question

    prior = "007"
    text = {"name": "007", "external_id": "0008", "location_id": "0009", "owner_id": "0010"}
    questions = {key: f"reported_{key}" for key in text}
    answers = {field: text[key] for key, field in questions.items()}
    submitted = answers.copy()

    def visit(field, label, kind, entry, value, *, choices=None, mode="edit", writes=None):
        """One answer supplies all four updates. Its own submitted value can differ from the case's."""
        def source(name):
            xform = XFormBuilder(name)
            # XFormBuilder writes xsd:decimal for decimal and no bind for geopoint.
            # Use the actual Form Builder types, as in hq_questions.kinds_source.
            if kind in {"decimal", "geopoint"}:
                _question(xform, field, label, bind_type="xsd:double" if kind == "decimal" else "geopoint")
            else:
                control = {"single_select": "select1", "multi_select": "select"}.get(kind, kind)
                xform.new_question(field, label, control, choices=choices)
            return xform.tostring(xml_declaration=True).decode("utf-8")

        answers[field] = entry
        submitted[field] = value
        return source, dict.fromkeys(text, field), kind, mode, dict.fromkeys(text, value) if writes is None else writes

    reported = _source(*[(field, label, "string") for field, label in zip(
        questions.values(), ("Household name", "Reference", "Location", "Owner"), strict=True,
    )])
    # HQ compares each child of the case. Only the owner is an attribute without
    # a matching child, so the owner update survives even when the digits agree.
    visits = (
        visit("visit_number", "Visit number", "int", "007", "7", mode="always"),
        (reported, questions, "text", "always", text),
        visit("same_number", "Confirm number", "int", "7", "7", writes={"owner_id": "7"}),
        visit("new_number", "Change number", "int", "008", "8"),
        visit("same_decimal", "Confirm reference", "decimal", "7.0", "7.0", writes={"owner_id": "7"}),
        # XPathEqExpr sees a change at 1e-10, then Recalculate.wrapData stores an integer.
        visit("near_decimal", "Adjust reference", "decimal", "7.0000000001", "7.0000000001",
              writes=dict.fromkeys(text, "7")),
        visit("new_decimal", "Change reference", "decimal", "007.25", "7.25"),
        visit("zone", "Zone", "single_select", "2", "7", choices={"5": "West", "7": "East"}),
        visit("shifts", "Shifts", "multi_select", "2 1", "evening morning",
              choices={"morning": "Morning", "evening": "Evening"}),
        visit("visit_day", "Visit date", "date", "2024-02-29", "2024-02-29"),
        visit("visit_time", "Visit time", "time", "06:15:18.125", "06:15:18.125"),
        visit("visit_point", "Visit location", "geopoint", "1.5 -2.75 0 4.259", "1.5 -2.75 0.0 4.25"),
    )
    guarded = {"text", "single_select", "multi_select", "geopoint"}
    with hq_check(Configuration(flags={"SAVE_ONLY_EDITED_FORM_FIELDS"})) as (unit, record):
        author = Authoring(unit, {}, "basic-household-identifiers", editor_driver, unit.operation)
        app_id = _households(author, *(source for source, *_ in visits))
        for index, (_, fields, _, mode, _) in enumerate(visits, 1):
            _pages.save_case_management(author, app_id, 0, index, diff={"update_case": {"add": {
                key: [{"question_path": f"/data/{field}", "update_mode": mode}] for key, field in fields.items()
            }}})

        def initial_case():
            # location_id lives on HQ's case itself, outside the custom properties.
            [case] = casedata.hq_cases(SEED, unit.domain)
            case.name = case.external_id = case.location_id = case.owner_id = prior
            return case

        def device_values(case):
            return {
                "name": case.findtext("case_name"), "external_id": case.get("external_id"),
                "location_id": case.findtext("location_id"), "owner_id": case.get("owner_id"),
            }

        def observe(stage):
            forms = operations.held_app(unit, app_id).get_module(0).forms
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            runs = _followups(
                unit, core_runner, built, tmp_path / stage, forms, replace(SEED, user_id=prior, cases=()),
                fixtures=[_sync_block(initial_case())], **answers,
            )
            evidence = []
            for form, run, (_, fields, kind, mode, writes) in zip(forms[1:], runs, visits, strict=True):
                updates = form.actions.update_case.update
                assert set(updates) == set(fields)
                assert {row.update_mode for row in updates.values()} == {mode}
                submission, _ = unmarked_submission(run)
                payload = etree.fromstring(submission)
                [block] = payload.iter(f"{CASE}case")
                assert block.get("case_id") == HOUSEHOLD
                for key, field in fields.items():
                    trim = stage != "source" and kind in guarded and key != "owner_id"
                    path = f"/data/nova_trimmed_{field}" if trim else f"/data/{field}"
                    assert updates[key].question_path == path
                    assert payload.findtext(f"{{*}}{field}") == submitted[field], submission
                    leaf = "case_name" if key == "name" else key
                    written = block.findall(f"{CASE}update/{CASE}{leaf}")
                    assert [item.text for item in written] == ([writes[key]] if key in writes else []), submission
                expected = {**dict.fromkeys(text, prior), **writes}
                local = form_step(run)["caseDb"]
                [device] = etree.fromstring(local.encode()).findall(f"case[@case_id='{HOUSEHOLD}']")
                assert device_values(device) == expected, local

                applied = operations.process_case_blocks(unit, submission, cases=[initial_case()])
                assert applied.refusal is None and set(applied.touched) == {HOUSEHOLD}, applied.refusal
                server = applied.touched[HOUSEHOLD].case
                received = {key: getattr(server, key) for key in expected}
                assert received == expected and server.case_json == {}
                # Read the processed case under the new owner. Visibility needs its own sync fixture.
                sent, restored, row = _fresh_restore(unit, core_runner, server, user_id=received["owner_id"])
                for key, value in expected.items():
                    part = "create" if key in {"name", "owner_id"} else "update"
                    leaf = "case_name" if key == "name" else key
                    assert sent.findtext(f"{CASE}{part}/{CASE}{leaf}") == value
                assert device_values(restored) == expected, row
                evidence.append({"submission": submission.decode(), "device": local, "hq": received, **row})
            write_evidence(f"basic-household-identifiers-{stage}", evidence)

        checked = ["0.0", *(f"0.{i}" for i, (_, _, kind, _, _) in enumerate(visits, 1) if kind in guarded)]
        for doc in _round_trip(author, app_id, "visit_number", observe, case_management=True, checked_names=checked):
            followups = doc["formOrder"][doc["moduleOrder"][0]][1:]
            for form, (_, fields, kind, mode, _) in zip(followups, visits, strict=True):
                [own] = doc["forms"][form]["caseOperations"]
                assert own["action"] == "own" and own["placement"] == {"kind": "basic", "slot": "own"}
                assert own.get("nameOnlyIfChanged", False) == (mode == "edit")
                assert own.get("ownerOnlyIfChanged", False) == (mode == "edit")
                assert all(write.get("onlyIfChanged", False) == (mode == "edit") for write in own["writes"])
                values = {write["property"]: write["value"] for write in own["writes"]}
                assert set(values) == {"external_id", "location_id"}
                values.update(name=own["name"], owner_id=own["owner"])
                for key, field_id in fields.items():
                    [field] = [item for item in doc["fields"].values() if item["id"] == field_id]
                    assert field["kind"] == kind
                    assert values[key] == {"kind": "term", "term": {"kind": "field", "uuid": field["uuid"]}}


def test_basic_registration_and_text_followup_share_external_id(hq, core_runner, editor_driver, tmp_path):
    """Both registration mappings save the ID to the new case's update. A follow-up keeps leading zeroes."""
    def opening_reference(actions):
        # The current Case Management tab only maps the name under open_case.
        # HQ still keeps this earlier spelling through a fresh save in both editors.
        actions["open_case"]["external_id"] = "/data/parts"

    with hq_check(Configuration()) as (unit, record):
        author = Authoring(unit, {}, "registration-identifiers", editor_driver, unit.operation)
        app_id = _households(author, _source(("reported", "Reported reference", "string")))
        _pages.save_case_actions(author, app_id, 0, 1, updates={"external_id": "/data/reported"})
        for index, source in enumerate((
            _source(("numbered", "Household name", "string"), ("number", "Reference", "int")),
            _source(("tagged", "Household name", "string"),
                    ("parts", "Tags", "select", {"lake": "Lakeside", "hill": "Hilltop"})),
        ), 2):
            _pages.new_form(author, app_id, 0, case_action="open")
            ops.upload_form_source(author, app_id, 0, index, source, f"registration-reference-{index}")
            ops.builder_save(author, app_id, 0, index)
        _pages.save_case_actions(
            author, app_id, 0, 2, name_path="/data/numbered", updates={"external_id": "/data/number"},
        )
        _pages.save_case_management(author, app_id, 0, 3, change=opening_reference, diff={
            "open_case": {"add": [{"question_path": "/data/tagged", "update_mode": "always"}]},
        })
        writers = (
            ("reported", "text", "007", SEED.cases[0].name),
            ("number", "int", "7", "Numbered home"),
            ("parts", "multi_select", "hill lake", "Tagged home"),
        )

        def observe(stage):
            forms = operations.held_app(unit, app_id).get_module(0).forms
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            runs = _followups(
                unit, core_runner, built, tmp_path / stage, forms, SEED,
                reported="007", numbered="Numbered home", number="007", tagged="Tagged home", parts="2 1",
            )
            evidence = []
            for form, run, (field, _, expected, name) in zip(forms[1:], runs, writers, strict=True):
                actions = form.actions
                updates = actions.update_case.update
                if stage == "source" and field == "parts":
                    assert actions.open_case.external_id == "/data/parts" and "external_id" not in updates
                else:
                    assert not actions.open_case.external_id and set(updates) == {"external_id"}
                    direct = stage == "source" or field == "number"
                    path = f"/data/{field}" if direct else f"/data/nova_trimmed_{field}"
                    assert updates["external_id"].question_path == path
                submission, tokens = unmarked_submission(run)
                payload = etree.fromstring(submission)
                assert payload.findtext(f"{{*}}{field}") == expected
                [block] = payload.iter(f"{CASE}case")
                case_id = block.get("case_id")
                if field == "reported":
                    assert case_id == HOUSEHOLD and block.find(f"{CASE}create") is None
                else:
                    assert case_id and case_id != HOUSEHOLD
                    assert block.findtext(f"{CASE}create/{CASE}case_name") == name
                    assert block.find(f"{CASE}create/{CASE}external_id") is None
                [leaf] = block.findall(f"{CASE}update/{CASE}external_id")
                assert leaf.text == expected, submission
                local = form_step(run)["caseDb"]
                [device] = [row for row in etree.fromstring(local.encode()).findall("case")
                            if tokens.get(row.get("case_id"), row.get("case_id")) == case_id]
                assert device.get("external_id") == expected, local
                applied = operations.process_case_blocks(unit, submission, cases=casedata.hq_cases(SEED, unit.domain))
                assert applied.refusal is None and set(applied.touched) == {case_id}, applied.refusal
                server = applied.touched[case_id].case
                assert (server.name, server.external_id, server.case_json) == (name, expected, {})
                sent, restored, row = _fresh_restore(unit, core_runner, server, case_id)
                assert sent.findtext(f"{CASE}update/{CASE}external_id") == restored.get("external_id") == expected
                evidence.append({"submission": submission.decode(), "device": local, "hq": server.external_id, **row})
            write_evidence(f"registration-identifiers-{stage}", evidence)

        def check_places(places):
            checked = places["case-names-checked"]
            assert "/form/0.2/xform/data/number" not in checked
            assert "/form/0.3/xform/data/parts" in checked
            assert "/form/0.3/xform/data/nova_trimmed_parts" in checked
            assert "/form/0.3/actions/open_case/external_id" in places["case-settings-respelled"]

        for doc in _round_trip(
            author, app_id, "parts", observe, case_management=True,
            checked_names=("0.0", "0.1", "0.2", "0.3"), check_places=check_places,
        ):
            forms = doc["formOrder"][doc["moduleOrder"][0]][1:]
            for form_id, (field, kind, _, _) in zip(forms, writers, strict=True):
                form = doc["forms"][form_id]
                assert form["type"] == ("followup" if field == "reported" else "registration")
                [own] = form["caseOperations"]
                assert own["action"] == "own" and own["placement"] == {"kind": "basic", "slot": "own"}
                if form["type"] == "registration":
                    name = doc["fields"][own["name"]["term"]["uuid"]]
                    assert name["kind"] == "text" and name["id"] == ("numbered" if field == "number" else "tagged")
                [question] = [item for item in doc["fields"].values() if item["id"] == field]
                assert question["kind"] == kind
                assert own["writes"] == [{
                    "property": "external_id",
                    "value": {"kind": "term", "term": {"kind": "field", "uuid": question["uuid"]}},
                }]


def test_mixed_hidden_clock_and_offset_text_reach_the_generated_case_read(hq, core_runner, editor_driver, tmp_path):
    """Only the clock becomes a day. A second write reads the generated leaf before HQ normalizes timestamps."""
    from proof.matrix.variants.questions import MENU_CASE, _block, _replaced, _with_blocks

    offset = "2025-04-06T04:54:47.125+05:30"
    normalized = "2025-04-05T23:24:47.125000Z"
    assert datetime.fromisoformat(offset) == datetime.fromisoformat(CLOCK)
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE"})) as (unit, record):
        author = Authoring(unit, {}, "mixed-visit-clock", editor_driver, unit.operation)
        app_id = _households(author, _source(("note", "Visit note", "string")))
        original = operations.held_app(unit, app_id).get_module(0).get_form(1).source
        calculation = "if(/data/note = 'clock', now(), /data/note)"

        def visit_source(_name):
            seen = "concat('seen=', /data/nova_operations/visit/case/update/visit_mark)"
            block = _block(
                "visit", "household", "<update><visit_mark/><seen_copy/></update>", MENU_CASE,
                [
                    ("update/visit_mark", 'calculate="/data/recorded_at"'),
                    ("update/seen_copy", f'calculate="{seen}"'),
                ],
            )
            source = _with_blocks(
                original, [block], data_before="<note />", binds_before="<itext>", group_after="<h:body>",
            )
            hidden = f'<bind nodeset="/data/recorded_at" type="xsd:dateTime" calculate="{calculation}"/>'
            return _replaced(source, [
                ("<note />", "<note /><recorded_at />", 1),
                ("<itext>", hidden + "<itext>", 1),
            ])

        # Require an actual form-page upload. An imported attachment alone cannot prove HQ accepted this source.
        ops.upload_form_source(author, app_id, 0, 1, visit_source, "mixed-visit-clock")

        def observe(stage):
            forms = operations.held_app(unit, app_id).get_module(0).forms
            if stage == "source":
                source = etree.fromstring(forms[1].source.encode())
                [bind] = source.xpath("//*[local-name()='bind'][@nodeset='/data/recorded_at']")
                assert (bind.get("type"), bind.get("calculate")) == ("xsd:dateTime", calculation)
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            evidence = []
            for branch, answer, local_value, received in (
                ("clock", "clock", DAY, DAY),
                ("text", offset, offset, normalized),
            ):
                [run] = _followups(unit, core_runner, built, tmp_path / stage / branch, forms, SEED, note=answer)
                submission, tokens = unmarked_submission(run)
                payload = etree.fromstring(submission)
                assert payload.findtext("{*}note") == answer
                hidden = payload.findtext("{*}recorded_at")
                if branch == "clock":
                    assert datetime.fromisoformat(hidden) == datetime.fromisoformat(CLOCK)
                else:
                    assert hidden == offset
                [block] = [case for case in payload.iter(f"{CASE}case")
                           if case.find(f"{CASE}update/{CASE}visit_mark") is not None]
                assert block.get("case_id") == HOUSEHOLD
                local = form_step(run)["caseDb"]
                [device] = etree.fromstring(local.encode()).findall(f"case[@case_id='{HOUSEHOLD}']")
                copy = f"seen={local_value}"
                for key, value in {"visit_mark": local_value, "seen_copy": copy}.items():
                    [leaf] = block.findall(f"{CASE}update/{CASE}{key}")
                    assert leaf.text == value, submission
                    [stored] = device.findall(key)
                    assert _replace_all(stored.text, tokens) == value, local

                applied = operations.process_case_blocks(unit, submission, cases=casedata.hq_cases(SEED, unit.domain))
                assert applied.refusal is None and set(applied.touched) == {HOUSEHOLD}, applied.refusal
                server = applied.touched[HOUSEHOLD].case
                assert server.case_json == {"visit_mark": received, "seen_copy": copy}
                sent, restored, row = _fresh_restore(unit, core_runner, server)
                for key, value in server.case_json.items():
                    assert sent.findtext(f"{CASE}update/{CASE}{key}") == restored.findtext(key) == value
                evidence.append({"answer": answer, "submission": submission.decode(), "device": local,
                                 "properties": server.case_json, **row})
            write_evidence(f"mixed-visit-clock-{stage}-worker", evidence)

        for doc in _round_trip(author, app_id, "note", observe):
            [clock] = [field for field in doc["fields"].values() if field["id"] == "recorded_at"]
            assert (clock["kind"], clock["answerType"]) == ("hidden", "datetime")
            [writer] = [op for form in doc["forms"].values() for op in form.get("caseOperations", [])
                        if any(write["property"] == "visit_mark" for write in op.get("writes", []))]
            writes = {write["property"]: write for write in writer["writes"]}
            assert len(writer["writes"]) == 2 and set(writes) == {"visit_mark", "seen_copy"}
            assert writes["visit_mark"]["untypedAnswer"] is True
            assert writes["visit_mark"]["value"] == {
                "kind": "term", "term": {"kind": "field", "uuid": clock["uuid"]},
            }
            # Reading the clock directly in concat() would also print a day. Require the actual transaction read.
            copy = writes["seen_copy"]["value"]
            assert copy["kind"] == "concat"
            node = copy["parts"][1]["term"]["node"]
            assert node["kind"] == "form-case-effect" and node["operation"] == writer["uuid"]
            assert node["facet"] == {"role": "property", "name": "visit_mark"}


def _shared_visit(author, same_menu):
    """The same Advanced form updates a member or a household. Only households have another writer."""
    from corehq.apps.app_manager.models import ConditionalCaseUpdate, LoadUpdateAction
    from proof.matrix.bases.hq_advanced import new_advanced_module

    app_id = _households(author, _source(("reported", "Visit as reported", "string")))
    _pages.save_case_actions(author, app_id, 0, 1, updates={"seen_on": "/data/reported"})
    new_advanced_module(author, app_id, "Member visits")
    if not same_menu:
        new_advanced_module(author, app_id, "Shared visits")
    menu, index = (1, 1) if same_menu else (2, 0)
    parent = ops.upload_form_source(
        author, app_id, 1, 0, _source(("recorded", "Visit time", "dateTime")), "member-visit",
    )
    _pages.new_form(author, app_id, menu, form_type="shadow")
    if not same_menu:
        _pages.delete_form(author, app_id, menu, 0)
    _pages.save_form_attributes(author, app_id, menu, index, [
        ("name", "Visit a household"), ("shadow_parent", parent),
    ], "shared household visit")

    def configure(app):
        households, members = app.get_module(0), app.get_module(1)
        shared = app.get_module(menu)
        members.case_type = shared.case_type = "member"
        members.get_form(0).actions.load_update_cases = [
            LoadUpdateAction(
                case_tag="load_member0", case_type="member", details_module=members.unique_id,
                case_properties={"seen_on": ConditionalCaseUpdate(question_path="/data/recorded")},
            ),
        ]
        # ShadowForm._merge_actions inherits the write by tag from the parent.
        shared.get_form(index).extra_actions.load_update_cases = [
            LoadUpdateAction(case_tag="load_member0", case_type="household", details_module=households.unique_id),
        ]

    _pages.change_app_model(author, app_id, "shared visit loads", configure)
    return app_id


@pytest.mark.parametrize("same_menu", [False, True], ids=["separate", "siblings"])
def test_shared_visit_saves_a_day_beside_a_household_timestamp(hq, core_runner, editor_driver, tmp_path, same_menu):
    """Only the replacement load shares its property with a form that saves the full timestamp."""
    member = replace(SEED.cases[0], case_id="selected-member", case_type="member", name="Selected member")
    database = replace(SEED, cases=(*SEED.cases, member))
    moment = "2024-09-08T16:12:03.125Z"
    reported = "2024-09-08T16:12:03.125000Z"  # The same instant in HQ's stored spelling.
    day = "2024-09-08"
    with hq_check(Configuration()) as (unit, record):
        label = "sibling-visit-dates" if same_menu else "shared-visit-dates"
        author = Authoring(unit, {}, label, editor_driver, unit.operation)
        app_id = _shared_visit(author, same_menu)

        def observe(stage):
            app = operations.held_app(unit, app_id)
            households, members = app.get_module(0), app.get_module(1)
            ordinary = households.get_form(1)
            parent = members.get_form(0)
            entry = members.get_form(1) if same_menu else app.get_module(2).get_form(0)
            assert entry.shadow_parent_form_id == parent.unique_id and entry.xmlns == parent.xmlns
            assert ordinary.actions.update_case.update["seen_on"].question_path == "/data/reported"
            [original] = parent.actions.load_update_cases
            [replacement] = entry.extra_actions.load_update_cases
            assert original.case_tag == replacement.case_tag == "load_member0"
            assert (original.case_type, original.details_module) == ("member", members.unique_id)
            assert (replacement.case_type, replacement.details_module) == ("household", households.unique_id)
            assert original.case_properties["seen_on"].question_path == "/data/recorded"
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            runs = _worker_runs(unit, core_runner, built, tmp_path / stage, database, recorded=moment, reported=reported)
            evidence = []
            # CommCareSession.getDataNeededByAllEntries asks for the shared datum before
            # either command when they are siblings. The first entry supplies the list.
            replacement_case = member if same_menu else SEED.cases[0]
            for command, form, question, case, expected in (
                ("m1-f0", parent, "recorded", member, day),
                ("m1-f1" if same_menu else "m2-f0", entry, "recorded", replacement_case, day),
                ("m0-f1", ordinary, "reported", SEED.cases[0], reported),
            ):
                [run] = [one for one in runs if command in commands(one)]
                assert run["end"] == "submitted" and form_step(run)["xmlns"] == form.xmlns, run
                payload, server, _, row = _saved_values(
                    unit, core_runner, run, database, {"seen_on": expected}, case.case_id,
                )
                assert datetime.fromisoformat(payload.findtext(f"{{*}}{question}")) == datetime.fromisoformat(moment)
                assert server.type == case.case_type and server.case_json == {"seen_on": expected}
                evidence.append({"command": command, "script": run["script"], **row})
            write_evidence(f"{label}-{stage}-worker", evidence)

        for doc in _round_trip(author, app_id, "recorded", observe, case_management=True):
            types = {case["name"]: prop.get("data_type", "text") for case in doc["caseTypes"]
                     for prop in case["properties"] if prop["name"] == "seen_on"}
            assert types == {"member": "date", "household": "text"}
            [shared] = [form["shadowOf"] for form in doc["forms"].values() if form.get("shadowOf")]
            [choice] = shared["selections"]
            assert (choice["kind"], choice["caseType"]) == ("replace", "household")
            fields = {field["id"]: field for field in doc["fields"].values()}
            assert (fields["recorded"]["kind"], fields["reported"]["kind"]) == ("datetime", "text")
            writes = [(form_id, write["value"]) for form_id, form in doc["forms"].items()
                      for op in form.get("caseOperations", []) for write in op.get("writes", [])
                      if write["property"] == "seen_on"]
            [converted] = [value for form_id, value in writes if form_id == shared["form"]]
            [direct] = [value for form_id, value in writes if form_id != shared["form"]]
            assert converted == {
                "kind": "date-coerce",
                "value": {"kind": "term", "term": {"kind": "field", "uuid": fields["recorded"]["uuid"]}},
            }
            assert direct == {"kind": "term", "term": {"kind": "field", "uuid": fields["reported"]["uuid"]}}


def _assert_basic_opening_key_refused(unit, app_id, record):
    """Give HQ the same clock as a Basic action on a copy of the working form."""
    from corehq.apps.app_manager.models import ConditionalCaseUpdate

    with unit.fork(), build_seams():
        app = operations.held_app(unit, app_id)
        action = app.get_module(0).get_form(0).actions.update_case
        action.condition.type = "always"
        action.update = {"date_opened": ConditionalCaseUpdate(question_path="/data/stamp")}
        built = operations.build(app, record)
        assert [(error.get("type"), error.get("word")) for error in built.errors] == [
            ("update_case uses reserved word", "date_opened"),
        ], built.errors


@pytest.mark.parametrize("own", [False, True], ids=["additional", "own"])
def test_hidden_opening_instant_survives_edit_and_republish(hq, core_runner, editor_driver, tmp_path, own):
    """An older unmarked clock saves its whole instant. Only the fresh sync gives Core a calendar day."""
    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    document = corpus_document("targeted-own-opening-instant") if own else corpus_document("targeted-opening-instant")
    witness = document.id.removeprefix("targeted-")
    export = document.exports["minimum"]
    update = document.edit.exports["minimum"].update
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    [patient] = database.cases
    # Seed before the fixed device clock, keeping the witness's own case and values.
    database = replace(database, cases=(replace(patient, opened_on=INITIAL, modified_on=INITIAL),))
    with hq_check(export.configuration.hq()) as (unit, record):
        author = Authoring(unit, {}, document.id, editor_driver, unit.operation)
        with author.step("opening-instant-create"):
            app_id, refusal, _ = publish.create(unit, export)
        assert refusal is None, refusal
        original = operations.held_app(unit, app_id).get_module(0).get_form(0)

        def checked(stage, prompt):
            form = operations.held_app(unit, app_id).get_module(0).get_form(0)
            assert (form.unique_id, form.xmlns) == (original.unique_id, original.xmlns)
            assert "date_opened" not in form.actions.update_case.update
            if own:
                assert "phone" not in form.actions.update_case.update
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-0/forms-0.xml"])
            assert prompt in xml.xpath("//*[local-name()='value']/text()")
            runs = _worker_runs(unit, core_runner, built, tmp_path / stage, database, contact_number="321")
            [run] = [one for one in runs if (step := form_step(one)) and step.get("xmlns") == form.xmlns]
            step = form_step(run)
            submission, _ = unmarked_submission(run)
            root = etree.fromstring(submission)
            [block] = [case for case in root.iter(f"{CASE}case")
                       if case.find(f"{CASE}update/{CASE}date_opened") is not None]
            assert block.get("case_id") == patient.case_id
            if own:
                assert block.findtext(f"{CASE}update/{CASE}phone") == "321"
            assert datetime.fromisoformat(root.findtext("{*}stamp")) == datetime.fromisoformat(CLOCK)
            assert block.findtext(f"{CASE}update/{CASE}date_opened") == "2025-04-05T23:24:47.125000Z"
            # The submission exists even though Core cannot materialize its local DateData.
            assert run["end"] == "end-of-form-navigation-failed", run
            assert step["error"]["class"] == "java.lang.NullPointerException"
            assert "IAnswerData" in step["error"]["message"]
            applied = operations.process_case_blocks(unit, submission, cases=casedata.hq_cases(database, unit.domain))
            assert applied.refusal is None and set(applied.touched) == {patient.case_id}, applied.refusal
            server = applied.touched[patient.case_id].case
            assert server.opened_on == datetime.fromisoformat(CLOCK)
            assert server.case_json == {"phone": "321"} and not server.closed
            sent, restored, evidence = _fresh_restore(unit, core_runner, server, patient.case_id)
            assert sent.findtext(f"{CASE}update/{CASE}date_opened") == restored.findtext("date_opened") == DAY
            assert restored.findtext("phone") == "321"
            write_evidence(f"{witness}-{stage}", {
                **evidence, "submitted": submission.decode(), "opened": server.opened_on, "worker": step,
            })

        checked("first", "Phone")
        if own:
            _assert_basic_opening_key_refused(unit, app_id, record)
        with author.step("opening-instant-update"):
            refusal, _ = publish.update(unit, app_id, update, "B-edit")
        assert refusal is None, refusal
        checked("edited", "Current phone")
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and saved.stored_source and not saved.page_errors, saved
        checked("saved", "Current phone")

        label = "Confirm patient phone"
        review = republish_linked_form(
            author, BASE, app_id, 0, 0, "/data/contact_number", document.id,
            first_edit=(label, {"label": {"parts": [{"kind": "text", "text": label}]}}),
        )
        checked("republished", label)
        changed = review()
        [stamp] = [field for field in changed["fields"].values() if field["id"] == "stamp"]
        [write] = [write for form in changed["forms"].values() for op in form.get("caseOperations", [])
                   for write in op.get("writes", []) if write["property"] == "date_opened"]
        assert "reservedName" not in write and write["value"] == {
            "kind": "term", "term": {"kind": "field", "uuid": stamp["uuid"]},
        }, write


def test_calculated_and_formatted_opening_days_stay_unmarked(hq, core_runner, editor_driver, tmp_path):
    """Both Save to Case calculations supply an opening day directly, including the ISO text result."""
    from proof.matrix.variants.questions import MENU_CASE, _block, _with_blocks

    def calculate(_root, form):
        question, expression = ("note", "today()") if form.id == 1 else ("reason", "format-date(today(), '%Y-%m-%d')")
        block = _block(
            "opened", "household", "<update><date_opened/></update>", MENU_CASE,
            [("update/date_opened", f'calculate="{expression}"')],
        )
        return _with_blocks(
            form.source, [block], data_before=f"<{question} />", binds_before="<itext>", group_after="<h:body>",
        )

    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE"})) as (unit, record):
        author = Authoring(unit, {}, "calculated-opening-days", editor_driver, unit.operation)
        app_id = _households(author, _source(("note", "Visit note", "string")), _source(("reason", "Reason", "string")))
        for index in (1, 2):
            ops.set_form_source(author, app_id, 0, index, calculate, what="calculated opening day")

        def observe(stage):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            forms = operations.held_app(unit, app_id).get_module(0).forms
            [calculated, formatted] = _followups(unit, core_runner, built, tmp_path / stage, forms, SEED)
            evidence = []
            for run in (calculated, formatted):
                _, server, _, row = _saved_values(unit, core_runner, run, SEED, {"date_opened": DAY})
                assert server.opened_on == datetime.fromisoformat(f"{DAY}T00:00:00Z")
                assert server.case_json == {}
                evidence.append(row)
            write_evidence(f"calculated-opening-days-{stage}-worker", evidence)

        for doc in _round_trip(author, app_id, "note", observe):
            writes = [write for form in doc["forms"].values() for operation in form.get("caseOperations", [])
                      for write in operation.get("writes", []) if write["property"] == "date_opened"]
            assert sorted(write["value"]["kind"] for write in writes) == ["format-date", "today"]
            assert all("reservedName" not in write for write in writes), writes


def test_mixed_hidden_clock_saves_opening_and_visit_days(hq, core_runner, editor_driver, tmp_path):
    """The two untyped case leaves read one Hidden Value whether its calculation returns ISO text or a date."""
    from proof.matrix.variants.questions import MENU_CASE, _block, _replaced, _with_blocks

    calculation = "if(/data/note = 'text', format-date(today(), '%Y-%m-%d'), today())"
    days = {"date_opened": DAY, "visit_day": DAY}
    with hq_check(Configuration(privileges={"VELLUM_SAVE_TO_CASE"})) as (unit, record):
        author = Authoring(unit, {}, "mixed-opening-and-visit-days", editor_driver, unit.operation)
        app_id = _households(author, _source(("note", "Visit note", "string")))
        original = operations.held_app(unit, app_id).get_module(0).get_form(1).source

        def visit_source(_name):
            block = _block(
                "visit", "household", "<update><date_opened/><visit_day/></update>", MENU_CASE,
                [(f"update/{key}", 'calculate="/data/stamp"') for key in days],
            )
            source = _with_blocks(
                original, [block], data_before="<note />", binds_before="<itext>", group_after="<h:body>",
            )
            hidden = f'<bind nodeset="/data/stamp" type="xsd:dateTime" calculate="{calculation}"/>'
            return _replaced(source, [
                ("<note />", "<note /><stamp />", 1),
                ("<itext>", hidden + "<itext>", 1),
            ])

        ops.upload_form_source(author, app_id, 0, 1, visit_source, author.base)

        def observe(stage):
            forms = operations.held_app(unit, app_id).get_module(0).forms
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-0/forms-1.xml"])
            [stamp] = xml.xpath("//*[local-name()='bind' and @nodeset='/data/stamp']")
            assert stamp.get("type") == "xsd:dateTime"
            if stage == "source":
                assert stamp.get("calculate") == calculation
            for key in days:
                path = f"/data/nova_operations/visit/case/update/{key}"
                [leaf] = xml.xpath("//*[local-name()='bind' and @nodeset=$path]", path=path)
                assert leaf.get("calculate") == "/data/stamp" and leaf.get("type") is None
            evidence = []
            for answer in ("text", "date"):
                [run] = _followups(unit, core_runner, built, tmp_path / stage / answer, forms, SEED, note=answer)
                payload, server, _, row = _saved_values(unit, core_runner, run, SEED, days)
                assert payload.findtext("{*}note") == answer
                stamp_value = payload.findtext("{*}stamp")
                midnight = datetime.fromisoformat(f"{DAY}T00:00:00Z")
                if answer == "text":
                    assert stamp_value == DAY
                else:
                    assert datetime.fromisoformat(stamp_value) == midnight
                assert server.opened_on == midnight
                assert server.case_json == {"visit_day": DAY}
                evidence.append({"answer": answer, **row})
            write_evidence(f"{author.base}-{stage}-worker", evidence)

        for doc in _round_trip(author, app_id, "note", observe):
            [stamp] = [field for field in doc["fields"].values() if field["id"] == "stamp"]
            assert (stamp["kind"], stamp["answerType"]) == ("hidden", "datetime")
            value = stamp["calculate"]
            assert (value["kind"], value["then"]["kind"], value["else"]["kind"]) == ("if", "format-date", "today")
            [writer] = [op for form in doc["forms"].values() for op in form.get("caseOperations", [])
                        if any(write["property"] == "date_opened" for write in op.get("writes", []))]
            writes = {write["property"]: write for write in writer["writes"]}
            assert len(writer["writes"]) == 2 and set(writes) == set(days)
            assert writes["date_opened"]["reservedName"] is True
            assert writes["visit_day"]["untypedAnswer"] is True
            for write in writes.values():
                assert write["value"] == {"kind": "term", "term": {"kind": "field", "uuid": stamp["uuid"]}}


@pytest.mark.parametrize("mode", ["bare", "formatted"])
def test_preload_only_hidden_clock_saves_opening_day_or_instant(hq, core_runner, editor_driver, tmp_path, mode):
    """A preload alone supplies the clock. The untyped case row decides whether Core writes its day or the instant."""
    from corehq.apps.app_manager.models import PreloadAction
    from proof.editors.test_first_advanced_parent_write import republish_linked_form

    document = corpus_document("targeted-opening-instant")
    export = document.exports["minimum"]
    prior = "2023-03-10T15:45:00.000000Z"
    day = prior[:10]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    [patient] = database.cases
    patient = replace(
        patient, opened_on=INITIAL, modified_on=INITIAL, properties=(*patient.properties, ("prior_moment", prior)),
    )
    database = replace(database, cases=(patient,))

    def preload_only(root, _form):
        # Keep the exact formatter Nova published, or use Vellum's direct question reference.
        [clock] = root.xpath("//*[local-name()='bind' and @nodeset='/data/stamp']")
        assert clock.get("calculate") == "now()"
        del clock.attrib["calculate"]
        path = "/data/nova_operations/review/case/update/date_opened"
        [row] = root.xpath("//*[local-name()='bind' and @nodeset=$path]", path=path)
        assert row.get("type") is None
        assert "format-date(coalesce(/data/stamp, '')" in row.get("calculate")
        if mode == "bare":
            row.set("calculate", "/data/stamp")

    def load_previous(app):
        app.get_module(0).get_form(0).actions.case_preload = PreloadAction(preload={"/data/stamp": "prior_moment"})

    with hq_check(export.configuration.hq()) as (unit, record):
        author = Authoring(unit, {}, f"preloaded-opening-{mode}", editor_driver, unit.operation)
        with author.step("create-opening-clock"):
            app_id, refusal, _ = publish.create(unit, export)
        assert refusal is None, refusal
        ops.set_form_source(author, app_id, 0, 0, preload_only, what="opening clock without a calculation")
        _pages.change_app_model(author, app_id, "preload-opening-clock", load_previous)

        def observe(stage):
            form = operations.held_app(unit, app_id).get_module(0).get_form(0)
            assert form.actions.case_preload.preload["/data/stamp"] == "prior_moment"
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-0/forms-0.xml"])
            [opening] = xml.xpath("//*[local-name()='setvalue' and @ref='/data/stamp']")
            assert opening.get("event") == "xforms-ready"
            [clock] = xml.xpath("//*[local-name()='bind' and @nodeset='/data/stamp']")
            assert clock.get("type") == "xsd:dateTime" and clock.get("calculate") is None
            [stamp] = xml.xpath("//*[local-name()='instance'][1]/*[local-name()='data']/*[local-name()='stamp']")
            assert not stamp.text
            runs = _worker_runs(unit, core_runner, built, tmp_path / stage, database, contact_number="321")
            [run] = [one for one in runs if (step := form_step(one)) and step.get("xmlns") == form.xmlns]
            if mode == "bare":
                assert run["end"] == "submitted", run
                payload, server, restored, evidence = _saved_values(
                    unit, core_runner, run, database, {"date_opened": day, "phone": "321"}, patient.case_id,
                )
                assert server.opened_on == datetime.fromisoformat(f"{day}T00:00:00Z")
            else:
                # HQ accepts the whole instant. Core needs a sync before it can read the case's opening day.
                assert run["end"] == "end-of-form-navigation-failed", run
                error = form_step(run)["error"]
                assert error["class"] == "java.lang.NullPointerException" and "IAnswerData" in error["message"]
                submission, _ = unmarked_submission(run)
                payload = etree.fromstring(submission)
                [opened] = payload.iter(f"{CASE}date_opened")
                assert opened.text == prior
                applied = operations.process_case_blocks(unit, submission, cases=casedata.hq_cases(database, unit.domain))
                assert applied.refusal is None and set(applied.touched) == {patient.case_id}, applied.refusal
                server = applied.touched[patient.case_id].case
                assert server.opened_on == datetime.fromisoformat(prior)
                sent, restored, evidence = _fresh_restore(unit, core_runner, server, patient.case_id)
                assert sent.findtext(f"{CASE}update/{CASE}date_opened") == restored.findtext("date_opened") == day
                evidence.update({"submission": submission.decode(), "opened": server.opened_on, "error": error})
            assert datetime.fromisoformat(payload.findtext("{*}stamp")) == datetime.fromisoformat(prior)
            assert server.case_json == {"prior_moment": prior, "phone": "321"} and not server.closed
            assert restored.findtext("phone") == "321" and restored.findtext("prior_moment") == prior
            write_evidence(f"{author.base}-{stage}", evidence)

        observe("source")
        saved = ops.builder_save(author, app_id, 0, 0)
        assert saved.loaded and saved.saved and saved.stored_source and not saved.page_errors, saved
        observe("saved")
        label = "Confirm patient phone"
        review = republish_linked_form(
            author, BASE, app_id, 0, 0, "/data/contact_number", author.base,
            first_edit=(label, {"label": {"parts": [{"kind": "text", "text": label}]}}),
        )
        observe("republished")
        doc = review()
        [clock] = [field for field in doc["fields"].values() if field["id"] == "stamp"]
        assert clock["kind"] == "hidden" and clock["answerType"] == "datetime"
        assert "calculate" not in clock and "default_value" not in clock
        [form] = doc["forms"].values()
        [opening] = form["openingAssignments"]
        assert opening["field"] == clock["uuid"] and opening["property"] == "prior_moment"
        assert opening["source"]["kind"] == "own"
        [write] = [row for op in form["caseOperations"] for row in op.get("writes", [])
                   if row["property"] == "date_opened"]
        answer = {"kind": "term", "term": {"kind": "field", "uuid": clock["uuid"]}}
        assert "reservedName" not in write
        assert write["value"] == ({"kind": "date-coerce", "value": answer} if mode == "bare" else answer)


def test_preloaded_hidden_clock_and_datetime_question_each_save_their_day(hq, core_runner, editor_driver, tmp_path):
    """Core recalculates the preloaded clock. Beside its day, dates share properties with a Boolean and its copy."""
    from corehq.apps.app_manager.models import PreloadAction

    def load_previous(app):
        app.get_module(0).get_form(1).actions.case_preload = PreloadAction(preload={"/data/seen": "prior_moment"})

    prior = "2023-03-10T15:45:00.000000Z"
    entered = "2024-09-08T16:12:03.125Z"
    database = replace(SEED, cases=(replace(SEED.cases[0], properties=(("prior_moment", prior),)),))
    with hq_check(Configuration()) as (unit, record):
        author = Authoring(unit, {}, "loaded-clock-days", editor_driver, unit.operation)
        app_id = _households(
            author,
            _source(("note", "Visit note", "string"), ("flag", "Was the visit confirmed?", "string")),
            _source(("entered", "Visit time", "dateTime"), ("planned", "Planned day", "date"),
                    ("completed", "Actual day", "date")),
        )
        ops.set_form_source(
            author, app_id, 0, 1, _clock("seen", confirmed="/data/flag = 'yes'", copied="/data/confirmed"),
            what="hidden visit clock and confirmation",
        )
        # Each mixed destination needs its own evidence from the Hidden Value that writes it.
        mappings = [
            {"seen_on": "/data/seen", "visit_plan": "/data/confirmed", "visit_result": "/data/copied"},
            {"seen_on": "/data/entered", "visit_plan": "/data/planned", "visit_result": "/data/completed"},
        ]
        for index, updates in enumerate(mappings, start=1):
            _pages.save_case_actions(author, app_id, 0, index, updates=updates)
        _pages.change_app_model(author, app_id, "prior-moment-preload", load_previous)

        def observe(stage):
            forms = operations.held_app(unit, app_id).get_module(0).forms
            assert forms[1].actions.case_preload.preload["/data/seen"] == "prior_moment"
            assert [{key: update.question_path for key, update in form.actions.update_case.update.items()}
                    for form in forms[1:]] == mappings
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            xml = etree.fromstring(built.files["modules-0/forms-1.xml"])
            [opening] = xml.xpath("//*[local-name()='setvalue' and @ref='/data/seen']")
            assert opening.get("event") == "xforms-ready"
            [bind] = xml.xpath("//*[local-name()='bind' and @nodeset='/data/seen']")
            assert bind.get("type") == "xsd:dateTime" and bind.get("calculate") == "now()"
            evidence = []
            for flag, digit, planned, completed in (
                ("yes", "1", "2024-02-29", "2024-03-01"),
                ("no", "0", "2023-12-31", "2024-01-01"),
            ):
                hidden, dated = _followups(
                    unit, core_runner, built, tmp_path / stage / flag, forms, database,
                    entered=entered, flag=flag, planned=planned, completed=completed,
                )
                for run, field, instant, plan, result in (
                    (hidden, "seen", CLOCK, digit, digit),
                    (dated, "entered", entered, planned, completed),
                ):
                    expected = {"seen_on": instant[:10], "visit_plan": plan, "visit_result": result}
                    payload, server, restored, row = _saved_values(unit, core_runner, run, database, expected)
                    assert datetime.fromisoformat(payload.findtext(f"{{*}}{field}")) == datetime.fromisoformat(instant)
                    if field == "seen":
                        assert payload.findtext("{*}flag") == flag
                        assert payload.findtext("{*}confirmed") == payload.findtext("{*}copied") == digit
                    else:
                        assert payload.findtext("{*}planned") == planned
                        assert payload.findtext("{*}completed") == completed
                    assert server.case_json == {"prior_moment": prior, **expected}
                    assert restored.findtext("prior_moment") == prior
                    evidence.append(row)
            write_evidence(f"loaded-clock-days-{stage}-worker", evidence)

        for doc in _round_trip(author, app_id, "note", observe, case_management=True):
            [clock] = [field for field in doc["fields"].values() if field["id"] == "seen"]
            assert clock["kind"] == "hidden" and clock["answerType"] == "datetime"
            [opening] = [row for form in doc["forms"].values() for row in form.get("openingAssignments", [])]
            assert opening["field"] == clock["uuid"] and opening["property"] == "prior_moment"
            [household] = [case for case in doc["caseTypes"] if case["name"] == "household"]
            types = {prop["name"]: prop.get("data_type", "text") for prop in household["properties"]}
            assert types["seen_on"] == "date"
            assert types["visit_plan"] == types["visit_result"] == "text"
            fields = {field["id"]: field for field in doc["fields"].values()}
            assert fields["planned"]["kind"] == fields["completed"]["kind"] == "date"
            assert fields["confirmed"]["kind"] == fields["copied"]["kind"] == "hidden"
            assert fields["confirmed"]["calculate"]["kind"] == "eq"
            assert fields["copied"]["calculate"] == {
                "kind": "term", "term": {"kind": "field", "uuid": fields["confirmed"]["uuid"]},
            }
