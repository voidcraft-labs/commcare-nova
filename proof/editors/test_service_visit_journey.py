"""The service visit edited in Nova, in HQ's editor, a worker's form and HQ's case store."""

import copy
import json
from pathlib import Path

from lxml import etree

from proof.checks import proof6, readerbundle
from proof.editors.conftest import corpus_document, write_evidence
from proof.formplayer import apps, hq as forms_hq
from proof.formplayer.test_lookup_tags import _opened, _questions
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish

DOCUMENT = "hq-service-visits"
EDIT = "Which service did the person visit?"
HQ_EDIT = "Name for this visit"


def _identity(unit, app_id):
    app = operations.held_app(unit, app_id)
    menu = app.get_module(0)
    form = menu.get_form(0)
    return app._id, menu.unique_id, form.unique_id, form.xmlns


def publish_service_visit_receipt(unit, app_id):
    """Send the app file asserted against Nova's production publish after signed Preview."""
    from proof.hq.conftest import nova_shaped_upload

    directory = Path(__file__).resolve().parents[1] / "hq-reads" / "worker-choice-journeys"
    capture = json.loads((directory / "service-visit-journey.json").read_text())
    assert json.loads(capture["opening"]["application"]["body"])["id"] == app_id
    payload = json.loads((directory / "service-visit-journey-update.json").read_text())
    _, expected_menu, expected_form, _ = _identity(unit, app_id)
    menu, = payload["modules"]
    form, = menu["forms"]
    assert (menu["unique_id"], form["unique_id"]) == (expected_menu, expected_form)
    uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
    assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded


def database():
    stamp = "2025-12-01T08:00:00.000Z"
    return casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
        casedata.CaseRecord(code, "visit", name, casedata.USER_ID, stamp, stamp, None,
                            (("work_site", site), ("service_code", code)))
        for site, code, name in (("north", "test", "Testing"), ("north", "check", "Checkup"), ("south", "reach", "Outreach"))
    ))


def _reads(unit, app_id, *, zero_occurrence_tables=(), detailed_tables=()):
    from corehq import privileges
    from proof.hq.seams import also_granted, api_rate_limits

    with hq_redis.shared(None), unit.fork(), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        credential = operations.seed_api_user(unit, "service-visit-editor@example.org")
        reads = {key: read(unit, app_id, credential).retained() for key, read in (
            ("application", operations.application_read), ("source", operations.source_read),
            ("currentVersion", operations.current_version_read),
        )}
        tables = operations.lookup_tables_read(unit, credential)
        reads["lookupTables"] = tables.retained()
        reads["fixtureRows"] = {}
        for table in json.loads(reads["lookupTables"]["body"])["objects"]:
            if table["tag"] in zero_occurrence_tables:
                # FixtureResource cannot render a field with no occurrences. Its
                # definition and full worker restore remain independently readable.
                import traceback
                import pytest

                with pytest.raises(IndexError) as failure:
                    operations.fixture_rows_read(unit, table["id"], credential)
                frame = traceback.extract_tb(failure.value.__traceback__)[-1]
                assert frame.name == "fields_without_attributes" and frame.filename.endswith("/fixtures/models.py")
                reads.setdefault("fixtureListErrors", {})[table["tag"]] = {
                    "exception": type(failure.value).__name__, "function": frame.name,
                }
                reads.setdefault("lookupDefinitions", {})[table["id"]] = operations.lookup_detail_read(
                    unit, "lookup_table", table["id"], credential,
                ).retained()
            else:
                answer = operations.fixture_rows_read(unit, table["id"], credential)
                reads["fixtureRows"][table["tag"]] = answer.retained()
                if table["tag"] in detailed_tables:
                    assert answer.status == 200, answer.retained()
                    reads.setdefault("lookupDefinitions", {})[table["id"]] = operations.lookup_detail_read(
                        unit, "lookup_table", table["id"], credential,
                    ).retained()
                    for row in json.loads(answer.body)["objects"]:
                        reads.setdefault("fixtureDetails", {})[row["id"]] = operations.lookup_detail_read(
                            unit, "lookup_table_item", row["id"], credential,
                        ).retained()
    return reads


