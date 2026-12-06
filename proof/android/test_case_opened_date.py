"""Android submits the case opening date its HQ-authored form calculated."""

from datetime import datetime, timezone

import pytest
from lxml import etree

from proof.android import observe
from proof.editors import vellum
from proof.editors.test_save_to_case_type_expression import CASE, _publish_one_form_app, opened_date_source
from proof.formplayer import hq as formplayer
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.observe import casedata
from proof.observe.hqside import _patched
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")


@pytest.mark.parametrize(("value", "received"), [
    pytest.param("2024-02-29", datetime(2024, 2, 29, tzinfo=timezone.utc), id="calendar-day"),
    pytest.param(
        "2024-02-29T00:10:15+05:30",
        datetime(2024, 2, 28, 18, 40, 15, tzinfo=timezone.utc),
        id="offset-instant",
    ),
])
def test_installed_android_delivers_the_opened_date_write(
    hq, editor_driver, evidence, value, received,
):
    from corehq.form_processor.models import CommCareCase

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
            evidence("android-opened-date-write", observed)
            assert len(sent) == len(stored) == 1, observed
            assert stored[0]["form"]["normal"], observed
            [block] = etree.fromstring(sent[0]).findall(f".//{{{CASE}}}case")
            assert block.findtext(f"{{{CASE}}}update/{{{CASE}}}date_opened") == value
            case = CommCareCase.objects.get_case(block.get("case_id"), served.domain)
            assert case.opened_on.replace(tzinfo=timezone.utc) == received, observed
            assert case.closed and case.case_json["note"] == "Recorded date", observed
