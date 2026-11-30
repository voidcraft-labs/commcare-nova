"""HQ's own answers to the reads and requests Nova's tests serve, retained byte for byte (``proof/hq-reads/``).

Nova's tests never write an answer of HQ's by hand: a test that needs one
serves a file under ``proof/hq-reads/`` (``__tests__/helpers/retainedHqReads.ts``).
Each group here makes every state and every read itself, each read in a
determinism operation of its own (``proof.hq.determinism``), writes each
answer to the run's ``<output>/hq-reads/<group>/``, and holds the committed
directory to it byte for byte, so a pin that changes one of HQ's answers
fails here and Nova's tests are never fed a stale one. Each file is
``{ status, headers?, body? }`` (``operations.HqAnswer.retained``): the
headers Nova's client reads, and the body as HQ sent it.

Every request is made through ``operations.api_request`` (one read of the
``reading`` group through ``operations.client_request``, behind HQ's
middleware as well), so HQ's URLconf, API-key authentication, permission
check, privilege check and rate limiter run, the limiter over counters the
harness answers: within its limits (``seams.api_rate_limits``), or as Redis
does (``seams.RedisCounters``) for the answers it refuses with 429.

- ``publish``: the source read of a live app (``navigation-base`` as Nova's
  first publish leaves it), of the empty shell, of an app HQ's own delete
  soft-deleted, of a linked app, of an id HQ does not hold, and of an app
  made before step 2 (a create that carried forms, then an update), the
  update HQ answers for a deleted, a missing and a linked app, and the
  import HQ refuses at its limiter's floor within a second and within a
  minute.
- the drift groups: for each of the six documents ``DRIFT_DOCUMENTS``
  names, published as Nova's first publish leaves it, two reads of the
  unchanged app (``app-source``, ``app-source-again``), one read after each save its ``hq-side.json``
  names, each made over A in a fork of its own
  (``app-source-after-<save>``), for ``case-list-inline`` the read after
  Nova's media upload, for ``targeted-hq-side-lookup`` the table list and
  the table's rows, and beside them the ownership descriptor the capture
  wrote for the content import (``ownership``); ``navigation-base`` given
  every form-id reference path and two report configs by HQ's own models
  (``hq-built/``); the shell of ``navigation-base`` and the same shell with
  a menu HQ's model added (``shell/``); three lookup tables Nova's workbook
  grammar uploads and HQ's models shape, with their rows, after HQ's table
  editor adds a column and after it renames a tag (``lookups/``); places the
  location resource makes, updates with their own values, archives and
  deletes, its refusals of a create over an archived place, and the level
  resource's refusal of a write (``places/``); and the upload view's answers
  to Nova's captured workbook, to a file that is no workbook and to a
  request with none (``lookup-upload/``).
- the migration groups: each migration witness's A, published as Nova's
  first publish before step 5 left it, read once (``app-source``).
- ``reading``: the reads that bring an app in, over ``navigation-base`` as
  Nova's first publish leaves it with a linked app, a remote app, a
  soft-deleted app and a build beside it: the app list, and the app list at
  the limiter's floor; the API access probe with the privilege, without it
  and under a role lacking ``access_api``; the application resource of the
  live app, of an app one of whose forms HQ cannot summarize, without the
  privilege (for a member's key and for a superuser's, the second through
  HQ's middleware), with ``API_BLACKLIST`` on, under a role lacking
  ``access_api``, of the linked, the deleted and the remote app, of an app of
  another project space, of a build, and at the limiter's floor; the source
  read of the remote app and of the other project space's app; the source
  read and the application resource of the ``hq-built`` app with two mirror
  menus added; the current version before and after a save; the rows of a
  table one of whose rows holds a field with no value; and the project space
  list, whole, and filtered by ``SAVE_ONLY_EDITED_FORM_FIELDS`` with that
  flag on and off. Its requests are ``proof/hq/operations.py``'s.

Each read's project space is the document's configuration (a witness's
retained one) with HQ's API access privilege beside it, which every one of
these resources requires. A read whose view raised is ``{"exception": <its
class name>}``. Beside them it holds the two premises the comparison rests
on: HQ's form-id reference paths are the four the normalization replaces,
and a stored document lacking a declared key at its manifest default reads
back at that default (``Detail.display`` alone excepted). The editors' saves
over ``navigation-base`` and the shell are
``proof/editors/test_retained_reads.py``'s, which this module leaves out of
what it holds.

The plausible failures: an answer written by hand that HQ never gives, a
read made outside HQ's own authentication and limiter (so a refusal Nova
classifies is not HQ's), a file that moves run to run (a read outside its
operation, or a list HQ asks its database for in no order, which follows
where Postgres placed each row), and a committed file left stale by a pin
move.
"""

from __future__ import annotations

import dataclasses
import json
from contextlib import contextmanager
from pathlib import Path

import pytest

from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.conftest import MIGRATION_WITNESSES, nova_shaped_upload, retained_migration_a
from proof.hq.seams import RedisCounters, api_rate_limits, rate_counters
from proof.matrix.retained import Retained

PROOF_DIR = Path(__file__).resolve().parents[1]
READS = PROOF_DIR / "hq-reads"
DOCUMENT = "navigation-base"
# An app id HQ has never held.
MISSING_APP = "nova-proof-missing-app"
MEMBER = "member@example.org"

PUBLISH_FILES = (
    "import-429-minute",
    "import-429-second",
    "source-after-create-then-update",
    "source-deleted",
    "source-linked",
    "source-live",
    "source-missing",
    "source-shell",
    "update-deleted",
    "update-linked",
    "update-missing",
)


@contextmanager
def _services(state):
    """What HQ's API needs beyond the check's seams: HQ's own Redis, where a user's save takes its lock
    (``proof.hq.redis``), and the commit callbacks HQ's saves register, run where production's commit runs
    them."""
    from proof.hq import redis as hq_redis

    with hq_redis.shared(None), state.committing():
        yield


@contextmanager
def _operation(state, label):
    with state.operation(f"retained:{label}", label.encode()):
        yield


def _first_publish(state, export):
    """Nova's first publish of the document (``proof.observe.publish.create``), as one operation."""
    from proof.observe import publish

    with _operation(state, "first-publish"):
        app_id, refusal, lookups = publish.create(state, export)
    assert refusal is None and (lookups is None or lookups["errors"] == []), (refusal, lookups)
    return app_id


def _app_file(captured):
    return json.loads(operations.upload_field(captured.upload(), "app_file"))


# The publish group --------------------------------------------------------------------------------------------


