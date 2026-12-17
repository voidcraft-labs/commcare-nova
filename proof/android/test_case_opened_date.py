"""Android submits the case opening date its HQ-authored form calculated."""

from datetime import datetime, timezone

import pytest
from lxml import etree

from proof.android import observe
from proof.android.hq import DevicePeer
from proof.editors import vellum
from proof.editors.test_save_to_case_type_expression import CASE, _publish_one_form_app, opened_date_source
from proof.formplayer import hq as formplayer, test_case_opened_date as dates
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.observe import casedata
from proof.observe.hqside import _patched
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")


@pytest.fixture
def opened_date_receipts(hq, monkeypatch):
    """Read HQ's opening date before the device walk's transaction rolls back."""
    from corehq.form_processor.models import CommCareCase

    original_receipts = DevicePeer._stored

    def observe_opened_date(peer, submissions):
        receipts = original_receipts(peer, submissions)
        for receipt in receipts:
            for case_id, saved in receipt.get("cases", {}).items():
                case = CommCareCase.objects.get_case(case_id, peer.served.domain)
                saved["opened"] = case.opened_on.replace(tzinfo=timezone.utc).isoformat()
        return receipts

    monkeypatch.setattr(DevicePeer, "_stored", observe_opened_date)


@pytest.mark.parametrize(("value", "received"), [
    pytest.param("2024-02-29", datetime(2024, 2, 29, tzinfo=timezone.utc), id="calendar-day"),
    pytest.param(
        "2024-02-29T00:10:15+05:30",
        datetime(2024, 2, 28, 18, 40, 15, tzinfo=timezone.utc),
        id="offset-instant",
    ),
])
def test_installed_android_delivers_the_opened_date_write(
    hq, editor_driver, android_walk_evidence, opened_date_receipts, value, received,
):
    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, _):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, opened_date_source(form.xmlns), "set the opening date and close")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal)
        database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), ())
        with formplayer.serve(
            state, None, app_id, database=database, platforms={"android"}, label="android-opened-date",
        ) as served:
            blobs, sent, stored = Blobs(), [], []
            result = observe.app(
                served, blobs, label="android-opened-date", archive=observe.release_archive(served),
                commands=["m0-f0"], questions={"/data/selection": [value]},
                delivered=True, sent=sent, stored=stored, installation_languages=("en",),
            )
            worker = blobs.get_json(result["answer"])
            observed = {"answer": worker, "sent": [one.decode() for one in sent], "stored": stored}
            android_walk_evidence(observed)
            assert len(sent) == len(stored) == 1, observed
            assert stored[0]["form"]["normal"], observed
            [block] = etree.fromstring(sent[0]).findall(f".//{{{CASE}}}case")
            assert block.findtext(f"{{{CASE}}}update/{{{CASE}}}date_opened") == value
            receipt = stored[0]
            saved = receipt["cases"][block.get("case_id")]
            assert receipt["instanceID"] in saved["forms"], observed
            assert saved["opened"] == received.isoformat(), observed
            assert saved["closed"] and saved["properties"]["note"] == "Recorded date", observed


def test_android_preserves_number_and_text_opening_dates(hq, editor_driver, opened_date_receipts, android_evidence):
    """Each follow-up starts from the same restored household on the installed release."""
    def walk(state, app_id, stage, label):
        blobs, sent, stored = Blobs(), [], []
        commands = [f"m0-f{visit.position}" for visit in dates.VISITS]
        answers = {f"/data/{key}": str(value) for visit in dates.VISITS for key, value in visit.answers.items()}
        with formplayer.serve(state, None, app_id, database=dates.SEED, platforms={"android"}, label=stage) as served:
            result = observe.app(
                served, blobs, label=stage, archive=observe.release_archive(served), commands=commands,
                questions=answers, sent=sent, stored=stored, installation_languages=("en",),
            )
        worker = blobs.get_json(result["answer"])
        android_evidence(stage, {"worker": worker, "sent": [xml.decode() for xml in sent], "stored": stored})
        assert len(sent) == len(stored) == len(commands), worker
        outcomes = {}
        for visit, command, instance, receipt in zip(dates.VISITS, commands, sent, stored, strict=True):
            journey = worker["walks"][command]
            assert "raised" not in journey, journey
            [step] = [one for one in journey["steps"] if one["screen"] == "FormEntryActivity"]
            assert step["session"]["selectedCase"] == dates.HOUSEHOLD, step
            form = step["form"]
            path = f"/data/{visit.field}"
            [question] = [q for screen in form["screens"] for q in screen["questions"]
                          if q["reference"] in (path, f"{path}[1]")]
            assert question["widget"] == ("IntegerWidget" if visit.field == "members" else "StringWidget"), question
            if visit.field == "visit_note":
                assert question["text"] == label, question
            saved = form["saved"]
            assert saved["finishing"] and saved["resultCode"] == -1, form
            assert receipt["form"]["normal"], receipt
            case = receipt["cases"][dates.HOUSEHOLD]
            assert not case["closed"] and receipt["instanceID"] in case["forms"], receipt
            dates._check_opening_date(instance, visit, case["opened"])
            outcomes[visit.field] = (saved["resultCode"], saved["afterSend"], case["opened"])
        return outcomes

    dates._compare_visits(editor_driver, walk)
