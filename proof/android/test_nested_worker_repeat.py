"""CommCare Android runs each update of the worker's record in a repeat inside another, in form order.

Contract: the survey of ``proof/editors/test_save_to_case_worker_condition.py::nested_worker_survey``, made in
HQ's pages and saved in HQ's form builder, updates the worker's record (``visits``,
``<outer row>-<inner row>``) in each row of a counted repeat inside a repeat of two rows, and in its
``before-basic`` shape a Basic ``usercase_update`` then saves ``final_note`` to the same property, also where the
worker leaves that note blank. The outer repeat is also one whose rows the worker adds (two of them) and a model
iteration over every case the device holds (the worker's two households among them, read by the query Nova
reads), each row of which holds the counted repeat (``NESTED_OUTER``). Installed from HQ's release on a device whose network is HQ's views, the worker answers the inner count, finishes and sends the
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
from proof.formplayer.test_nested_worker_repeat import nested_worker_database, outer_rows
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import BASE as CASE_MANAGEMENT
from proof.observe import casedata
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

CASE = "{http://commcarehq.org/case/transaction/v2}"


@pytest.mark.parametrize(("managed", "outer"), [
    pytest.param(False, "counted", id="authored-only"),
    pytest.param(True, "counted", id="before-basic"),
    pytest.param(True, "added", id="before-basic-added-outer-rows"),
    pytest.param(True, "model", id="before-basic-model-iteration-outer"),
])
def test_android_submits_each_nested_worker_update_in_form_order(
    hq, editor_driver, android_walk_evidence, managed, outer,
):
    config = Configuration(privileges={"CLOUDCARE", "VELLUM_SAVE_TO_CASE", "USERCASE"})
    base = replace(CASE_MANAGEMENT, configuration=config, declaration=None)
    journey = f"android-nested-worker-{managed}-{outer}"
    with hq_check(config) as (state, _):
        author, app_id, _form = nested_worker_survey(state, editor_driver, base, managed, outer)
        _pages.turn_web_apps_on(author, app_id)
        observed = {}

        def checked(stage):
            database = nested_worker_database(casedata.USER_ID, casedata.USERNAME, outer)
            with formplayer.serve(
                state, None, app_id, database=database, platforms={"android"}, label=f"{journey}-{stage}",
            ) as served:
                archive = observe.release_archive(served)
                for count, final_note in ((0, "Final"), (2, "Final"), (2, "")):
                    if not managed and not final_note:
                        continue
                    branch = f"{stage}-{count}-{'final' if final_note else 'blank'}"
                    questions = {"/data/count": [str(count)]}
                    if managed:
                        questions["/data/final_note"] = [final_note] if final_note else []
                    blobs, sent, stored = Blobs(), [], []
                    result = observe.app(
                        served, blobs, label=f"{journey}-{branch}", archive=archive, commands=["m0-f0"],
                        questions=questions, delivered=True, sent=sent, stored=stored,
                        installation_languages=("en",), repeat_additions=2 if outer == "added" else None,
                    )
                    walk = blobs.get_json(result["answer"])
                    observed[branch] = {"answer": walk, "sent": [one.decode() for one in sent], "stored": stored}
                    android_walk_evidence(observed)
                    assert len(sent) == len(stored) == 1, observed[branch]
                    assert stored[0]["form"]["normal"], observed[branch]
                    blocks = list(etree.fromstring(sent[0]).iter(f"{CASE}case"))
                    rows = outer_rows(etree.fromstring(sent[0]), outer)
                    expected = [f"{row}-{inner}" for row in range(rows) for inner in range(count)]
                    if managed:
                        expected.append(final_note)
                    assert [block.get("case_id") for block in blocks] == [served.usercase_id] * len(expected), (
                        observed[branch]["sent"]
                    )
                    assert [block.findtext(f"{CASE}update/{CASE}visits") or "" for block in blocks] == expected, (
                        observed[branch]["sent"]
                    )
                    if expected:
                        worker = stored[0]["cases"][served.usercase_id]
                        assert (worker["properties"].get("visits") or "") == expected[-1], observed[branch]["stored"]

        checked("source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 0, "/data/count", journey,
        )
        checked("published")
        later_review()
