"""A form writes the opened date and closes its case in one submission."""

from datetime import datetime, timezone

import pytest
from lxml import etree

from proof.editors import vellum
from proof.editors.test_save_to_case_type_expression import CASE, _publish_one_form_app, opened_date_source
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_local_archive import _first_form
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.observe.casedata import CaseDatabase
from proof.observe.hqside import _patched


@pytest.mark.parametrize(("value", "opened"), [
    pytest.param("2024-02-29", datetime(2024, 2, 29, tzinfo=timezone.utc), id="day"),
    pytest.param("2024-02-29T00:10:15+05:30", datetime(2024, 2, 28, 18, 40, 15, tzinfo=timezone.utc),
                 id="server-accepts-instant"),
    pytest.param("invalid", None, id="invalid"),
])
def test_formplayer_and_hq_handle_an_opened_date_write(
    hq, formplayer_runner, editor_driver, evidence, value, opened,
):
    from corehq.form_processor.models import CommCareCase

    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE"})
    with hq_check(config) as (state, _):
        app_id = _publish_one_form_app(state)
        form = operations.held_app(state, app_id).modules[0].forms[0]
        _patched(state, app_id, form.unique_id, opened_date_source(form.xmlns), "write the opening date")
        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved, (saved.load_error, saved.save_refusal)
        database = CaseDatabase("opened-date-worker", "opened-date-worker", (), ())
        with formplayer.serve(
            state, None, app_id, runner=formplayer_runner, database=database, label="opened-date-write",
        ) as served:
            with served.run("opened-date-write"):
                web = apps.web(formplayer_runner, served)
                screen = _first_form(web)
                [question] = [node for node in screen["tree"] if node["type"] == "question"]
                answer = web.answer(screen["session_id"], question["ix"], value)
                assert answer["status"] == "accepted", answer
                result = web.submit(screen["session_id"], {question["ix"]: value})
                submissions = [item.instance for item in served.hq.submissions]
                observed = {"given": value, "result": result,
                            "submissions": [body.decode() for body in submissions],
                            "receiver": [entry.status for entry in served.hq.exchanges
                                         if entry.url_name == "receiver_post_with_app_id"]}
                evidence("opened-date-result", observed)
                if opened is None:
                    assert result["status"] == "error", observed
                    assert observed["receiver"] == [422], observed
                    assert "Field: opened_on" in result["notification"]["message"], observed
                    return
                [instance] = submissions
                [block] = etree.fromstring(instance).findall(f".//{{{CASE}}}case")
                assert block.findtext(f"{{{CASE}}}update/{{{CASE}}}date_opened") == value
                case = CommCareCase.objects.get_case(block.get("case_id"), served.domain)
                assert case.opened_on.replace(tzinfo=timezone.utc) == opened, observed
                assert case.closed and case.case_json["note"] == "Recorded date"
                assert result["status"] == "success" and observed["receiver"] == [201], observed