@pytest.mark.under_determinism
def test_the_publish_reads_nova_is_served_are_hqs_own(hq, core_runner, documents):
    document = documents[DOCUMENT]
    export = document.exports["minimum"]
    retained = Retained("publish")
    with hq_check(export.configuration.hq()) as (state, _), _services(state):
        with api_rate_limits(state):
            with _operation(state, "api-user"):
                member = operations.seed_api_user(state, MEMBER)

            def read(name, app_id):
                with _operation(state, name):
                    return retained.keep(name, operations.source_read(state, app_id, member))

            def update(name, app_id):
                with _operation(state, name):
                    upload = operations.with_app_id(export.content.upload(), app_id)
                    return retained.keep(name, operations.import_request(state, upload, member))

            with _operation(state, "shell"):
                shell_id = operations.apply_upload(state, export.create.upload()).response["app_id"]
            shell = read("source-shell", shell_id)
            with _operation(state, "content"):
                filled = operations.apply_upload(state, operations.with_app_id(export.content.upload(), shell_id))
            assert filled.status == 200, filled.response
            live = read("source-live", shell_id)
            with state.fork():
                with _operation(state, "delete"):
                    operations.delete_app_through_view(state, shell_id)
                deleted = read("source-deleted", shell_id)
                update_deleted = update("update-deleted", shell_id)
            with state.fork():
                with _operation(state, "link"):
                    operations.link_app_through_hq(state, shell_id)
                linked = read("source-linked", shell_id)
                update_linked = update("update-linked", shell_id)
            missing = read("source-missing", MISSING_APP)
            update_missing = update("update-missing", MISSING_APP)
            with state.fork():
                # An app made before step 2: a create that carried the forms (HQ re-mints their ids), then the
                # update that sends Nova's.
                content = _app_file(export.content)
                with _operation(state, "create-with-forms"):
                    created = operations.apply_upload(state, nova_shaped_upload(content, content["name"]))
                created_id = created.response["app_id"]
                with _operation(state, "update-over-forms"):
                    operations.apply_upload(state, operations.with_app_id(export.content.upload(), created_id))
                orphaned = read("source-after-create-then-update", created_id)

        with rate_counters(RedisCounters()):
            with state.fork():
                # Two imports in one second: the second is refused at the limiter's floor.
                with _operation(state, "import-429-second"):
                    upload = operations.with_app_id(export.content.upload(), shell_id)
                    first = operations.import_request(state, upload, member)
                    second = retained.keep("import-429-second", operations.import_request(state, upload, member))
            with state.fork():
                # One import a second until the minute's limit refuses one.
                upload = operations.with_app_id(export.content.upload(), shell_id)
                answers = []
                for at in range(30):
                    with _operation(state, f"import-429-minute-{at}"):
                        answers.append(operations.import_request(state, upload, member))
                    if answers[-1].status == 429 and float(answers[-1].headers.get("Retry-After", "0")) > 2:
                        break
                minute = retained.keep("import-429-minute", answers[-1])

    shell_source = json.loads(shell.body)
    assert shell.status == 200 and shell_source["doc_type"] == "Application"
    assert shell_source["modules"] == [] and shell_source["_attachments"] == {} and shell_source["profile"] == {}
    live_source = json.loads(live.body)
    assert live.status == 200 and live_source["modules"] and live_source["modules"][0]["forms"]
    for module in live_source["modules"]:
        for form in module["forms"]:
            assert f"{form['unique_id']}.xml" in live_source["_attachments"], form["unique_id"]
    assert deleted.status == 200 and json.loads(deleted.body)["doc_type"] == "Application-Deleted"
    assert update_deleted.status == 400, update_deleted
    assert linked.status == 200 and json.loads(linked.body)["doc_type"] == "LinkedApplication"
    assert update_linked.status == 400, update_linked
    assert missing.retained() == {"status": 404}
    assert update_missing.status == 404 and json.loads(update_missing.body) == {
        "success": False,
        "error": "Application not found",
    }
    orphaned_source = json.loads(orphaned.body)
    forms = [form for module in orphaned_source["modules"] for form in module["forms"]]
    assert len([name for name in orphaned_source["_attachments"] if name.endswith(".xml")]) > len(forms)
    assert first.status == 200 and second.status == 429
    assert float(second.headers["Retry-After"]) <= 2, second.headers
    assert minute.status == 429 and float(minute.headers["Retry-After"]) > 2, [a.retained() for a in answers]
    retained.hold(READS / "publish")
    assert sorted(retained.made) == sorted(PUBLISH_FILES)


# The drift groups ---------------------------------------------------------------------------------------------

# The documents whose reads the drift comparison is proven over: a form link (a reference path), media, a person's
# saves in HQ of values Nova keeps and of settings Nova owns, and the lookup table.
DRIFT_DOCUMENTS = (
    "navigation-base",
    "search-registration-link",
    "case-list-inline",
    "targeted-hq-side-state",
    "targeted-hq-side-owned",
    "targeted-hq-side-lookup",
)
# The privilege HQ's application API requires (``api/resources/__init__.py::HqBaseResource``), which no corpus
# configuration grants since nothing an export holds reads it.
API_ACCESS = "API_ACCESS"
# The four paths ``models/base.py::FormIdProperty`` registers at the pin, which ``normalizeHqAppSource`` replaces
# with position tokens (``lib/deployment/hqSourceBaseline.ts``).
FORM_ID_REFERENCE_PATHS = {
    "modules[*].case_list_form.form_id",
    "modules[*].forms[*].form_links[*].form_id",
    "modules[*].forms[*].shadow_parent_form_id",
    "modules[*].schedule_phases[*].forms[*].form_id",
}
# The one declared key a stored document lacking it does not read back at its manifest default: HQ fills a
# detail's display from its position (``models/details.py``), where the manifest records null.
DEFAULT_EXCEPTIONS = {("Detail", "display")}
SURFACE = PROOF_DIR.parent / "lib" / "commcare" / "surface" / "surface.json"


def _editors_file(name):
    """The files under ``navigation-base/`` and ``shell/`` the editors' saves write
    (``proof/editors/test_retained_reads.py``)."""
    return name.startswith("app-source-after-") and name.endswith("-save")


def _body(answer):
    assert answer.status == 200, answer.retained()
    return json.loads(answer.body)


def _forms(app):
    return [form for module in app["modules"] for form in module["forms"]]


def _with_api_access(export):
    """The export's project space with HQ's API access privilege beside what it grants."""
    configuration = export.configuration.hq()
    return dataclasses.replace(configuration, privileges=configuration.privileges | {API_ACCESS})


def _keep_raised(retained, name, read):
    """``read()``'s answer kept under ``name``, or, where HQ's view raised in place of answering, the exception's
    class name."""
    try:
        answer = read()
    except Exception as error:  # noqa: BLE001 (any exception HQ's view raises is what the file records)
        return retained.keep(name, {"exception": type(error).__name__})
    return retained.keep(name, answer)


def _ownership(export, name):
    """The ownership descriptor the capture wrote beside one import of the first publish
    (``proof/corpus/entryWriter.ts``: ``create.ownership.json``, ``content.ownership.json``)."""
    return json.loads((export.directory / f"{name}.ownership.json").read_text(encoding="utf-8"))


def _document_reads(documents, document_id, member_name):
    """One document's reads: the published app twice, after each of a person's saves, after its media, and its
    lookup table; and its ownership."""
    from proof.observe import hqside, publish

    document = documents[document_id]
    export = document.exports["minimum"]
    retained = Retained(document_id)
    retained.keep("ownership", _ownership(export, "content"))
    with hq_check(_with_api_access(export)) as (state, _), _services(state), api_rate_limits(state):
        with _operation(state, "api-user"):
            member = operations.seed_api_user(state, member_name)
        app_id = _first_publish(state, export)

        def read(name):
            with _operation(state, name):
                return retained.keep(name, operations.source_read(state, app_id, member))

        first = read("app-source")
        again = read("app-source-again")
        saves = document.hq_side or {}
        for kind, run in hqside.SAVES:
            if kind not in saves:
                continue
            with state.fork():
                # Each save opens its own operation through ``ops``, the one this test has always named it by.
                run(
                    state,
                    lambda _label, _digest, kind=kind: _operation(state, f"hq-side-{kind}"),
                    app_id,
                    kind,
                    saves[kind],
                )
                read(f"app-source-after-{kind}")
        if export.content.media_uploads():
            for request, _ in export.content.media_uploads():
                with _operation(state, "media"):
                    uploaded = publish.upload_media(state, app_id, request)
                assert uploaded["refused"] is None and uploaded["errors"] == [], uploaded
            read("app-source-after-media")
        if document_id == "targeted-hq-side-lookup":
            with _operation(state, "lookup-tables"):
                tables = retained.keep("lookup-tables", operations.lookup_tables_read(state, member))
            for table in _body(tables)["objects"]:
                with _operation(state, f"fixture-rows-{table['tag']}"):
                    retained.keep(
                        f"fixture-rows-{table['tag']}", operations.fixture_rows_read(state, table["id"], member)
                    )
    unread = sorted(set(saves) - {kind for kind, _ in hqside.SAVES} - set(hqside.STATEMENTS))
    assert not unread, unread
    forms = [form["unique_id"] for form in _forms(_body(first))]
    assert forms and not set(forms) & {form["unique_id"] for form in _forms(_body(again))}, document_id
    return retained


