"""Web Apps runs each update of the worker's record in a repeat inside another, in form order.

Contract: a survey made in HQ's pages, its form saved in HQ's form builder, updates the worker's record
(``visits``, ``<outer row>-<inner row>``) in each row of a counted repeat inside a repeat of two rows
(``proof/editors/test_save_to_case_worker_condition.py::nested_worker_survey``), and in its ``before-basic``
shape a Basic ``usercase_update`` then saves ``final_note`` to the same property. On Formplayer's own
application, served by HQ's views, the worker answers the inner count and submits: the instance holds one block
of the worker's own record per live inner row of every outer row, in form order, then the Basic block, and HQ's
case processing keeps the last value sent. With no inner row the form sends no authored block, and the worker's
record keeps no ``visits`` unless the Basic update writes it; with a blank final note the Basic block sends a
blank that replaces the last row's value. The same holds on the app as HQ made it and after Nova brings it in
and publishes it back.

The plausible failures: a nested block Web Apps submits once per outer row, or not at all; blocks in another
order than the rows'; a block naming another record than the signed-in worker's; and Nova's publish moving the
block out of its inner row or dropping the Basic update after it.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_save_to_case_worker_condition import nested_worker_survey
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_local_archive import _first_form
from proof.formplayer.walk import questions
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import BASE as CASE_MANAGEMENT
from proof.observe.casedata import CaseDatabase

CASE = "{http://commcarehq.org/case/transaction/v2}"


@pytest.mark.parametrize("managed", [False, True], ids=["authored-only", "before-basic"])
def test_web_apps_submits_each_nested_worker_update_in_form_order(
    hq, formplayer_runner, editor_driver, evidence, managed,
):
    from corehq.form_processor.models import CommCareCase

    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    journey = f"web-apps-nested-worker-{managed}"
    with hq_check(config) as (state, _):
        author, app_id, _form = nested_worker_survey(state, editor_driver, base, managed)

        _pages.turn_web_apps_on(author, app_id)

        def checked(stage):
            database = CaseDatabase("nested-worker", "nested-worker", (), ())
            observed = {}
            with formplayer.serve(
                state, None, app_id, runner=formplayer_runner, database=database, label=stage,
            ) as served:
                for count, final_note in ((0, "Final"), (2, "Final"), (2, "")):
                    branch = f"{stage}-{count}-{'final' if final_note else 'blank'}"
                    with served.run(branch):
                        web = apps.web(formplayer_runner, served)
                        screen = _first_form(web)
                        fields = {node.get("binding"): node for node in questions(screen["tree"])}
                        count_ix = fields["/data/count"]["ix"]
                        answered = web.answer(screen["session_id"], count_ix, str(count))
                        assert answered["status"] == "accepted", answered
                        answers = {count_ix: str(count)}
                        if managed and final_note:
                            answers[fields["/data/final_note"]["ix"]] = final_note
                        sent = len(served.hq.submissions)
                        reply = web.submit(screen["session_id"], answers)
                        assert reply["status"] == "success", reply
                        submission, = served.hq.submissions[sent:]
                        blocks = list(etree.fromstring(submission.instance).iter(f"{CASE}case"))
                        expected = [f"{outer}-{inner}" for outer in range(2) for inner in range(count)]
                        if managed:
                            expected.append(final_note)
                        observed[branch] = {
                            "instance": submission.instance.decode(),
                            "blocks": [(block.get("case_id"), block.findtext(f"{CASE}update/{CASE}visits"))
                                       for block in blocks],
                        }
                        evidence(journey, observed)
                        assert [block.get("case_id") for block in blocks] == [served.usercase_id] * len(expected), (
                            observed[branch]
                        )
                        assert [block.findtext(f"{CASE}update/{CASE}visits") or "" for block in blocks] == expected, (
                            observed[branch]
                        )
                        worker = CommCareCase.objects.get_case(served.usercase_id, served.domain)
                        kept = worker.case_json.get("visits")
                        assert kept == (expected[-1] if expected else None), (kept, observed[branch])

        checked("source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/count", journey,
            capture_source=lambda source: evidence(f"{journey}-reader-source", source),
        )
        checked("published")
        later_review()
