"""Core opens the retained Survey with its real entry, which supplies no lookup count."""

import pytest
from lxml import etree

from proof.core.client import load_answer_table
from proof.editors import compare
from proof.editors.conftest import corpus_document, write_evidence
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.observe.build import arrange
from proof.observe.casedata import document_case_database
from proof.observe.sessions import AuthoredTables, admitted, hq_restore
from proof.webapps.hq import authored_project

PATH = "instance('commcaresession')/session/data/fingerprintquery"
FALLBACK = "No lookup result"


def test_retained_survey_bare_lookup_count_without_a_supplier(hq, core_runner, tmp_path):
    document = corpus_document("hq-expressions")
    answer_table = load_answer_table()
    answer_table["dataTypes"]["text"] = ["clinic"]
    observed = {}
    with authored_project(document, "A") as project:
        unit = project.unit
        tables = AuthoredTables(document.root / "authored" / "tables.json")
        restore, restored = hq_restore(unit, document_case_database(document), tables, "fingerprint-query")
        assert restore == {"served": True} and restored
        for label in (
            "guarded", "guarded-position", "guarded-inverse", "canonical",
            "bare", "indexed", "indexed-size", "singleton", "two-unavailable",
            "boolean-size-guard", "decimal-calculation", "string-length", "sum",
            "coalesce-path", "coalesce-conversion", "coalesce-empty",
        ):
            with unit.fork():
                authoring = Authoring(unit, {}, label, operation=unit.operation)
                expression = {
                    "bare": PATH,
                    "indexed": f"string({PATH}[1])",
                    "indexed-size": f"count({PATH}[1])",
                    "guarded": f"if(count({PATH}) = 0, '{FALLBACK}', string({PATH}[1]))",
                    "guarded-position": f"if(count({PATH}[1]) < 1, '{FALLBACK}', string({PATH}[3]))",
                    "guarded-inverse": f"if(2 <= count({PATH}), number({PATH}[2]), '{FALLBACK}')",
                    "canonical": f"'{FALLBACK}'",
                    "singleton": f"if(count({PATH}) = 1, '{FALLBACK}', string({PATH}[2]))",
                    "two-unavailable": f"if(count({PATH}) = 2, '{FALLBACK}', string({PATH}[2]))",
                    "boolean-size-guard": f"if(boolean(count({PATH})), string({PATH}[1]), '{FALLBACK}')",
                    "decimal-calculation": f"number({PATH}[1]) + 1",
                    "string-length": f"string-length({PATH}[1])",
                    "sum": f"sum({PATH})",
                    "coalesce-path": f"coalesce('', '{FALLBACK}', {PATH}[1])",
                    "coalesce-conversion": f"coalesce('', '{FALLBACK}', string({PATH}[1]))",
                    "coalesce-empty": f"coalesce('', string({PATH}[1]), '{FALLBACK}')",
                }[label]

                def edit(root, _form):
                    bind, = root.xpath("//*[local-name()='bind'][@nodeset='/data/language']")
                    bind.set("calculate", expression)

                ops.set_form_source(authoring, project.app_id, 0, 0, edit, what=f"{label}-fingerprint-query")
                built = compare.build(unit, project.app_id, unit.record)
                assert not built.errors, built.errors
                suite = etree.fromstring(built.files["suite.xml"])
                assert not suite.xpath("//lookup | //*[@id='fingerprintquery']"), "The entry must supply no count"
                with admitted(core_runner, arrange(built.files, tmp_path / label)) as installed:
                    assert installed["admitted"], installed["problems"]
                    trace = core_runner.session(installed["app"], restore=restored, answer_table=answer_table)
                xmlns = built.app.modules[0].forms[0].xmlns
                (run, step), = [
                    (run, step) for run in trace["runs"] for step in run["trace"]
                    if step["screen"] == "form" and step["xmlns"] == xmlns
                ]
                observed[label] = {"end": run["end"], "step": step, "script": run["script"]}

    write_evidence("fingerprint-query-no-supplier", observed)
    guarded = observed["guarded"]
    assert guarded["end"] == "submitted", guarded
    submission = etree.fromstring(guarded["step"]["submission"].encode())
    assert submission.findtext("{*}language") == FALLBACK
    for label in ("guarded-position", "guarded-inverse", "boolean-size-guard", "coalesce-path"):
        result = observed[label]
        assert result["end"] == "submitted", result
        value = etree.fromstring(result["step"]["submission"].encode())
        assert value.findtext("{*}language") == FALLBACK
    canonical = observed["canonical"]
    assert canonical["script"] == guarded["script"] and canonical["end"] == "submitted", canonical
    normalized = etree.fromstring(canonical["step"]["submission"].encode())
    assert normalized.findtext("{*}language") == FALLBACK
    bare = observed["bare"]
    assert bare["script"] == guarded["script"], observed
    assert bare["end"] == "form-did-not-open", bare
    assert "fingerprintquery" in str(bare["step"]["error"])
    assert "not a valid question or value" in str(bare["step"]["error"])
    assert "submission" not in bare["step"]
    indexed_size = observed["indexed-size"]
    assert indexed_size["end"] == "submitted", indexed_size
    assert etree.fromstring(indexed_size["step"]["submission"].encode()).findtext("{*}language") == "0"
    for label in ("indexed", "singleton", "two-unavailable", "decimal-calculation", "string-length", "sum",
                  "coalesce-empty", "coalesce-conversion"):
        missing = observed[label]
        assert missing["end"] == "form-did-not-open", missing
        assert "fingerprintquery" in str(missing["step"]["error"]), missing