def _hq_built_app(state, app_id):
    """The published ``navigation-base`` given every form-id reference path by HQ's own models: a case-list form, an
    advanced menu holding two forms, a shadow form of the first and a two-phase visit schedule, and a report menu
    with two configs, one with a slug."""
    from corehq.apps.app_manager.models import (
        AdvancedModule,
        ReportAppConfig,
        ReportModule,
        SchedulePhase,
        SchedulePhaseForm,
    )

    app = operations.held_app(state, app_id)
    menu = app.get_module(0)
    register = next(form for form in menu.get_forms() if not form.requires_case())
    menu.case_list_form.form_id = register.unique_id
    menu.case_list_form.label = {app.langs[0]: "Register"}
    advanced = app.add_module(AdvancedModule.new_module("Schedule", app.langs[0]))
    advanced.case_type = menu.case_type
    first = advanced.new_form("First visit", app.langs[0])
    second = advanced.new_form("Second visit", app.langs[0])
    shadow = advanced.new_shadow_form("First visit again", app.langs[0])
    shadow.shadow_parent_form_id = first.unique_id
    advanced.has_schedule = True
    advanced.schedule_phases = [
        SchedulePhase(anchor="edd", forms=[SchedulePhaseForm(form_id=first.unique_id)]),
        SchedulePhase(anchor="add", forms=[SchedulePhaseForm(form_id=second.unique_id)]),
    ]
    reports = app.add_module(ReportModule.new_module("Reports", app.langs[0]))
    reports.report_configs = [
        ReportAppConfig(report_id="nova-proof-report-one"),
        ReportAppConfig(report_id="nova-proof-report-two", report_slug="second_report"),
    ]
    app.save()


def _hq_built(retained, export, member_name):
    """``navigation-base`` after HQ's own models give it every form-id reference path (``_hq_built_app``)."""
    with hq_check(_with_api_access(export)) as (state, _), _services(state), api_rate_limits(state):
        with _operation(state, "api-user"):
            member = operations.seed_api_user(state, member_name)
        app_id = _first_publish(state, export)
        with _operation(state, "hq-built"):
            _hq_built_app(state, app_id)
        reads = []
        for name in ("app-source", "app-source-again"):
            with _operation(state, f"hq-built-{name}"):
                reads.append(_body(retained.keep(name, operations.source_read(state, app_id, member))))
    first_read, again = reads
    advanced_menu = first_read["modules"][1]
    assert first_read["modules"][0]["case_list_form"]["form_id"] in {f["unique_id"] for f in _forms(first_read)}
    assert advanced_menu["forms"][2]["shadow_parent_form_id"] == advanced_menu["forms"][0]["unique_id"]
    assert [p["forms"][0]["form_id"] for p in advanced_menu["schedule_phases"]] == [
        advanced_menu["forms"][0]["unique_id"],
        advanced_menu["forms"][1]["unique_id"],
    ]
    first_configs = first_read["modules"][2]["report_configs"]
    again_configs = again["modules"][2]["report_configs"]
    # Each read mints every report config's uuid and fills an empty slug with the stored uuid, the same each time.
    assert {c["uuid"] for c in first_configs}.isdisjoint({c["uuid"] for c in again_configs})
    assert [c["report_slug"] for c in first_configs] == [c["report_slug"] for c in again_configs]
    assert first_configs[1]["report_slug"] == "second_report"


def _shell_reads(retained, export, member_name):
    """The shell ``navigation-base``'s create makes, and the same shell after HQ's own model adds a menu."""
    from corehq.apps.app_manager.models import Module

    retained.keep("ownership", _ownership(export, "create"))
    with hq_check(_with_api_access(export)) as (state, _), _services(state), api_rate_limits(state):
        with _operation(state, "api-user"):
            member = operations.seed_api_user(state, member_name)
        with _operation(state, "shell"):
            shell_id = operations.apply_upload(state, export.create.upload()).response["app_id"]
        with _operation(state, "shell-app-source"):
            shell = retained.keep("app-source", operations.source_read(state, shell_id, member))
        with _operation(state, "shell-menu"):
            app = operations.held_app(state, shell_id)
            app.add_module(Module.new_module("Added in HQ", app.langs[0]))
            app.save()
        with _operation(state, "shell-app-source-with-a-menu"):
            menu = retained.keep("app-source-with-a-menu", operations.source_read(state, shell_id, member))
    assert _body(shell)["modules"] == [] and len(_body(menu)["modules"]) == 1


@pytest.mark.under_determinism
def test_the_drift_reads_nova_is_served_are_hqs_own(hq, core_runner, documents):
    groups = [
        _document_reads(documents, document_id, f"member-{position}@example.org")
        for position, document_id in enumerate(DRIFT_DOCUMENTS)
    ]
    export = documents["navigation-base"].exports["minimum"]
    hq_built = Retained("hq-built")
    _hq_built(hq_built, export, "member-built@example.org")
    shell = Retained("shell")
    _shell_reads(shell, export, "member-shell@example.org")

    made = {group.group: group.made for group in groups}
    assert set(made["case-list-inline"]) >= {"app-source-after-media"}
    assert {"app-source-after-uiTranslations", "app-source-after-addOns"} <= set(made["targeted-hq-side-state"])
    assert {"lookup-tables", "app-source-after-lookupTable"} <= set(made["targeted-hq-side-lookup"])
    for group in (*groups, hq_built, shell):
        group.hold(READS / group.group, others=_editors_file)


# The migration groups -----------------------------------------------------------------------------------------


def _migration_reads(documents, document_id, member_name):
    """One witness's A, published as Nova's first publish before step 5 left it, read once (``app-source``)."""
    export, retained_a = retained_migration_a(documents[document_id])
    retained = Retained(document_id)
    with hq_check(_with_api_access(export)) as (state, _), _services(state), api_rate_limits(state):
        with _operation(state, "api-user"):
            member = operations.seed_api_user(state, member_name)
        app_id = _first_publish(state, export)
        with _operation(state, "app-source"):
            read = retained.keep("app-source", operations.source_read(state, app_id, member))
    assert len(_body(read)["modules"]) == len(_app_file(export.content)["modules"]), document_id
    return retained, retained_a


