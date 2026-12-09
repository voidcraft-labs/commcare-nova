"""CommCare Android runs a form's repeated updates of the worker's record and a shared entry's update of it in order.

hq-advanced's "Member visits" form with ``save_to_case_worker_rows_beside_a_shared_entry_s_worker_load`` (the variant
``hq-advanced/save-to-case-worker-rows-beside-a-shared-entry-s-worker-load``): a Save to Case update of the worker's
record writes ``notes`` (``row-<position>``) in each row of a counted repeat, and a second entry of the form ("Visit
as the worker", alone in its own menu, ``m3-f0``) loads the signed-in worker's own record under the member's tag, so
the form's Advanced Case Management write of ``notes`` reaches the worker's record too. Installed from HQ's release
on a device whose network is HQ's views, the worker opens that entry, chooses the household, answers the row count
and the note, finishes and sends the form: the instance holds one block of the worker's own record per row, in row
order, then Case Management's block of the same record; the device applies them in that order (Core's
``CaseXmlParser``) and HQ's receiver keeps the last value sent (``casexml/apps/case/xform.py::get_case_updates``
sorts one case's blocks stably by their first action). Another worker's record keeps its value on the device. The
same holds on the app as HQ made it and after Nova reads it, publishes it back and HQ's form builder and Advanced
Case Management page save it (``proof/formplayer/test_shared_worker_load.py`` is the Web Apps walk).

The plausible failures: blocks in another order than the form's, so a row's value wins; a row's block naming
another record than the signed-in worker's; the shared entry's load opening another record on a device.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.android import observe
from proof.formplayer import hq as formplayer
from proof.formplayer.test_own_case_overlap import _republish_overlap
from proof.formplayer.test_shared_worker_load import BASE, OTHER_WORKER, _database
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.observe import publish
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")

CASE = "{http://commcarehq.org/case/transaction/v2}"
COMMAND = "m3-f0"
FORM_ENTRY = "FormEntryActivity"


def _form(answer):
    (form,) = [
        step["form"] for step in answer["walks"][COMMAND].get("steps", [])
        if step.get("screen") == FORM_ENTRY and "form" in step
    ]
    return form


def _walk(unit, app_id, document, stage, android_walk_evidence, observed):
    with formplayer.serve(
        unit, document, app_id, database=_database(), platforms={"android"}, label=stage,
    ) as served:
        archive = observe.release_archive(served)
        for rows in (0, 2):
            branch = f"{stage}-{rows}"
            blobs, sent, stored = Blobs(), [], []
            result = observe.app(
                served, blobs, label=branch, archive=archive, commands=[COMMAND],
                questions={"/data/row_count": [str(rows)], "/data/notes": ["Final"]},
                delivered=True, sent=sent, stored=stored, installation_languages=("en",),
            )
            walk = blobs.get_json(result["answer"])
            form = _form(walk)
            observed[branch] = {
                "ended": form.get("ended"), "saved": form.get("saved"),
                "sent": [one.decode() for one in sent], "stored": stored,
            }
            android_walk_evidence(observed)
            assert form["saved"]["finishing"] is True, observed[branch]
            assert len(sent) == len(stored) == 1, observed[branch]
            assert stored[0]["form"]["normal"], observed[branch]
            blocks = [
                (block.get("case_id"), block.findtext(f"{CASE}update/{CASE}notes"))
                for block in etree.fromstring(sent[0]).iter(f"{CASE}case")
                if block.find(f"{CASE}update/{CASE}notes") is not None
            ]
            expected = [*(f"row-{row}" for row in range(rows)), "Final"]
            assert blocks == [(served.usercase_id, value) for value in expected], blocks
            # The device names a record by an id other than the one it restored, so each worker's record is told
            # by the worker it belongs to: the other worker's keeps its value, the signed-in worker's takes the
            # last block's.
            workers = [
                (case["properties"].get("hq_user_id"), case.get("name"), case["properties"].get("notes"))
                for case in form["saved"]["cases"]
                if case.get("type") == "commcare-user"
            ]
            others = [notes for user, name, notes in workers if user == "another-worker"]
            own = [notes for user, name, notes in workers if user != "another-worker"]
            assert [name for user, name, _ in workers if user == "another-worker"] == [OTHER_WORKER], workers
            assert others == ["Before"], workers
            assert own == ["Final"], workers
            assert stored[0]["cases"][served.usercase_id]["properties"].get("notes") == "Final", stored


def test_android_applies_the_rows_and_the_shared_entry_s_worker_update_in_form_order(
    hq, android_documents, editor_driver, android_walk_evidence, android_evidence,
):
    from proof.hq import operations
    from proof.matrix.registry import named_change

    document = android_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(
        configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE", "USERCASE"},
    )
    observed = {}
    with hq_check(configuration) as (unit, _):
        with unit.operation("android-shared-worker-load:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
            app = operations.held_app(unit, app_id)
            app.cloudcare_enabled = True
            app.save()
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        named_change("save_to_case_worker_rows_beside_a_shared_entry_s_worker_load")(authoring, app_id)
        _walk(unit, app_id, document, "source", android_walk_evidence, observed)
        _republish_overlap(
            unit, app_id, "android-shared-worker-load", editor_driver, android_evidence, base=BASE, menu=1,
            form_index=0,
        )
        _walk(unit, app_id, document, "reopened", android_walk_evidence, observed)
    android_evidence(
        "android-shared-worker-load", {branch: {"ended": one["ended"]} for branch, one in observed.items()},
    )