def _read_back(document, reads):
    stored = document.edit_document
    expected = copy.deepcopy(stored["doc"])
    name, = (field for field in expected["fields"].values() if field["id"] == "visit_name")
    name["label"] = {"parts": [{"kind": "text", "text": HQ_EDIT}]}
    result, = readerbundle.run_reader([{
        "id": DOCUMENT, "mode": "read-back", "input": proof6.read_back_input(document, reads, stored),
        "expected": expected, "canon": True,
    }])
    assert result["kind"] == "read" and result["differences"] == [], result
    return result


def test_service_visit_edited_in_nova_reopens_submits_and_takes_a_later_hq_edit(hq, editor_driver, formplayer_runner):
    from corehq.form_processor.models import CommCareCase

    document = corpus_document(DOCUMENT)
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("service-visits:source", DOCUMENT.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        original = _identity(unit, app_id)
        source = _reads(unit, app_id)
        with unit.operation("service-visits:nova-edit", DOCUMENT.encode()):
            publish_service_visit_receipt(unit, app_id)
        authoring = Authoring(unit, {}, base=DOCUMENT, operation=unit.operation, driver=editor_driver)
        for _ in range(2):
            reopened = ops.builder_save(authoring, app_id, 0, 0)
            assert not reopened.question_errors() and EDIT in reopened.stored_source
        assert _identity(unit, app_id) == original
        with forms_hq.serve(unit, document, app_id, runner=formplayer_runner, database=database()) as served, served.run("service-visits"):
            web = apps.web(formplayer_runner, served)
            form = _opened(web)
            session = form["session_id"]
            questions = {q.get("binding"): q for q in _questions(form["tree"])}
            site, service, visit = (questions["/data/" + field] for field in ("site", "service", "visit_name"))
            assert EDIT in json.dumps(service)
            assert site["choices"] == ["North clinic", "South clinic"]
            for at, offered in ((1, ["Checkup", "Testing"]), (2, ["Outreach"])):
                response = web.answer(session, site["ix"], at)
                assert response["status"] == "accepted", response
                selected, = (q for q in _questions(response["tree"]) if q.get("binding") == "/data/service")
                assert selected["choices"] == offered
                assert web.answer(session, service["ix"], len(offered))["status"] == "accepted"
            index = len(served.hq.submissions)
            submitted = web.submit(session, {site["ix"]: 2, service["ix"]: 1, visit["ix"]: "Visit from Nova"})
            assert submitted.get("status") == "success", submitted
            sent, = served.hq.submissions[index:]
            root = etree.fromstring(sent.instance)
            assert (root.findtext("{*}site"), root.findtext("{*}service")) == ("south", "reach")
            case, = root.xpath("//*[local-name()='case' and *[local-name()='create']]")
            row = CommCareCase.objects.get_case(case.get("case_id"), served.domain)
            assert (row.name, row.type, row.case_json["service_code"], row.case_json["work_site"]) == (
                "Visit from Nova", "visit", "reach", "south",
            )
        save = ops.builder_save(authoring, app_id, 0, 0, edit={
            "way": "builder-model", "path": "/data/visit_name", "label": HQ_EDIT,
        })
        assert not save.question_errors() and HQ_EDIT in save.stored_source
        assert _identity(unit, app_id) == original
        later = _reads(unit, app_id)
        assert source["lookupTables"] == later["lookupTables"] and source["fixtureRows"] == later["fixtureRows"]
        write_evidence("service-visit-hq-edit-journey", {"opening": source, "later": {
            key: later[key] for key in ("application", "source", "currentVersion")
        }})
        result = _read_back(document, later)
        write_evidence("service-visit-published-and-read-back", {"identity": original, "submitted": case.get("case_id"), "reading": result})