@pytest.mark.under_determinism
def test_the_migration_reads_nova_is_served_are_hqs_own(hq, core_runner, documents):
    groups = [
        _migration_reads(documents, document_id, f"member-migration-{position}@example.org")
        for position, document_id in enumerate(MIGRATION_WITNESSES)
    ]
    for group, retained_a in groups:
        if retained_a:
            group.hold(READS / group.group)
            continue
        # With no A retained, the read is written for retention beside it, and nothing can be committed yet.
        assert not (READS / group.group).exists(), (
            f"proof/hq-reads/{group.group}/ holds a read of the witness's A, and proof/migrations/{group.group}/"
            f" retains no A it could be HQ's read of. Retain A (python3 -m proof.checks.controls <corpus>"
            f" {group.group} --migration-a) and copy {group.out} into proof/hq-reads/{group.group}/ from the same run."
        )


def _lookup_workbook(tables):
    """An ``.xlsx`` in the header grammar Nova's lookup workbook writes (``lib/commcare/lookup/workbook.ts``): the
    ``types`` sheet naming each table's tag, ``is_global?`` and fields, and each table's sheet of ``field: <name>``
    columns, each row new."""
    from io import BytesIO

    from couchexport.export import export_raw
    from couchexport.models import Format

    widest = max(len(fields) for _, fields, _ in tables)
    types_headers = ("Delete(Y/N)", "table_id", "is_global?", *(f"field {n}" for n in range(1, widest + 1)))
    types_rows = [("N", tag, "yes", *fields, *([""] * (widest - len(fields)))) for tag, fields, _ in tables]
    sheets = [("types", types_headers, types_rows)]
    for tag, fields, rows in tables:
        sheets.append(
            (tag, ("UID", "Delete(Y/N)", *(f"field: {field}" for field in fields)), [("", "N", *row) for row in rows])
        )
    out = BytesIO()
    export_raw(
        [(name, headers) for name, headers, _ in sheets],
        [(name, rows) for name, _, rows in sheets],
        out,
        format=Format.XLS_2007,
    )
    return out.getvalue()


def _shape_rich(state):
    """``rich`` as HQ's models keep it: not global, a property on its ``name`` field, a row attribute, and its
    second row holding two values in one field."""
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField

    table = LookupTable.objects.get(domain=state.domain, tag="rich")
    table.is_global = False
    table.fields = [TypeField(name="code"), TypeField(name="name", properties=["lang"])]
    table.item_attributes = ["zone"]
    table.save()
    first, second = LookupTableRow.objects.iter_rows(state.domain, tag="rich")
    first.fields = {"code": [Field(value="north")], "name": [Field(value="North", properties={"lang": "en"})]}
    first.item_attributes = {"zone": "upland"}
    first.save()
    second.fields = {
        "code": [Field(value="south")],
        "name": [Field(value="South", properties={"lang": "en"}), Field(value="Sud", properties={"lang": "fr"})],
    }
    second.item_attributes = {"zone": "coastal"}
    second.save()


def _table_editor(state, table, body):
    """A save of HQ's lookup table editor (``fixtures/views.py::update_tables``, the PUT its page sends)."""
    from django.urls import resolve, reverse

    from proof.hq import requests as hq_requests

    path = reverse("update_lookup_tables", args=[state.domain, table])
    match = resolve(path)
    response = match.func(
        hq_requests.raw(state, "PUT", path, json.dumps(body).encode(), "application/json"), *match.args, **match.kwargs
    )
    assert response.status_code == 200 and "validation_errors" not in json.loads(response.content), response.content


def _lookup_reads(retained, export, member_name):
    """Three tables Nova's workbook grammar uploads and HQ's models shape, read through the two resources Nova's
    drift check reads, then after HQ's table editor adds a column and, apart, renames a tag."""
    from corehq.apps.fixtures.models import LookupTable

    long_rows = [(f"{n:04}", f"Place {n}") for n in range(1005)]
    workbook = _lookup_workbook(
        [
            ("plain", ("code", "name"), [("001", "Clinic"), ("002", "Hospital")]),
            ("rich", ("code", "name"), [("north", "North"), ("south", "South")]),
            ("long", ("code", "name"), long_rows),
        ]
    )
    with hq_check(_with_api_access(export)) as (state, _), _services(state), api_rate_limits(state):
        with _operation(state, "api-user"):
            member = operations.seed_api_user(state, member_name)
        with _operation(state, "lookup-upload"):
            uploaded = operations.upload_lookup_workbook(state, workbook, replace=True)
            assert uploaded.errors == [], uploaded.errors
            _shape_rich(state)
        with _operation(state, "lookup-tables"):
            tables = {
                t["tag"]: t
                for t in _body(retained.keep("lookup-tables", operations.lookup_tables_read(state, member)))["objects"]
            }
        # The table resource read, through HQ's own resource class, serves what the API answered.
        assert {
            tag: {k: v for k, v in table.items() if k not in ("id", "resource_uri", "tag")}
            for tag, table in tables.items()
        } == operations.served_lookup_tables(state)
        for tag in ("plain", "rich"):
            with _operation(state, f"fixture-rows-{tag}"):
                rows = retained.keep(
                    f"fixture-rows-{tag}", operations.fixture_rows_read(state, tables[tag]["id"], member)
                )
            assert [{"fields": row["fields"]} for row in _body(rows)["objects"]] == operations.served_lookup_rows(
                state, tag
            )
        with _operation(state, "selected-rich-row-details"):
            table = tables["rich"]
            selected = [row["id"] for row in _body(rows)["objects"]]
            details = [_body(operations.api_request(
                state, "GET", f"/a/{state.domain}/api/lookup_table_item/v1/{row_id}/", credential=member,
            )) for row_id in selected]
            assert [row["id"] for row in details] == selected
            assert all(row["data_type_id"] == table["id"] for row in details)
            assert [(row["sort_key"], row["id"]) for row in details] == sorted(
                (row["sort_key"], row["id"]) for row in details)
            assert [row["item_attributes"] for row in details] == [{"zone": "upland"}, {"zone": "coastal"}]
            assert [row["fields"]["name"]["field_list"] for row in details] == [
                [{"field_value": "North", "properties": {"lang": "en"}}],
                [{"field_value": "South", "properties": {"lang": "en"}},
                 {"field_value": "Sud", "properties": {"lang": "fr"}}],
            ]
        with _operation(state, "fixture-rows-long-1"):
            table_id = tables["long"]["id"]
            first, later, all_rows = operations.lookup_pages(state, member, table_id)
            page = _body(retained.keep("fixture-rows-long-1", first))
        with _operation(state, "fixture-rows-long-2"):
            assert set(later) == {f"fixture-page-{table_id}-1000"}
            last = _body(retained.keep("fixture-rows-long-2", later[f"fixture-page-{table_id}-1000"]))
            assert all_rows == page["objects"] + last["objects"]
        plain = LookupTable.objects.get(domain=state.domain, tag="plain").id.hex
        with state.fork():
            with _operation(state, "column-added"):
                _table_editor(
                    state,
                    plain,
                    {
                        "tag": "plain",
                        "is_global": True,
                        "description": "",
                        "fields": {"code": {}, "name": {}, "region": {"is_new": True}},
                    },
                )
            with _operation(state, "lookup-tables-after-column-added"):
                retained.keep("lookup-tables-after-column-added", operations.lookup_tables_read(state, member))
            with _operation(state, "fixture-rows-plain-after-column-added"):
                raised = _keep_raised(
                    retained,
                    "fixture-rows-plain-after-column-added",
                    lambda: operations.fixture_rows_read(state, plain, member),
                )
        with state.fork():
            with _operation(state, "renamed"):
                _table_editor(
                    state,
                    plain,
                    {"tag": "plain_renamed", "is_global": True, "description": "", "fields": {"code": {}, "name": {}}},
                )
            with _operation(state, "lookup-tables-after-rename"):
                renamed = retained.keep("lookup-tables-after-rename", operations.lookup_tables_read(state, member))
    assert tables["plain"]["is_global"] is True and tables["rich"]["is_global"] is False
    assert page["meta"]["total_count"] == 1005 and len(page["objects"]) == 1000
    assert page["meta"]["next"].startswith("?") and last["meta"]["next"] is None and len(last["objects"]) == 5
    assert {row["id"] for row in page["objects"]}.isdisjoint({row["id"] for row in last["objects"]})
    assert "exception" in raised
    renamed_tables = {t["id"]: t["tag"] for t in _body(renamed)["objects"]}
    assert renamed_tables[tables["plain"]["id"]] == "plain_renamed"


