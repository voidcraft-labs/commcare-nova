"""Native HQ storage, restore, and Core evaluation of Nova's typed indexed lookup."""

import base64
import json
from xml.etree import ElementTree

from proof.hq import operations
from proof.hq import redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.seams import api_rate_limits, build_seams
from proof.hq.test_lookup_upload import _held, _multipart, workbook
from proof.observe import casedata, publish
from proof.observe.build import arrange, build_state
from proof.observe.sessions import admitted

DOCUMENT = "targeted-indexed-lookup"


def _compiled_app(state, record, app_id, directory):
    app = operations.held_app(state, app_id)
    with build_seams():
        built, _ = build_state(app, record, "indexed-table")
    assert not built.errors and not built.raised, (built.errors, built.raised)
    assert built.files is not None
    return arrange(built.files, directory), app.get_module(0).get_form(0).xmlns


def test_indexed_lookup_survives_publish_and_native_worker_search(hq, core_runner, documents, tmp_path):
    export = documents[DOCUMENT].exports["minimum"]
    workbook = export.content.lookups
    assert workbook is not None
    worker = casedata.CaseDatabase(casedata.USER_ID, "indexed-proof-worker", (), ())

    with (
        hq_check(export.configuration.hq()) as (state, record),
        hq_redis.shared(None),
        state.committing(),
        api_rate_limits(state),
    ):
        app_id, _ = operations.publish(state, [export.create.upload()])
        member = operations.seed_api_user(state, "member-indexed@example.org", edit_data=True)

        def upload_tables():
            answer = operations.api_request(
                state,
                "POST",
                f"/a/{state.domain}/fixtures/fixapi/",
                credential=member,
                body=workbook.upload().body,
                content_type=workbook.content_type,
            )
            assert answer.status == 200
            verdict = json.loads(answer.body)
            assert verdict["code"] == 200, verdict

        upload_tables()
        held = _held(state)
        assert list(held) == ["service_sites"]
        assert held["service_sites"]["is_global"] is True
        assert held["service_sites"]["indexed"] == [True, False]
        assert len(held["service_sites"]["rows"]) == 2

        upload_tables()
        assert _held(state) == held, "Republishing identical rows must preserve HQ table and row identities"
        filled = operations.apply_upload(state, operations.with_app_id(export.content.upload(), app_id))
        assert filled.status == 200, filled.response
        archive, xmlns = _compiled_app(state, record, app_id, tmp_path / "archive")

        (native_items,) = casedata.served_fixtures(state, worker.user_id)
        items = ElementTree.fromstring(b"<items>" + native_items + b"</items>")
        assert [item.tag for item in items] == ["schema", "fixture"], native_items
        restored = casedata.restore(worker, state.domain, [native_items])

    with admitted(core_runner, archive) as install:
        assert install["admitted"], install["problems"]
        for key, name in (("west", "West clinic"), ("east", "East clinic"), ("absent", "")):
            report = core_runner.evaluate(
                app=install["app"],
                xmlns=xmlns,
                locale="en",
                restoreBase64=base64.b64encode(restored).decode(),
                answers=[{"path": "/data/site_code", "value": key}],
                expressions=["/data/site_name"],
            )
            assert report["answers"][0]["result"] == "ok", report
            assert report["values"][0]["value"] == name, report


def test_republishing_the_hq_authored_app_preserves_its_indexed_village_filter(hq, core_runner, documents, tmp_path):
    document = documents["hq-lookups"]
    export = document.exports["minimum"]
    worker = casedata.CaseDatabase(casedata.USER_ID, "village-proof-worker", (), ())

    with hq_check(export.configuration.hq()) as (state, record):
        app_id, refusal, uploaded = publish.create_authored(state, document)
        assert refusal is None and uploaded is None
        before = _held(state)
        assert before["villages"]["indexed"] == [False, False, True]
        assert len(before["villages"]["rows"]) == 3
        assert export.republish is not None
        assert export.republish.lookups is None, "The HQ-owned table must stay in its project space"
        refusal, uploaded = publish.update(state, app_id, export.republish, "B")
        assert refusal is None and uploaded is None
        assert _held(state) == before

        archive, xmlns = _compiled_app(state, record, app_id, tmp_path / "archive")
        restored = casedata.restore(worker, state.domain, casedata.served_fixtures(state, worker.user_id))

    with admitted(core_runner, archive) as install:
        assert install["admitted"], install["problems"]
        for district, village, available in (("1", "v2", ["v1", "v2"]), ("2", "v3", ["v3"])):
            result = core_runner.evaluate(
                app=install["app"],
                xmlns=xmlns,
                locale="en",
                restoreBase64=base64.b64encode(restored).decode(),
                answers=[
                    {"path": "/data/district", "value": district},
                    {"path": "/data/village", "value": str(len(available))},
                ],
                expressions=["/data/village"],
            )
            assert [answer["result"] for answer in result["answers"]] == ["ok", "ok"], result
            assert [choice["value"] for choice in result["answers"][1]["choices"]] == available, result
            assert result["values"][0]["value"] == village, result


