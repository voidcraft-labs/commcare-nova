"""Web Apps runs a form's repeated updates of the worker's record and a shared entry's update of it in form order.

hq-advanced's "Member visits" form with ``save_to_case_worker_rows_beside_a_shared_entry_s_worker_load``: a Save to
Case update of the worker's record writes ``notes`` (``row-<position>``) in each row of a counted repeat, and a
second entry of the form ("Visit as the worker", alone in its own menu) loads the signed-in worker's own record under
the member's tag, so the form's Advanced Case Management write of ``notes`` (``/data/notes``) reaches the worker's
record too. On
Formplayer's own application, served by HQ's views, the worker opens that entry, chooses the household, answers the
row count and the note and submits: the instance holds one block of the worker's own record per row, in row order,
then Case Management's block of the same record, and HQ's case processing keeps the last value sent
(``casexml/apps/case/xform.py::get_case_updates`` sorts one case's blocks stably by their first action). Another
worker's record keeps its value. The same holds on the app as HQ made it and after Nova reads it, publishes it back
and HQ's form builder and Advanced Case Management page save it.

The plausible failures: blocks in another order than the form's, so the rows' last value wins; a row's block naming
another record than the signed-in worker's; Nova refusing the app it reads or publishing the shared entry's load
without its write.
"""

from dataclasses import replace

from lxml import etree

from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_own_case_overlap import _republish_overlap
from proof.formplayer.walk import questions, screen_kind
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish

BASE = "hq-advanced"
HOUSEHOLD = "shared-worker-household"
OTHER_WORKER = "shared-worker-other-record"
ENTRY = "Visit as the worker"
CASE_NS = "{http://commcarehq.org/case/transaction/v2}"
STAMP = "2025-12-01T08:00:00.000Z"


def _database():
    def record(case_id, kind, properties):
        return casedata.CaseRecord(case_id, kind, case_id, casedata.USER_ID, STAMP, STAMP, None, properties)

    return casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        record(HOUSEHOLD, "household", ()),
        record(OTHER_WORKER, "commcare-user", (("hq_user_id", "another-worker"), ("notes", "Before"))),
    ))


def _open_entry(web):
    remaining = ["Worker visits", ENTRY]
    screen = web.navigate()
    for _ in range(6):
        kind = screen_kind(screen)
        if kind == "form":
            assert screen["title"] == ENTRY, screen
            return screen
        if kind == "commands":
            command, = [index for index, value in enumerate(screen["commands"])
                        if value["displayText"] == remaining[0]]
            remaining.pop(0)
            screen = web.navigate([*screen["selections"], str(command)])
        elif kind == "entities":
            assert HOUSEHOLD in {entity["id"] for entity in screen["entities"]}, screen
            screen = web.navigate([*screen["selections"], HOUSEHOLD])
        else:
            raise AssertionError(screen)
    raise AssertionError(f"Formplayer did not open {ENTRY}.")


def _walk(unit, app_id, document, runner, stage):
    from corehq.form_processor.models import CommCareCase

    observed = {}
    with formplayer.serve(unit, document, app_id, runner=runner, database=_database(), label=stage) as served:
        for rows in (0, 2):
            with served.run(f"{stage}-{rows}"):
                web = apps.web(runner, served)
                form = _open_entry(web)
                fields = {node.get("binding"): node for node in questions(form["tree"])}
                count = fields["/data/row_count"]["ix"]
                answered = web.answer(form["session_id"], count, str(rows))
                assert answered["status"] == "accepted", answered
                sent = len(served.hq.submissions)
                reply = web.submit(form["session_id"], {count: str(rows), fields["/data/notes"]["ix"]: "Final"})
                assert reply["status"] == "success", str({
                    "stage": stage, "rows": rows, "errors": reply.get("errors"),
                    "instances": [item.instance.decode() for item in served.hq.submissions[sent:]],
                })
                submission, = served.hq.submissions[sent:]
                blocks = [
                    (block.get("case_id"), block.findtext(f"{CASE_NS}update/{CASE_NS}notes"))
                    for block in etree.fromstring(submission.instance).iter(f"{CASE_NS}case")
                    if block.find(f"{CASE_NS}update/{CASE_NS}notes") is not None
                ]
                expected = [*(f"row-{row}" for row in range(rows)), "Final"]
                kept = {
                    "worker": CommCareCase.objects.get_case(served.usercase_id, served.domain)
                    .get_case_property("notes"),
                    "other": CommCareCase.objects.get_case(OTHER_WORKER, served.domain).get_case_property("notes"),
                }
                observed[rows] = {"sent": [value for _, value in blocks], "kept": kept}
                assert blocks == [(served.usercase_id, value) for value in expected], (
                    blocks, submission.instance.decode(),
                )
                assert kept == {"worker": "Final", "other": "Before"}, observed[rows]
    return observed


def test_web_apps_applies_the_rows_and_the_shared_entry_s_worker_update_in_form_order(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from proof.hq import operations
    from proof.matrix.registry import named_change

    document = formplayer_documents[BASE]
    configuration = document.exports["minimum"].configuration.hq()
    configuration = replace(
        configuration, privileges=configuration.privileges | {"VELLUM_SAVE_TO_CASE", "USERCASE"},
    )
    with hq_check(configuration) as (unit, _):
        with unit.operation("shared-worker-load:source", BASE.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
            app = operations.held_app(unit, app_id)
            app.cloudcare_enabled = True
            app.save()
        authoring = Authoring(unit, {}, base=BASE, operation=unit.operation)
        named_change("save_to_case_worker_rows_beside_a_shared_entry_s_worker_load")(authoring, app_id)
        observed = {"source": _walk(unit, app_id, document, formplayer_runner, "shared-worker-load")}
        _republish_overlap(
            unit, app_id, "shared-worker-load", editor_driver, evidence, base=BASE, menu=1, form_index=0,
        )
        observed["reopened"] = _walk(unit, app_id, document, formplayer_runner, "shared-worker-load-reopened")
        assert observed["reopened"] == observed["source"]
    evidence("shared-worker-load", observed)