def test_retained_advanced_form_supplies_its_declared_fingerprint_query(hq, core_runner, tmp_path):
    document = corpus_document("hq-advanced")
    declared = "Declared result"
    with authored_project(document, "A") as project:
        unit = project.unit
        restore, restored = hq_restore(unit, document_case_database(document), None, "explicit-fingerprint-query")
        assert restore == {"served": True} and restored
        authoring = Authoring(unit, {}, "explicit-fingerprint-query", operation=unit.operation)

        def edit(root, _form):
            model, = root.xpath("//*[local-name()='model']")
            data, = model.xpath("./*[local-name()='instance'][not(@id)]/*[local-name()='data']")
            etree.SubElement(data, f"{{{etree.QName(data).namespace}}}observed_count")
            etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind",
                             nodeset="/data/observed_count", calculate=PATH)

        ops.set_form_source(authoring, project.app_id, 1, 0, edit, what="explicit-fingerprint-query")
        ops.set_json(authoring, project.app_id, "/modules/1/forms/0/arbitrary_datums", [
            {"datum_id": "fingerprintquery", "datum_function": f"'{declared}'", "doc_type": "ArbitraryDatum"},
        ])
        built = compare.build(unit, project.app_id, unit.record)
        assert not built.errors, built.errors
        xmlns = built.app.modules[1].forms[0].xmlns
        suite = etree.fromstring(built.files["suite.xml"])
        (datum,) = suite.xpath("//entry[form=$xmlns]/session/datum[@id='fingerprintquery']", xmlns=xmlns)
        assert datum.get("function") == f"'{declared}'"
        assert not suite.xpath("//lookup")
        with admitted(core_runner, arrange(built.files, tmp_path / "declared")) as installed:
            assert installed["admitted"], installed["problems"]
            trace = core_runner.session(installed["app"], restore=restored, answer_table=load_answer_table())
        observed = [
            {"end": run["end"], "step": step, "script": run["script"]}
            for run in trace["runs"] for step in run["trace"]
            if step["screen"] == "form" and step["xmlns"] == xmlns
        ]

    write_evidence("fingerprint-query-explicit-supplier", observed)
    assert observed, trace
    for attempt in observed:
        assert attempt["end"] == "submitted", attempt
        submission = etree.fromstring(attempt["step"]["submission"].encode())
        assert submission.findtext("{*}observed_count") == declared


def _set_selected_case_lookup_observation(author, app_id, expression, label):
    def change(root, _form):
        model, = root.xpath("//*[local-name()='model']")
        data, = model.xpath("./*[local-name()='instance'][not(@id)]/*[local-name()='data']")
        etree.SubElement(data, f"{{{etree.QName(data).namespace}}}observed_lookup")
        if not model.xpath("./*[local-name()='instance'][@id='commcaresession']"):
            model.insert(1, etree.Element(
                f"{{{etree.QName(model).namespace}}}instance",
                id="commcaresession", src="jr://instance/session",
            ))
        etree.SubElement(model, f"{{{etree.QName(model).namespace}}}bind",
                         nodeset="/data/observed_lookup", calculate=expression)

    ops.set_form_source(author, app_id, 0, 2, change, what=label)


