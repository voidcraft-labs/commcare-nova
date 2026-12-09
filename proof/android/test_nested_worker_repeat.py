"""CommCare Android runs each update of the worker's record in a repeat inside another, in form order.

Contract: the survey of ``proof/editors/test_save_to_case_worker_condition.py::nested_worker_survey``, made in
HQ's pages and saved in HQ's form builder, updates the worker's record (``visits``,
``<outer row>-<inner row>``) in each row of a counted repeat inside a repeat of two rows, and in its
``before-basic`` shape a Basic ``usercase_update`` then saves ``final_note`` to the same property. Installed from
HQ's release on a device whose network is HQ's views, the worker answers the inner count, finishes and sends the
form: the instance Android sent holds one block of the worker's own record per live inner row of every outer row,
in form order, then the Basic block, and HQ's receiver keeps the last value sent. With no inner row the form
sends no authored block. The same holds on the app as HQ made it and after Nova brings it in and publishes it
back.

The plausible failures: a nested block Android submits once per outer row, or not at all; blocks in another order
than the rows'; a block naming another record than the worker's own; and Nova's publish moving the block out of
its inner row or dropping the Basic update after it.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.android import observe
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.editors.test_save_to_case_worker_condition import nested_worker_survey
from proof.formplayer import hq as formplayer
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import BASE as CASE_MANAGEMENT
from proof.observe import casedata
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

CASE = "{http://commcarehq.org/case/transaction/v2}"


@pytest.mark.parametrize("managed", [False, True], ids=["authored-only", "before-basic"])
def test_android_submits_each_nested_worker_update_in_form_order(
    hq, editor_driver, android_walk_evidence, managed,
):
    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    journey = f"android-nested-worker-{managed}"
    with hq_check(config) as (state, _):
        author, app_id, _form = nested_worker_survey(state, editor_driver, base, managed)
        _pages.turn_web_apps_on(author, app_id)
        observed = {}

        def checked(stage):
            database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), ())
            with formplayer.serve(
                state, None, app_id, database=database, platforms={"android"}, label=f"{journey}-{stage}",
            ) as served:
                archive = observe.release_archive(served)
                for count in (0, 2):
                    branch = f"{stage}-{count}"
                    questions = {"/data/count": [str(count)]}
                    if managed:
                        questions["/data/final_note"] = ["Final"]
                    blobs, sent, stored = Blobs(), [], []
                    result = observe.app(
                        served, blobs, label=f"{journey}-{branch}", archive=archive, commands=["m0-f0"],
                        questions=questions, delivered=True, sent=sent, stored=stored,
                        installation_languages=("en",),
                    )
                    walk = blobs.get_json(result["answer"])
                    observed[branch] = {"answer": walk, "sent": [one.decode() for one in sent], "stored": stored}
                    android_walk_evidence(observed)
                    assert len(sent) == len(stored) == 1, observed[branch]
                    assert stored[0]["form"]["normal"], observed[branch]
                    blocks = list(etree.fromstring(sent[0]).iter(f"{CASE}case"))
                    expected = [f"{outer}-{inner}" for outer in range(2) for inner in range(count)]
                    if managed:
                        expected.append("Final")
                    assert [block.get("case_id") for block in blocks] == [served.usercase_id] * len(expected), (
                        observed[branch]["sent"]
                    )
                    assert [block.findtext(f"{CASE}update/{CASE}visits") for block in blocks] == expected, (
                        observed[branch]["sent"]
                    )
                    if expected:
                        worker = stored[0]["cases"][served.usercase_id]
                        assert worker["properties"]["visits"] == expected[-1], observed[branch]["stored"]

        checked("source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/count", journey,
        )
        checked("published")
        later_review()