def _places_reads(retained, export, member_name):
    """Places the location resource's own PATCH makes, as Nova's push makes them (a parent with coordinates, a child
    without, and a second top-level place made after them), read through the inventory Nova reads: as made, after
    an update that sends a place its own values, after HQ archives it, and apart after HQ
    deletes it; HQ's refusals of a create over the archived place; and the level resource's refusal of a write."""
    from corehq.apps.locations.models import LocationType, SQLLocation

    with hq_check(_with_api_access(export)) as (state, _), _services(state), api_rate_limits(state):
        with _operation(state, "api-user"):
            member = operations.seed_api_user(state, member_name, edit_locations=True)
        with _operation(state, "levels"):
            region = LocationType.objects.create(domain=state.domain, name="Region", code="region")
            LocationType.objects.create(domain=state.domain, name="District", code="district", parent_type=region)
        with _operation(state, "parent"):
            made = operations.location_patch(
                state,
                [
                    {
                        "name": "North",
                        "site_code": "north",
                        "location_type_code": "region",
                        "latitude": "12.5",
                        "longitude": "-1.123456789012345",
                    }
                ],
                member,
            )
            assert made.status == 202, made.retained()
        parent = SQLLocation.objects.get(domain=state.domain, site_code="north").location_id
        with _operation(state, "child"):
            made = operations.location_patch(
                state,
                [
                    {
                        "name": "North clinic",
                        "site_code": "north_clinic",
                        "location_type_code": "district",
                        "parent_location_id": parent,
                    }
                ],
                member,
            )
            assert made.status == 202, made.retained()
        # A place made after the child, so the child is not last and the update that sends it its own values
        # moves it in the inventory's order (``last_modified``).
        with _operation(state, "later"):
            made = operations.location_patch(
                state, [{"name": "South", "site_code": "south", "location_type_code": "region"}], member
            )
            assert made.status == 202, made.retained()
        with _operation(state, "locations"):
            listed = _body(retained.keep("locations", operations.locations_read(state, member)))
        with _operation(state, "locations-v1"):
            details = _body(retained.keep("locations-v1", operations.location_external_ids_read(state, member)))
        by_id = {place["location_id"]: place for place in details["objects"]}
        assert set(by_id) == {place["location_id"] for place in listed["objects"]}
        for place in listed["objects"]:
            assert by_id[place["location_id"]]["last_modified"] == place["last_modified"]
            assert "external_id" in by_id[place["location_id"]] and "external_id" not in place
        child = next(place for place in listed["objects"] if place["site_code"] == "north_clinic")
        with _operation(state, "unchanged-update"):
            fields = ("name", "site_code", "location_type_code", "parent_location_id", "location_data")
            made = operations.location_patch(
                state, [{"location_id": child["location_id"], **{key: child[key] for key in fields}}], member
            )
            assert made.status == 202, made.retained()
        with _operation(state, "locations-after-unchanged-update"):
            unchanged = _body(
                retained.keep("locations-after-unchanged-update", operations.locations_read(state, member))
            )
        with state.fork():
            with _operation(state, "archive"):
                SQLLocation.objects.get(location_id=child["location_id"]).archive()
            with _operation(state, "locations-after-archive"):
                retained.keep("locations-after-archive", operations.locations_read(state, member))
            again = {
                "name": "North clinic",
                "site_code": "north_clinic",
                "location_type_code": "district",
                "parent_location_id": parent,
            }
            with _operation(state, "create-over-archived-same-name"):
                same = retained.keep(
                    "create-over-archived-same-name", operations.location_patch(state, [again], member)
                )
            with _operation(state, "create-over-archived-other-site-code"):
                other = retained.keep(
                    "create-over-archived-other-site-code",
                    operations.location_patch(state, [{**again, "name": "North clinic annex"}], member),
                )
        with state.fork():
            with _operation(state, "delete"):
                SQLLocation.objects.get(location_id=child["location_id"]).full_delete()
            with _operation(state, "locations-after-delete"):
                retained.keep("locations-after-delete", operations.locations_read(state, member))
        with state.fork():
            from types import SimpleNamespace

            from corehq.apps.locations.fixtures import _get_metadata_node

            with _operation(state, "rich-place"):
                row = SQLLocation.objects.get(location_id=child["location_id"])
                row.name = None
                row.site_code = "École"
                row.external_id = " EXT 01 "
                row.latitude = "1234567890.0000000000"
                row.metadata = {"visits": 9007199254740993, "rate": 1.0, "ready": True,
                                "items": [None, "ward", False], "labels": {"z": "first", "a": "second"}}
                row.save()
                row.refresh_from_db()
                fields = [SimpleNamespace(slug=key) for key in [*row.metadata, "absent"]]
                worker = _get_metadata_node(row, fields)
                texts = {elem.tag: elem.text or "" for elem in worker}
                assert texts == {"visits": "9007199254740993", "rate": "1.0", "ready": "True",
                                 "items": "[None, 'ward', False]", "labels": "{'z': 'first', 'a': 'second'}",
                                 "absent": ""}
                retained.keep("rich-worker-fields", texts)
            with _operation(state, "rich-locations"):
                v2 = _body(retained.keep("rich-locations", operations.locations_read(state, member)))
            with _operation(state, "rich-locations-v1"):
                v1 = _body(retained.keep("rich-locations-v1", operations.location_external_ids_read(state, member)))
            rich = next(place for place in v2["objects"] if place["location_id"] == row.location_id)
            detail = next(place for place in v1["objects"] if place["location_id"] == row.location_id)
            assert detail["external_id"] == " EXT 01 " and "external_id" not in rich
            assert rich["site_code"] == "École" and rich["name"] is None
            assert rich["latitude"] == "1234567890.0000000000"
            assert list(rich["location_data"]["labels"]) == ["a", "z"]
        with _operation(state, "level-write"):
            level = retained.keep(
                "level-write", operations.location_type_write(state, member, {"name": "Ward", "code": "ward"})
            )
        with state.fork(), _operation(state, "import-place-id-workbook"):
            _apply_place_id_workbook(state, member, child["location_id"])
    by_code = {place["site_code"]: place for place in listed["objects"]}
    assert by_code["north"]["latitude"] == "12.5000000000" and by_code["north"]["longitude"] == "-1.1234567890"
    assert by_code["north_clinic"]["latitude"] is None
    assert [p["site_code"] for p in listed["objects"]] == ["north", "north_clinic", "south"]
    assert [p["site_code"] for p in unchanged["objects"]] == ["north", "south", "north_clinic"]
    assert same.status == 400 and "Location with same name and parent already exists." in same.body
    assert other.status == 400 and "another location already uses this site code" in other.body
    assert level.status == 401, level.retained()