def test_case_selection_without_a_companion_keeps_a_guarded_count_on_the_same_entry(hq, core_runner, editor_driver, tmp_path):
    """A loaded case is independent of whether an entry supplies a lookup result."""
    from corehq import privileges
    from proof.core.test_session import form_step
    from proof.editors import vellum
    from proof.hq import operations, redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix.author import READER
    from proof.matrix.registry import BASES
    from proof.matrix.retain import app_reads, project_data_reads, reading_input

    document = corpus_document("hq-case-management")
    base = next(base for base in BASES if base.id == document.id)
    with authored_project(document, "A") as project:
        unit = project.unit
        restore, restored = hq_restore(unit, document_case_database(document), None, "followup-without-lookup")
        assert restore == {"served": True} and restored
        observed = {}
        for label, expression in (
            ("size", f"count({PATH})"),
            ("compound-guard", f"concat('Results: ', count({PATH}), ' / ', if(count({PATH}) = 0, 'none', string({PATH}[1])))"),
            ("unguarded-scalar", f"string({PATH}[1])"),
        ):
            with unit.fork():
                author = Authoring(unit, {}, label, editor_driver, unit.operation)

                _set_selected_case_lookup_observation(author, project.app_id, expression, label)
                form = operations.held_app(unit, project.app_id).modules[0].forms[2]
                opened = vellum.fresh_open_and_save(author.driver, unit, project.app_id, form.unique_id)
                assert opened.loaded and opened.saved and not opened.page_errors, opened
                if label == "compound-guard":
                    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                        credential = operations.seed_api_user(unit, READER)
                        answers = app_reads(author, project.app_id, credential)
                        project_data, media = project_data_reads(author, project.app_id, credential)
                        source = reading_input(answers, project_data, media, base, claims="full")
                        write_evidence("guarded-count-without-companion-source", source)
                built = compare.build(unit, project.app_id, unit.record)
                assert not built.errors, built.errors
                suite = etree.fromstring(built.files["suite.xml"])
                [entry] = suite.xpath("//entry[form=$xmlns]", xmlns=form.xmlns)
                assert entry.xpath("session/datum[@nodeset]")
                assert not entry.xpath("session/datum[@id='fingerprintquery'] | .//lookup")
                with admitted(core_runner, arrange(built.files, tmp_path / label)) as installed:
                    assert installed["admitted"], installed["problems"]
                    trace = core_runner.session(installed["app"], restore=restored, answer_table=load_answer_table())
                attempts = [(run, step) for run in trace["runs"] if (step := form_step(run)) and step.get("xmlns") == form.xmlns]
                assert attempts, trace
                observed[label] = [{"end": run["end"], "step": step} for run, step in attempts]
        write_evidence("lookup-count-after-case-selection", observed)
        for label, wanted in (("size", "0"), ("compound-guard", "Results: 0 / none")):
            for result in observed[label]:
                assert result["end"] == "submitted", result
                root = etree.fromstring(result["step"]["submission"].encode())
                assert root.findtext("{*}observed_lookup") == wanted, result
        for result in observed["unguarded-scalar"]:
            assert result["end"] == "form-did-not-open" and "fingerprintquery" in str(result["step"].get("error")), result