def test_index_change_replaces_a_shared_table_even_with_every_row_uid(hq, core_runner, documents, tmp_path):
    """A successful upload and unchanged worker values can hide the loss of every native ID.

    Two saved apps read the same fixture by tag. Replay the complete workbook with HQ's own row
    UIDs before each index edit so that neither the upload mode nor missing rows explain a replacement.
    """
    from datetime import timedelta
    from urllib.parse import urlencode

    from corehq import privileges
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow, LookupTableRowOwner, OwnerType
    from lxml import etree

    from proof.hq.determinism import EPOCH, clock_at
    from proof.hq.seams import also_granted

    export = documents[DOCUMENT].exports["minimum"]
    tag = "service_sites"
    sites = [("west", "West clinic"), ("east", "East clinic")]
    with (
        hq_check(export.configuration.hq()) as (state, record),
        hq_redis.shared(None),
        state.committing(),
        api_rate_limits(state),
        also_granted(privileges.API_ACCESS),
    ):
        with state.operation("seed the site owners", b"west and east"):
            editor = operations.seed_api_user(
                state, "site-editor@example.org", edit_data=True, mobile_access=True,
                edit_commcare_users=True, view_commcare_users=True,
            )
            workers = {code: operations.seed_mobile_worker(state, code, f"worker-{code}") for code, _ in sites}

        def upload(indexed, replace, uids):
            book = workbook([
                ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1", "field 1: is_indexed?", "field 2"),
                 [("N", tag, "no", "code", "yes" if indexed else "no", "name")]),
                (tag, ("UID", "Delete(Y/N)", "field: code", "field: name", "user 1"),
                 [(uid, "N", code, name, code) for uid, (code, name) in zip(uids, sites, strict=True)]),
            ])
            body, content_type = _multipart([
                ("replace", "", b"true" if replace else b"false"),
                ("file-to-upload", '; filename="sites.xlsx"\r\nContent-Type: application/octet-stream', book),
            ])
            with state.operation("upload the shared sites", f"{indexed} {replace} {uids}".encode()):
                answer = operations.api_request(
                    state, "POST", f"/a/{state.domain}/fixtures/fixapi/",
                    credential=editor, body=body, content_type=content_type,
                )
            assert answer.status == 200 and json.loads(answer.body)["code"] == 200, answer.retained()
            return stored(indexed)

        def stored(indexed):
            table = LookupTable.objects.get(domain=state.domain, tag=tag)
            assert not table.is_global
            assert [(field.name, field.is_indexed) for field in table.fields] == [("code", indexed), ("name", False)]
            rows = list(LookupTableRow.objects.iter_rows(state.domain, table_id=table.id))
            assert [(row.fields["code"][0].value, row.fields["name"][0].value) for row in rows] == sites
            assert [row.sort_key for row in rows] == [0, 1]
            owners = LookupTableRowOwner.objects.filter(domain=state.domain)
            assert sorted(owners.values_list("row_id", "owner_type", "owner_id")) == sorted(
                (row.id, OwnerType.User, workers[code]["_id"]) for row, (code, _) in zip(rows, sites, strict=True)
            )
            return table.id, [row.id.hex for row in rows]

        restores = []

        def check_restores(stage, indexed, *, since=None):
            tokens = {}
            for code, name in sites:
                options = {"overwrite_cache": "true"} if since is None else {"since": since[code]}
                query = urlencode({"as": workers[code]["username"], "version": "2.0", **options})
                path = f"/a/{state.domain}/phone/restore/?{query}"
                with state.operation(f"restore the worker's sites: {stage}", path.encode()):
                    answer = operations.api_request(state, "GET", path, credential=editor)
                assert answer.status == 200, answer.retained()
                root = etree.fromstring(answer.body.encode())
                tokens[code] = root.findtext("{*}Sync/{*}restore_id")
                assert tokens[code]
                indexes = root.findall(f"./{{*}}schema[@id='item-list:{tag}']/{{*}}indices/{{*}}index")
                assert [node.text for node in indexes] == (["code"] if indexed else [])
                fixture, = root.findall(f"./{{*}}fixture[@id='item-list:{tag}']")
                assert fixture.get("indexed") == ("true" if indexed else None)
                row, = fixture.findall(f"./{{*}}{tag}_list/{{*}}{tag}")
                assert (row.findtext("{*}code"), row.findtext("{*}name")) == (code, name)
                if since is None:
                    restores.append((stage, code, base64.b64encode(answer.body.encode()).decode()))
            return tokens

        current = upload(True, True, [None, None])
        apps = {}
        builds = {}
        for role in ("publisher", "sibling"):
            with state.operation("publish an app that reads the sites", role.encode()):
                app_id, _ = operations.publish(state, [export.create.upload(), export.content.upload()])
                app = operations.held_app(state, app_id)
                source = app.get_module(0).get_form(0).source
                assert etree.fromstring(source.encode()).find(
                    f".//{{*}}instance[@src='jr://fixture/item-list:{tag}']"
                ) is not None
                apps[app_id] = (app.version, source)
            builds[role] = _compiled_app(state, record, app_id, tmp_path / role)
        assert len(apps) == 2
        check_restores("initial", True)
        for replace, indexed in ((False, False), (True, True)):
            table_id, uids = current
            assert upload(not indexed, replace, uids) == current
            mode = "replace" if replace else "append"
            check_restores(f"{mode} unchanged", not indexed)
            current = upload(indexed, replace, uids)
            assert current[0] != table_id
            assert set(current[1]).isdisjoint(uids)
            assert not LookupTable.objects.filter(id=table_id).exists()
            assert not LookupTableRow.objects.filter(id__in=uids).exists()
            for app_id, saved in apps.items():
                app = operations.held_app(state, app_id)
                assert (app.version, app.get_module(0).get_form(0).source) == saved
            check_restores(f"{mode} changed", indexed)

        # Rebuilding the fields through the JSON resource is a distinct, lossy operation.
        # It can clear every index on this assigned table, but cannot name even one index.
        path = f"/a/{state.domain}/api/lookup_table/v1/{current[0].hex}/"
        fields = [{"field_name": key, "properties": []} for key in ("code", "name")]

        def update(definition):
            body = json.dumps({"tag": tag, **definition}).encode()
            with state.operation("update site fields", body):
                return operations.api_request(state, "PUT", path, credential=editor, body=body)

        with clock_at(EPOCH + timedelta(minutes=1)):
            explicit = update({"fields": [{**fields[0], "is_indexed": False}, fields[1]]})
            assert explicit.status == 400 and "is_indexed" in explicit.body, explicit.retained()
            assert update({"is_global": False}).status in (200, 202, 204)
            assert stored(True) == current
        with clock_at(EPOCH + timedelta(minutes=2)):
            anchors = check_restores("fields omitted", True)
        with clock_at(EPOCH + timedelta(minutes=3)):
            rebuilt = update({"fields": fields})
            assert rebuilt.status in (200, 202, 204), rebuilt.retained()
            assert stored(False) == current
        with clock_at(EPOCH + timedelta(minutes=4)):
            check_restores("fields rebuilt on sync", False, since=anchors)
        with clock_at(EPOCH + timedelta(minutes=5)):
            check_restores("fields rebuilt", False)
        for app_id, saved in apps.items():
            app = operations.held_app(state, app_id)
            assert (app.version, app.get_module(0).get_form(0).source) == saved

    # The same installed apps can still find the right rows by tag, even after HQ has discarded
    # the identities Nova uses to update them. Check both a permitted site and the other worker's.
    for role, (archive, xmlns) in builds.items():
        with admitted(core_runner, archive) as install:
            assert install["admitted"], install["problems"]
            for stage, owner, restored in restores:
                for key, name in sites:
                    report = core_runner.evaluate(
                        app=install["app"],
                        xmlns=xmlns,
                        locale="en",
                        restoreBase64=restored,
                        answers=[{"path": "/data/site_code", "value": key}],
                        expressions=["/data/site_name"],
                    )
                    assert report["answers"][0]["result"] == "ok", (role, stage, owner, key, report)
                    expected = name if owner == key else ""
                    assert report["values"][0]["value"] == expected, (role, stage, owner, key, report)