def _apply_place_id_workbook(state, member, child_id):
    """Apply Nova's generated workbook using the same parser, tree validator and
    SQL writer as Organization's import. A second import leaves the row untouched."""
    from types import SimpleNamespace
    from xml.etree.ElementTree import Element

    from corehq.apps.locations.bulk_management import new_locations_import
    from corehq.apps.locations.fixtures import _fill_in_location_element
    from corehq.apps.locations.models import LocationType, SQLLocation
    from corehq.apps.users.models import WebUser
    from corehq.util.workbook_json.excel import WorkbookJSONReader

    path = PROOF_DIR / "hq" / "fixtures" / "place-external-id.xlsx"
    actor = WebUser.get_by_username(member.username)
    row = SQLLocation.objects.get(domain=state.domain, location_id=child_id)
    row.metadata = {"phone": "01923", "local_note": "ward α"}
    row.latitude = "1.2300000000"
    row.save()
    row.refresh_from_db()

    def neighbors():
        return list(SQLLocation.objects.filter(domain=state.domain).exclude(pk=row.pk).order_by("pk").values())

    def levels():
        return list(LocationType.objects.filter(domain=state.domain).order_by("pk").values())

    def row_values():
        return (row.location_id, row.name, row.site_code, row.location_type_id, row.parent_id,
                row.latitude, row.longitude, row.metadata)

    before = row_values(), neighbors(), levels()
    modified = row.last_modified
    for attempt in range(2):
        book = WorkbookJSONReader(str(path))
        progress = SimpleNamespace(worksheets=book.worksheets, add_progress=lambda *args: None)
        result = new_locations_import(state.domain, progress, actor)
        assert result.success, result.errors
        row.refresh_from_db()
        assert (row_values(), neighbors(), levels()) == before
        detail = operations.api_request(state, "GET", f"/a/{state.domain}/api/location/v1/{child_id}/",
                                        credential=member)
        assert detail.status == 200, detail.retained()
        assert _body(detail)["external_id"] == row.external_id == "EXT-α-01"
        fixture = Element("district")
        _fill_in_location_element(fixture, row, [SimpleNamespace(slug=k) for k in row.metadata])
        assert fixture.findtext("external_id") == row.external_id
        assert fixture.findtext("location_data/local_note") == "ward α"
        if attempt:
            assert modified == row.last_modified
            assert "Updated 0 existing locations" in result.messages
        modified = row.last_modified


def _lookup_upload_reads(retained, documents, member_name):
    """The upload view's JSON answers (``fixtures/views.py::upload_fixture_api``) to the workbook Nova's push
    captured for ``targeted-hq-side-lookup``, to a file that is no workbook and to a request with no file."""
    export = documents["targeted-hq-side-lookup"].exports["minimum"]
    captured = export.content.lookups
    with hq_check(_with_api_access(export)) as (state, _), _services(state), api_rate_limits(state):
        with _operation(state, "api-user"):
            # The upload needs the account's Edit Data permission
            # (``fixtures/dispatcher.py::require_can_edit_fixtures``).
            member = operations.seed_api_user(state, member_name, edit_data=True)

        def upload(name, body, content_type):
            with _operation(state, name):
                return retained.keep(
                    name,
                    operations.api_request(
                        state,
                        "POST",
                        f"/a/{state.domain}/fixtures/fixapi/",
                        credential=member,
                        body=body,
                        content_type=content_type,
                    ),
                )

        nova = upload("workbook", captured.upload().body, captured.content_type)
        boundary = "nova-proof-boundary"

        def form(fields):
            body = b"".join(
                f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"{extra}\r\n\r\n'.encode()
                + value
                + b"\r\n"
                for name, extra, value in fields
            )
            return body + f"--{boundary}--\r\n".encode(), f"multipart/form-data; boundary={boundary}"

        not_a_workbook = upload(
            "not-a-workbook",
            *form(
                [
                    ("replace", "", b"true"),
                    (
                        "file-to-upload",
                        '; filename="tables.xlsx"\r\nContent-Type: application/octet-stream',
                        b"not a workbook",
                    ),
                ]
            ),
        )
        no_file = upload("no-file", *form([("replace", "", b"true")]))
    assert nova.status == 200 and json.loads(nova.body)["code"] == 200, nova.retained()
    assert json.loads(not_a_workbook.body)["code"] != 200 and json.loads(no_file.body)["code"] != 200


@pytest.mark.under_determinism
def test_the_lookup_and_place_reads_nova_is_served_are_hqs_own(hq, core_runner, documents):
    # Nova's table push and HQ's table editor need the project space's lookup table privilege, which
    # targeted-hq-side-lookup's configuration grants.
    lookup_export = documents["targeted-hq-side-lookup"].exports["minimum"]
    lookups = Retained("lookups")
    _lookup_reads(lookups, lookup_export, "member-lookups@example.org")
    # The location resource needs the project space's locations privilege, which location-multirung's
    # configuration grants.
    places = Retained("places")
    _places_reads(places, documents["location-multirung"].exports["minimum"], "member-places@example.org")
    upload = Retained("lookup-upload")
    _lookup_upload_reads(upload, documents, "member-upload@example.org")
    for group in (lookups, places, upload):
        group.hold(READS / group.group)


# The reading group -------------------------------------------------------------------------------------------

READING_FILES = (
    "api-access",
    "api-access-no-permission",
    "api-access-no-plan",
    "application",
    "application-429",
    "application-api-cut-off",
    "application-build",
    "application-deleted",
    "application-error-module",
    "application-linked",
    "application-no-api-access",
    "application-no-api-access-superuser",
    "application-no-permission",
    "application-other-space",
    "application-remote",
    "application-shadow",
    "current-version",
    "current-version-after-save",
    "fixture-rows-empty-field",
    "list-apps",
    "list-apps-429",
    "project-spaces",
    "project-spaces-flag-off",
    "project-spaces-flag-on",
    "source-other-space",
    "source-remote",
    "source-shadow",
)
READER = "member-reading@example.org"
# A member whose role holds Edit Apps and not Access APIs.
READER_WITHOUT_API = "member-reading-no-api@example.org"
READER_SUPERUSER = "superuser-reading@example.org"
# The project space beside the configuration's that holds an app of its own, which the reads name from this one.
OTHER_SPACE = "nova-proof-other-space"
# The flag HQ answers every API request of a user or a project space it is on for with its cut-off sentence
# (``api/resources/__init__.py::HqBaseResource.dispatch``).
API_BLACKLIST = "API_BLACKLIST"
# The one flag a bring-in reads of its source project space, by the project-space list's filter.
SAVE_ONLY_EDITED = "SAVE_ONLY_EDITED_FORM_FIELDS"
XHTML = "http://www.w3.org/1999/xhtml"
XFORMS = "http://www.w3.org/2002/xforms"


def _flags_with(state, record, symbol, on):
    """The flag seam answering for the block from the configuration's flags with ``symbol`` on or off, as a
    sensitivity flip answers them (``proof/observe/sensitivity.py``)."""
    from proof.hq import seams

    flags = state.configuration.flags | {symbol} if on else state.configuration.flags - {symbol}
    return seams.flags(dataclasses.replace(state.configuration, flags=frozenset(flags)), record)