@pytest.mark.reader("formplayer")
@pytest.mark.parametrize(("label", "expression", "expected"), [
    ("size", f"count({PATH})", "0"),
    ("guarded", f"concat('Results: ', count({PATH}), ' / ', if(count({PATH}) = 0, 'none', string({PATH}[1])))",
     "Results: 0 / none"),
    ("guarded-conjunction", f"if(count({PATH}) > 0 and count({PATH}) < 2, string({PATH}[1]), 'none')", "none"),
    ("boolean-size-guard", f"if(boolean(count({PATH})), string({PATH}[1]), 'none')", "none"),
    ("coalesce-path", f"coalesce('', 'none', {PATH}[1])", "none"),
    ("coalesce-conversion", f"coalesce('', 'none', string({PATH}[1]))", None),
])
def test_formplayer_submits_the_guarded_lookup_count_without_a_companion(hq, editor_driver, formplayer_runner, label, expression, expected):
    from corehq import privileges
    from corehq.form_processor.models import CommCareCase
    from proof.editors import vellum
    from proof.formplayer import apps, hq as formplayer_hq
    from proof.formplayer.walk import questions, screen_kind
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix.author import READER
    from proof.matrix.registry import BASES
    from proof.matrix.retain import app_reads, project_data_reads, reading_input, run_bundle

    document = corpus_document("hq-case-management")
    base = next(base for base in BASES if base.id == document.id)
    with authored_project(document, "A") as project:
        unit = project.unit
        app_id = project.app_id
        author = Authoring(unit, {}, label, editor_driver, unit.operation)
        ops.set_json(author, app_id, "/cloudcare_enabled", True)
        _set_selected_case_lookup_observation(author, app_id, expression, label)
        module = operations.held_app(unit, app_id).modules[0]
        form = module.forms[2]
        opened = vellum.fresh_open_and_save(author.driver, unit, app_id, form.unique_id)
        assert opened.loaded and opened.saved and not opened.page_errors, opened
        label_after_edit = "Record the household visit"
        if label == "guarded":
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                credential = operations.seed_api_user(unit, READER)
                answers = app_reads(author, app_id, credential)
                project_data, media = project_data_reads(author, app_id, credential)
                source = reading_input(answers, project_data, media, base, claims="full")
                write_evidence("guarded-count-without-companion-web-source", source)
                [incoming] = run_bundle([{
                    "id": "guarded-companion-web-source", "mode": "first-read",
                    "input": source, "holds": [{"key": "app", "pointer": "", "value": None}],
                }])
                assert incoming["kind"] == "read", incoming.get("findings")
                doc = incoming["held"][0]["found"]
                assert doc["appSettings"].get("runsOnlyOn") is None, doc["appSettings"]
                held_module = doc["moduleOrder"][0]
                visit = doc["formOrder"][held_module][2]
                [note] = [doc["fields"][uid] for uid in doc["fieldOrder"][visit]
                          if doc["fields"][uid]["id"] == "visit_note"]
                [outgoing] = run_bundle([{
                    "id": "guarded-companion-web-edit", "mode": "first-read", "input": source,
                    "emitApplication": {"appId": app_id, "domain": unit.domain, "mutations": [{
                        "kind": "updateField", "uuid": note["uuid"], "targetKind": "text",
                        "patch": {"label": {"parts": [{"kind": "text", "text": label_after_edit}]}},
                    }]},
                }])
                assert outgoing["kind"] == "read", outgoing.get("findings")
                update = outgoing["application"]
                with unit.operation("publish selected guarded count", label.encode()):
                    result = operations.apply_upload(unit, nova_shaped_upload(update, update["name"], app_id=app_id))
                assert result.status == 200 and result.response["success"], result
                retained = operations.held_app(unit, app_id)
                kept_module = retained.modules[0]
                kept_form = kept_module.forms[2]
                assert kept_module.unique_id == module.unique_id
                assert (kept_form.unique_id, kept_form.xmlns) == (form.unique_id, form.xmlns)
                reopened = vellum.fresh_open_and_save(author.driver, unit, app_id, kept_form.unique_id)
                assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
                assert label_after_edit in reopened.stored_source
                [calculation] = etree.fromstring(reopened.stored_source.encode()).xpath(
                    "//*[local-name()='bind'][@nodeset='/data/observed_lookup']/@calculate"
                )
                assert calculation == expression, calculation
        form_title = form.name["en"]
        database = document_case_database(document)
        eligible = {case.case_id for case in database.cases if case.case_type == "household"}
        assert eligible, database
        with formplayer_hq.serve(unit, None, app_id, runner=formplayer_runner, database=database, label=label) as served, served.run(label):
            web = apps.web(formplayer_runner, served)
            screen = web.navigate([])
            selected = None
            for _ in range(5):
                kind = screen_kind(screen)
                if kind == "form":
                    break
                if expected is None and kind not in {"commands", "entities"}:
                    write_evidence(f"selected-case-{label}", screen)
                    assert "fingerprintquery" in str(screen), screen
                    assert not served.hq.submissions
                    return
                path = list(map(str, screen["selections"]))
                if kind == "entities":
                    selected = next(item["id"] for item in screen["entities"] if item["id"] in eligible)
                    choice = selected
                else:
                    assert kind == "commands", screen
                    names = [command["displayText"] for command in screen["commands"]]
                    choice = str(names.index(form_title)) if form_title in names else "0"
                screen = web.navigate([*path, choice])
            assert expected is not None, screen
            assert screen_kind(screen) == "form" and screen["title"] == form_title and selected, screen
            session = screen["session_id"]
            visible = {item["caption"]: item for item in questions(screen["tree"]) if item["type"] == "question"}
            responses = {
                "Was the household visited": "Yes",
                label_after_edit if label == "guarded" else "Visit note": "Reviewed during this visit",
                "New member": "Juniper",
                "Has the new member left": "Yes",
            }
            answers = {}
            for caption, value in responses.items():
                prompt = visible[caption]
                choices = prompt.get("choices")
                wire = str(choices.index(value) + 1) if choices else value
                index = prompt["ix"]
                answer = web.answer(session, index, wire)
                assert answer["status"] == "accepted", (prompt, wire, answer)
                answers[index] = wire
            submitted = web.submit(session, answers)
            assert submitted["status"] == "success", submitted
            [receipt] = served.hq.submissions
            instance = etree.fromstring(receipt.instance)
            result = instance.findtext("{*}observed_lookup")
            held = CommCareCase.objects.get_case(selected, unit.domain)
            write_evidence(f"formplayer-selected-case-count-{label}", {
                "selected": selected, "calculation": result, "submission": receipt.instance.decode(),
                "properties": held.case_json,
            })
            assert result == expected
            assert held.case_json["note"] == "Reviewed during this visit"
            assert any(child.name == "Juniper" and child.closed for child in held.get_subcases("parent"))