def _mirror_menus(state, app_id):
    """Two mirror menus added to the app by HQ's own model (``models/modules.py::ShadowModule.new_module``): one
    whose source is the app's first menu, and one that names no source."""
    from corehq.apps.app_manager.models import ShadowModule

    app = operations.held_app(state, app_id)
    mirror = app.add_module(ShadowModule.new_module("Mirror", app.langs[0]))
    mirror.source_module_id = app.get_module(0).unique_id
    app.add_module(ShadowModule.new_module("Mirror of nothing", app.langs[0]))
    app.save()


def _unsummarizable_form(state, app_id):
    """The app with a second menu HQ's model adds (the first menu's case type, one blank form), and its first menu's
    first form given a choice question whose one choice holds no value, which ``XForm.get_questions`` refuses
    (``app_manager/xform.py::XForm.get_questions``, its ``_get_select_question_option``) while the form still parses:
    the question has its data node and its bind, and only the summary of its options reads a value."""
    from corehq.apps.app_manager.models import Module
    from lxml import etree

    app = operations.held_app(state, app_id)
    first = app.get_module(0)
    added = app.add_module(Module.new_module("Added in HQ", app.langs[0]))
    added.case_type = first.case_type
    added.new_form("Added in HQ", app.langs[0])
    form = first.get_form(0)
    root = etree.fromstring(form.source.encode("utf-8"))
    model = root.find(f"{{{XHTML}}}head/{{{XFORMS}}}model")
    # The form's own instance, the one that names no id; the others are the external instances it reads.
    instance = next(found for found in model.findall(f"{{{XFORMS}}}instance") if found.get("id") is None)
    data = next(child for child in instance if isinstance(child.tag, str))
    name = etree.QName(data)
    etree.SubElement(data, etree.QName(name.namespace, "nova_proof_unsummarizable"))
    path = f"/{name.localname}/nova_proof_unsummarizable"
    etree.SubElement(model, f"{{{XFORMS}}}bind", nodeset=path, type="xsd:string")
    question = etree.SubElement(root.find(f"{{{XHTML}}}body"), f"{{{XFORMS}}}select1", ref=path)
    etree.SubElement(question, f"{{{XFORMS}}}label").text = "A choice HQ cannot summarize"
    choice = etree.SubElement(question, f"{{{XFORMS}}}item")
    etree.SubElement(choice, f"{{{XFORMS}}}label").text = "A choice with no value"
    form.source = etree.tostring(root, encoding="unicode")
    app.save()


def _table_with_an_empty_field(state):
    """A lookup table made by HQ's own models, one of whose rows holds no value in one of its fields. Returns the
    table's id."""
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField

    table = LookupTable.objects.create(
        domain=state.domain,
        tag="empty_field",
        is_global=True,
        fields=[TypeField(name="code"), TypeField(name="name")],
    )
    LookupTableRow.objects.create(
        domain=state.domain, table=table, fields={"code": [Field(value="001")], "name": []}, sort_key=0
    )
    return table.id.hex


def _answer(answers, name) -> operations.HqAnswer:
    """The answer kept under ``name``, which HQ gave rather than raised."""
    answer = answers[name]
    assert isinstance(answer, operations.HqAnswer), f"HQ raised {answer['exception']} for the read {name}."
    return answer


def _reading_reads(retained, export):
    """Every read of the reading group over one unit: ``navigation-base`` as Nova's first publish leaves it, with a
    linked app, a remote app, a soft-deleted app, a build of the published app and an app of another project space
    beside it. A read without API access on the project space's plan takes the privilege away for that read alone
    (``seams.withheld``), and one with a flag on or off flips it for that read alone (``_flags_with``); each fork
    puts back what its state changed. Returns each answer by name, and the ids the reads named."""
    from corehq import privileges, toggles
    from corehq.apps.app_manager.models import Application

    from proof.hq.seams import another_project_space, build_seams, withheld
    from proof.hq.state import domain_document
    from proof.webapps import hq as webapps_hq

    answers = {}
    ids = {}

    def kept(state, name, read):
        with _operation(state, name):
            answers[name] = _keep_raised(retained, name, read)

    configuration = _with_api_access(export)
    with hq_check(configuration) as (state, record), _services(state):
        with api_rate_limits(state):
            with _operation(state, "api-users"):
                member = operations.seed_api_user(state, READER)
                without_api = operations.seed_api_user(state, READER_WITHOUT_API, access_api=False)
                superuser = operations.seed_api_superuser(state, READER_SUPERUSER)
            app_id = ids["live"] = _first_publish(state, export)
            with _operation(state, "linked"):
                linked = ids["linked"] = operations.apply_upload(state, export.create.upload()).response["app_id"]
                operations.link_app_through_hq(state, linked)
            with _operation(state, "deleted"):
                deleted = ids["deleted"] = operations.apply_upload(state, export.create.upload()).response["app_id"]
                operations.delete_app_through_view(state, deleted)
            with _operation(state, "remote"):
                remote = ids["remote"] = operations.remote_app_through_hq(state)
            with _operation(state, "build"), build_seams():
                build = ids["build"] = webapps_hq._make_build(state, operations.held_app(state, app_id))._id

            kept(state, "list-apps", lambda: operations.app_list_read(state, member))
            kept(state, "api-access", lambda: operations.api_access_read(state, member))
            kept(state, "api-access-no-permission", lambda: operations.api_access_read(state, without_api))
            kept(state, "application", lambda: operations.application_read(state, app_id, member))
            with withheld(privileges.API_ACCESS):
                kept(state, "api-access-no-plan", lambda: operations.api_access_read(state, member))
                kept(state, "application-no-api-access", lambda: operations.application_read(state, app_id, member))
                kept(
                    state,
                    "application-no-api-access-superuser",
                    lambda: operations.client_request(
                        state, "GET", f"/a/{state.domain}/api/application/v1/{app_id}/", credential=superuser
                    ),
                )
            with _flags_with(state, record, API_BLACKLIST, True):
                kept(state, "application-api-cut-off", lambda: operations.application_read(state, app_id, member))
            kept(state, "application-no-permission", lambda: operations.application_read(state, app_id, without_api))
            kept(state, "application-linked", lambda: operations.application_read(state, linked, member))
            kept(state, "application-deleted", lambda: operations.application_read(state, deleted, member))
            kept(state, "application-remote", lambda: operations.application_read(state, remote, member))
            kept(state, "application-build", lambda: operations.application_read(state, build, member))
            kept(state, "source-remote", lambda: operations.source_read(state, remote, member))

            with another_project_space(OTHER_SPACE, configuration.privileges):
                with _operation(state, "other-space"):
                    # The second project space as the harness seeds its own (``proof.hq.state``).
                    state.couch.seed(domain_document(dataclasses.replace(configuration, domain=OTHER_SPACE)))
                    other = Application.new_app(OTHER_SPACE, "Another project space's app")
                    other.save()
                    ids["other"] = other.get_id
                kept(state, "application-other-space", lambda: operations.application_read(state, ids["other"], member))
                kept(state, "source-other-space", lambda: operations.source_read(state, ids["other"], member))

            slug = toggles.SAVE_ONLY_EDITED_FORM_FIELDS.slug
            kept(state, "project-spaces", lambda: operations.project_spaces_read(state, member))
            with _flags_with(state, record, SAVE_ONLY_EDITED, True):
                kept(
                    state,
                    "project-spaces-flag-on",
                    lambda: operations.project_spaces_read(state, member, feature_flag=slug),
                )
            with _flags_with(state, record, SAVE_ONLY_EDITED, False):
                kept(
                    state,
                    "project-spaces-flag-off",
                    lambda: operations.project_spaces_read(state, member, feature_flag=slug),
                )

            with state.fork():
                with _operation(state, "unsummarizable"):
                    _unsummarizable_form(state, app_id)
                kept(state, "application-error-module", lambda: operations.application_read(state, app_id, member))
            with state.fork():
                with _operation(state, "shadow-hq-built"):
                    _hq_built_app(state, app_id)
                with _operation(state, "shadow-mirrors"):
                    _mirror_menus(state, app_id)
                kept(state, "source-shadow", lambda: operations.source_read(state, app_id, member))
                kept(state, "application-shadow", lambda: operations.application_read(state, app_id, member))
            with state.fork():
                with _operation(state, "empty-field"):
                    table = _table_with_an_empty_field(state)
                kept(state, "fixture-rows-empty-field", lambda: operations.fixture_rows_read(state, table, member))

            kept(state, "current-version", lambda: operations.current_version_read(state, app_id, member))
            with _operation(state, "save"):
                operations.held_app(state, app_id).save()
            kept(state, "current-version-after-save", lambda: operations.current_version_read(state, app_id, member))

        # Two reads in one second: the second is refused at the limiter's floor, the counts of each kept apart.
        for name, read in (
            ("list-apps-429", lambda: operations.app_list_read(state, member)),
            ("application-429", lambda: operations.application_read(state, app_id, member)),
        ):
            with rate_counters(RedisCounters()), state.fork(), _operation(state, name):
                answers[f"{name}-first"] = read()
                answers[name] = retained.keep(name, read())
    return answers, ids


@pytest.mark.under_determinism
def test_the_reading_reads_nova_is_served_are_hqs_own(hq, core_runner, documents):
    export = documents[DOCUMENT].exports["minimum"]
    retained = Retained("reading")
    answers, ids = _reading_reads(retained, export)

    def body(name):
        return _body(_answer(answers, name))

    def refused(name):
        answer = _answer(answers, name)
        return answer.status, json.loads(answer.body)["error"]

    listed = {row["app_id"] for row in body("list-apps")["applications"]}
    assert listed == {ids["live"], ids["linked"], ids["remote"]}, (listed, ids)
    for name in ("list-apps-429", "application-429"):
        assert _answer(answers, f"{name}-first").status == 200 and _answer(answers, name).status == 429, name
    assert "Retry-After" in _answer(answers, "list-apps-429").headers
    assert body("api-access")["meta"]["limit"] == 1
    assert _answer(answers, "api-access-no-permission").status == 403
    plan = refused("api-access-no-plan")
    assert plan[0] == 401 and refused("application-no-api-access") == plan
    cut_off = refused("application-api-cut-off")
    assert cut_off[0] == 401 and cut_off[1] != plan[1]
    # A superuser's key through HQ's middleware either passes the plan check or meets it.
    assert _answer(answers, "application-no-api-access-superuser").status in (200, 401)
    application = body("application")
    assert application["id"] == ids["live"] and application["built_from_app_id"] is None
    assert [version["id"] for version in application["versions"]] == [ids["build"]]
    assert application["modules"] and all("error" not in module for module in application["modules"])
    no_permission = _answer(answers, "application-no-permission")
    assert no_permission.status == 403 and not no_permission.body
    assert body("application-linked")["id"] == ids["linked"]
    for name in ("application-deleted", "application-remote", "application-other-space"):
        assert _answer(answers, name).status == 404, name
    built = body("application-build")
    assert built["built_from_app_id"] == ids["live"] and built["versions"] == []
    # The menu one of whose forms HQ cannot summarize is an error entry, and the other is summarized whole.
    errored, whole = body("application-error-module")["modules"]
    assert set(errored) == {"error"} and "error" not in whole and whole["forms"]
    # The source read of another project space's app raises or answers 404.
    other_source = answers["source-other-space"]
    assert isinstance(other_source, dict) or other_source.status == 404, other_source
    shadow_source = body("source-shadow")
    assert [module["doc_type"] for module in shadow_source["modules"]] == [
        "Module",
        "AdvancedModule",
        "ReportModule",
        "ShadowModule",
        "ShadowModule",
    ]
    assert len(body("application-shadow")["modules"]) == len(shadow_source["modules"])
    assert body("current-version-after-save")["currentVersion"] > body("current-version")["currentVersion"]
    # A row with a field holding no value raises in the row resource.
    assert answers["fixture-rows-empty-field"] == {"exception": "IndexError"}

    def domains(name):
        return {entry["domain_name"] for entry in body(name)["objects"]}

    domain = export.configuration.hq().domain
    assert domain in domains("project-spaces") and domain in domains("project-spaces-flag-on")
    assert domain not in domains("project-spaces-flag-off")
    assert sorted(retained.made) == sorted(READING_FILES)
    retained.hold(READS / "reading")


def _stripped(value, items):
    """``value`` with every key of an object carrying a ``doc_type`` removed where it holds the default the surface
    manifest records for ``schema:<doc_type>.<key>``, at every depth."""
    if isinstance(value, list):
        return [_stripped(item, items) for item in value]
    if not isinstance(value, dict):
        return value
    doc_type = value.get("doc_type")
    kept = {}
    for key, held in value.items():
        item = items.get(f"schema:{doc_type}.{key}") if isinstance(doc_type, str) and key != "doc_type" else None
        if item is not None and item.get("declared") is True and "default" in item and item["default"] == held:
            continue
        kept[key] = _stripped(held, items)
    return kept


def _differences(left, right, path=(), doc_type=None):
    """Each ``(doc_type, key)`` at which two documents differ, where the difference is a key of an object."""
    if isinstance(left, dict) and isinstance(right, dict):
        found = set()
        here = left.get("doc_type", doc_type)
        for key in set(left) | set(right):
            if key not in left or key not in right:
                found.add((here, key))
            else:
                found |= _differences(left[key], right[key], (*path, key), here)
        return found
    if isinstance(left, list) and isinstance(right, list) and len(left) == len(right):
        found = set()
        for a, b in zip(left, right, strict=True):
            found |= _differences(a, b, path, doc_type)
        return found
    return set() if left == right else {(doc_type, path[-1] if path else None)}


@pytest.mark.under_determinism
def test_the_comparisons_premises_hold_at_the_pin(hq, core_runner, documents):
    """The normalization replaces exactly the form-id reference paths HQ registers, and the schema-growth rule's
    premise: a stored app lacking a declared key at its manifest default reads back at that default."""
    from corehq.apps.app_manager.models import Application, form_id_references
    from jsonpath_ng import parse

    registered = sorted(str(path) for path in form_id_references)
    assert registered == sorted(str(parse(path)) for path in FORM_ID_REFERENCE_PATHS), registered
    items = json.loads(SURFACE.read_text(encoding="utf-8"))["items"]
    export = documents["navigation-base"].exports["minimum"]
    with hq_check(export.configuration.hq()) as (state, _), _services(state):
        app_id = _first_publish(state, export)
        stored = json.loads(json.dumps(operations.held_app(state, app_id).to_json()))
    stripped = _stripped(stored, items)
    removed = len(json.dumps(stored)) - len(json.dumps(stripped))
    assert removed > 0
    read = json.loads(json.dumps(Application.wrap(json.loads(json.dumps(stripped))).to_json()))
    whole = json.loads(json.dumps(Application.wrap(json.loads(json.dumps(stored))).to_json()))
    assert _differences(read, whole) <= DEFAULT_EXCEPTIONS, _differences(read, whole)
