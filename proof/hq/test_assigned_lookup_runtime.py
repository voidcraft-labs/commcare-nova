"""HQ's assigned row receipts and the installed worker's choice-source boundary.

Nova's workbook writer and readers run here on the rows and workbooks HQ makes,
as the ``lookup-workbooks`` family bundles them for the image's Node
(``proof/native/producers/build-lookup-workbook-tools.mjs``), since a CI shard
runs none of Nova's TypeScript from the checkout.
"""

import base64
from xml.etree import ElementTree

import pytest

from proof.core.client import CoreRunnerError
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.test_indexed_lookup import _compiled_app
from proof.hq.test_lookup_upload import workbook
from proof.native import produce
from proof.observe import casedata, publish
from proof.observe.sessions import admitted

WORKBOOK_TOOLS = "lookup-workbooks"


@pytest.fixture(scope="module")
def workbook_tools(tmp_path_factory):
    """The directory holding ``assignment-workbook.mjs``, ``selected-lookup-workbook.mjs`` and the Office parser
    under ``runtime/office/`` (the ``lookup-workbooks`` family)."""
    root = tmp_path_factory.mktemp(WORKBOOK_TOOLS)
    tools = root / "tools"
    log = root / f"{WORKBOOK_TOOLS}.log"
    failure = produce.family_product(WORKBOOK_TOOLS, tools, log)
    output = log.read_text(errors="replace")[-4000:] if log.is_file() else ""
    assert failure is None, f"Nova's lookup workbook tools {failure}. Their output ({log}) ends:\n{output}"
    return tools


def _villages(group, *, global_rows=False):
    return workbook(
        [
            (
                "types",
                ("Delete(Y/N)", "table_id", "is_global?", "field 1", "field 2", "field 3"),
                [("N", "villages", "yes" if global_rows else "no", "id", "name", "district")],
            ),
            (
                "villages",
                (
                    "UID",
                    "Delete(Y/N)",
                    "field: id",
                    "field: name",
                    "field: district",
                    "user 1",
                    "group 1",
                    "location 1",
                ),
                [
                    (None, "N", "direct", "Direct clinic", "d1", "first", "", ""),
                    (None, "N", "group", "Group clinic", "d1", "", group, ""),
                    (None, "N", "place", "Regional clinic", "d1", "", "", "region"),
                    (None, "N", "union", "Shared clinic", "d1", "first", "first team", "region"),
                    (None, "N", "other", "Other clinic", "d2", "second", "", ""),
                    (None, "N", "nobody", "Unassigned clinic", "d2", "", "", ""),
                ],
            ),
        ]
    )


def test_native_worker_distinguishes_unavailable_empty_and_filtered_assigned_choices(
    hq, core_runner, documents, tmp_path
):
    from casexml.apps.phone.models import OTARestoreCommCareUser
    from casexml.apps.phone.utils import GLOBAL_USER_ID, write_fixture_items_to_io
    from corehq.apps.fixtures.fixturegenerators import ItemListsProvider
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow
    from corehq.apps.groups.models import Group
    from corehq.apps.users.models import CommCareUser

    document = documents["hq-lookups"]
    with hq_check(document.exports["minimum"].configuration.hq()) as (state, record):
        app_id, refusal, _ = publish.create_authored(state, document)
        assert refusal is None
        people = {
            name: CommCareUser.wrap(operations.seed_mobile_worker(state, name, f"worker-{name}"))
            for name in ("first", "second", "empty")
        }
        for name in ("first", "second"):
            state.couch.seed(
                {
                    **Group(domain=state.domain, name=f"{name} team", users=[people[name].user_id]).to_json(),
                    "_id": f"group-{name}",
                }
            )
        region = operations.seed_location(state, "Region", "region")
        clinic = operations.seed_location(state, "Clinic", "clinic")
        clinic.parent = region
        clinic.save()
        people["first"].location_id = clinic.location_id

        def restores():
            assigned = LookupTable.objects.get(domain=state.domain, tag="villages")
            global_items = []
            provider = ItemListsProvider()
            for table in LookupTable.objects.filter(domain=state.domain, is_global=True).order_by("tag"):
                with write_fixture_items_to_io(provider._get_global_items(table, state.domain)) as fixture:
                    global_items.append(fixture.getvalue())
            result = {}
            for name, user in people.items():
                principal = OTARestoreCommCareUser(state.domain, user)
                (item,), count = provider.get_user_items_and_count({assigned.id: assigned}, principal)
                assert count == len(item.findall("./villages_list/villages"))
                registered = casedata.CaseDatabase(user.user_id, name, (), ())
                others = [part.replace(GLOBAL_USER_ID.encode(), user.user_id.encode()) for part in global_items]
                xml = ElementTree.tostring(item)
                result[name] = casedata.restore(registered, state.domain, [*others, xml])
                if name == "first":
                    result["unavailable"] = casedata.restore(registered, state.domain, others)
            return result

        assert operations.upload_lookup_workbook(state, _villages("first team"), replace=True).errors == []
        before = restores()
        before_rest = (
            operations.served_lookup_tables(state)["villages"],
            operations.served_lookup_rows(state, "villages", details=True),
        )
        before_ids = [row.id for row in LookupTableRow.objects.iter_rows(state.domain, tag="villages")]
        assert operations.upload_lookup_workbook(state, _villages("second team"), replace=True).errors == []
        after = restores()
        assert (
            operations.served_lookup_tables(state)["villages"],
            operations.served_lookup_rows(state, "villages", details=True),
        ) == before_rest
        assert [row.id for row in LookupTableRow.objects.iter_rows(state.domain, tag="villages")] == before_ids
        archive, xmlns = _compiled_app(state, record, app_id, tmp_path / "archive")

    with admitted(core_runner, archive) as opened:
        assert opened["admitted"], opened["problems"]

        def choices(restored, district):
            report = core_runner.evaluate(
                app=opened["app"],
                xmlns=xmlns,
                locale="en",
                restoreBase64=base64.b64encode(restored).decode(),
                answers=[{"path": "/data/district", "value": district}, {"path": "/data/village", "value": "1"}],
            )
            assert report["answers"][0]["result"] == "ok", report
            return [choice["value"] for choice in report["answers"][1]["choices"]]

        assert choices(before["first"], "1") == ["direct", "group", "place", "union"]
        assert choices(before["second"], "2") == ["other"]
        assert choices(before["first"], "2") == []
        with pytest.raises(CoreRunnerError, match="contents are accessible to the current user"):
            choices(before["empty"], "1")
        with pytest.raises(CoreRunnerError, match="Unable to find lookup table"):
            choices(before["unavailable"], "1")
        assert choices(after["first"], "1") == ["direct", "place", "union"]
        assert choices(after["second"], "1") == ["group"]


def test_lookup_owner_only_edit_is_visible_to_an_empty_incremental_restore(hq):
    _lookup_owner_revision(global_rows=False)


def test_global_lookup_keeps_dormant_owners_and_reports_their_edits(hq):
    _lookup_owner_revision(global_rows=True)


def _lookup_owner_revision(global_rows):
    import base64
    from datetime import timedelta
    from io import BytesIO

    from corehq import privileges
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import LookupTable
    from proof.hq.determinism import EPOCH, clock_at
    from corehq.apps.groups.models import Group
    from couchexport.export import export_raw
    from couchexport.models import Format
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.test_lookup_upload import CONFIGURATION
    from proof.hq.seams import also_granted, api_rate_limits

    with hq_check(CONFIGURATION) as (state, _):
        with state.committing(), hq_redis.shared(None), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with state.operation("lookup-delta-owners", b"lookup-delta-owners"):
                credential = operations.seed_api_user(state, "lookup-proof-editor@example.org", mobile_access=True)
                successor = operations.seed_api_user(
                    state, "lookup-proof-successor@example.org", edit_data=True, mobile_access=True,
                )
                operations.seed_mobile_worker(state, "first", "delta-first")
                operations.seed_mobile_worker(state, "second", "delta-second")
                operations.seed_location(state, "Region", "region")
                for name in ("first", "second"):
                    state.couch.seed({
                        **Group(domain=state.domain, name=f"{name} team", users=[]).to_json(),
                        "_id": f"delta-{name}-empty-team",
                    })

            def restore(minute, since=None, skip=False, version=None, *, actor=credential):
                path = f"/a/{state.domain}/phone/restore/?overwrite_cache=true"
                if since:
                    path += f"&since={since}"
                if skip:
                    path += "&skip_fixtures=true"
                if version:
                    path += f"&version={version}"
                with clock_at(EPOCH + timedelta(minutes=minute)):
                    with state.operation(f"restore-{minute}", path.encode()):
                        result = operations.api_request(state, "GET", path, credential=actor)
                assert result.status == 200, result.retained()
                xml = ElementTree.fromstring(result.body)
                token = xml.findtext("{http://commcarehq.org/sync}Sync/{http://commcarehq.org/sync}restore_id")
                assert token, xml
                [registration] = xml.findall("{http://openrosa.org/user/registration}Registration")
                assert registration.findtext("{http://openrosa.org/user/registration}username") == actor.username
                fixtures = {node.get("id"): node for node in xml.findall("{http://openrosa.org/http/response}fixture")}
                fixture = fixtures.get("item-list:villages")
                return (
                    token,
                    None if fixture is None else [row.findtext("{*}id") for row in fixture.findall("./{*}villages_list/{*}villages")],
                    "user-groups" in fixtures,
                )

            with state.operation("first-workbook", b"first-workbook"):
                assert operations.upload_lookup_workbook(state, _villages("first team", global_rows=global_rows), replace=True).errors == []
            administrative = operations.served_lookup_rows(state, "villages", details=True)
            old_revision = LookupTable.objects.get(domain=state.domain, tag="villages").last_modified
            blind, blind_rows, blind_groups = restore(1, version="1.0")
            _, blind_unchanged, blind_unchanged_groups = restore(2, blind)
            token, initial_rows, initial_groups = restore(1)
            unchanged_token, unchanged, unchanged_groups = restore(2, token)
            visible = ["direct", "group", "place", "union", "other", "nobody"] if global_rows else []
            assert initial_rows == visible and unchanged is None
            with clock_at(EPOCH + timedelta(minutes=2)):
                path = f"/a/{state.domain}/phone/restore/?overwrite_cache=true&since={token}"
                with state.operation("successor cannot reuse the former editor's restore", b"different principal"):
                    wrong_user = operations.api_request(state, "GET", path, credential=successor)
                assert wrong_user.status == 412, wrong_user.retained()
                table_id = LookupTable.objects.get(domain=state.domain, tag="villages").id.hex
                with state.operation("selected workbook download requires the editor session", b"selected workbook"):
                    download = operations.api_request(
                        state, "POST", f"/a/{state.domain}/fixtures/edit_lookup_tables/download/",
                        credential=successor,
                        content_type="application/x-www-form-urlencoded",
                        body=f"table_ids%5B%5D={table_id}".encode(),
                    )
                assert download.status == 302, download.retained()
            successor_token, successor_rows, successor_groups = restore(2, actor=successor)
            assert successor_rows == visible and successor_groups
            with state.operation("retain the selected workbook between successor restores", b"selected workbook"):
                tables, sheets = _prepare_fixture([table_id], state.domain)
                titles = ["types", *(table.tag for table in tables)]
                assert titles == ["types", "villages"]
                group_column = sheets["villages"]["headers"].index("group 1")
                assert any(row[group_column] == "first team" for row in sheets["villages"]["rows"])
                selected = BytesIO()
                export_raw(
                    ((title, sheets[title]["headers"]) for title in titles),
                    ((title, sheets[title]["rows"]) for title in titles),
                    selected,
                    Format.XLS_2007,
                )
            _, successor_unchanged, successor_unchanged_groups = restore(2, successor_token, actor=successor)
            assert successor_unchanged is None and successor_unchanged_groups
            with clock_at(EPOCH + timedelta(minutes=3)):
                with state.operation("owner-edit", b"owner-edit"):
                    assert operations.upload_lookup_workbook(state, _villages("second team", global_rows=global_rows), replace=True).errors == []
            new_revision = LookupTable.objects.get(domain=state.domain, tag="villages").last_modified
            assert new_revision > old_revision
            assert operations.served_lookup_rows(state, "villages", details=True) == administrative
            next_token, owner_change, owner_change_groups = restore(4, unchanged_token)
            _, successor_change, successor_change_groups = restore(4, successor_token, actor=successor)
            assert successor_change == visible and successor_change_groups
            _, blind_changed, blind_changed_groups = restore(4, blind)
            _, settled, settled_groups = restore(5, next_token)
            _, skipped, skipped_groups = restore(6, next_token, skip=True)
            write_evidence("dormant-global-lookup-revision" if global_rows else "empty-assigned-lookup-revision", {
                "full": initial_rows, "unchanged": unchanged, "ownerEdit": owner_change, "settled": settled,
                "userGroupsSentinel": [initial_groups, unchanged_groups, owner_change_groups, settled_groups],
                "skipped": skipped, "skippedUserGroupsSentinel": skipped_groups,
                "versionOneBase": [blind_rows, blind_groups],
                "versionTwoDeltaFromVersionOneBase": [
                    blind_unchanged, blind_unchanged_groups, blind_changed, blind_changed_groups,
                ],
                "secondPublisher": {
                    "formerCursor": wrong_user.status, "apiKeyDownload": download.status,
                    "full": successor_rows, "unchanged": successor_unchanged, "ownerEdit": successor_change,
                    "selectedWorkbookBase64": base64.b64encode(selected.getvalue()).decode("ascii"),
                },
            })
            assert owner_change == visible and settled is None
            assert all([initial_groups, unchanged_groups, owner_change_groups, settled_groups])
            assert skipped is None and not skipped_groups
            assert blind_rows is None and not blind_groups
            assert blind_unchanged is None and blind_unchanged_groups
            assert blind_changed == visible and blind_changed_groups


def test_global_lookup_inventory_changes_a_restore_can_and_cannot_report(hq):
    import json
    from datetime import timedelta

    from corehq import privileges
    from corehq.apps.fixtures.models import LookupTable
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.determinism import EPOCH, clock_at
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    with hq_check(CONFIGURATION) as (state, _), state.committing(), hq_redis.shared(None), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        with state.operation("prepare-inventory", b"prepare-inventory"):
            credential = operations.seed_api_user(
                state, "lookup-inventory-editor@example.org", edit_data=True, mobile_access=True,
            )
            assert operations.upload_lookup_workbook(state, workbook([
                ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1"), [
                    ("N", "villages", "yes", "name"),
                    ("N", "other_villages", "yes", "name"),
                ]),
                ("villages", ("UID", "Delete(Y/N)", "field: name"), [
                    (None, "N", "North"),
                    (None, "N", "South"),
                ]),
                ("other_villages", ("UID", "Delete(Y/N)", "field: name"), [
                    (None, "N", "Other"),
                ]),
            ]), replace=True).errors == []

        def request(minute, method, suffix, body=b""):
            path = f"/a/{state.domain}/{suffix}"
            with clock_at(EPOCH + timedelta(minutes=minute)):
                with state.operation(f"inventory-{method}-{minute}", path.encode()):
                    return operations.api_request(state, method, path, credential=credential, body=body)

        def restore(minute, version="2.0", since=None):
            suffix = f"phone/restore/?overwrite_cache=true&version={version}"
            if since:
                suffix += f"&since={since}"
            result = request(minute, "GET", suffix)
            assert result.status == 200, result.retained()
            xml = ElementTree.fromstring(result.body)
            token = xml.findtext("{http://commcarehq.org/sync}Sync/{http://commcarehq.org/sync}restore_id")
            assert token
            fixtures = {node.get("id"): node for node in xml.findall("{http://openrosa.org/http/response}fixture")}
            fixture = fixtures.get("item-list:villages")
            return token, None if fixture is None else [
                item.findtext("{*}name") for item in fixture.findall("./{*}villages_list/{*}villages")
            ], "user-groups" in fixtures

        table_id = LookupTable.objects.get(domain=state.domain, tag="villages").id.hex
        first = request(2, "GET", f"api/fixture/v1/?fixture_type_id={table_id}&offset=0&limit=1")
        second = request(3, "GET", f"api/fixture/v1/?fixture_type_id={table_id}&offset=1&limit=1")
        assert first.status == second.status == 200
        first_page, second_page = json.loads(first.body), json.loads(second.body)
        [first_row], [other_row] = first_page["objects"], second_page["objects"]
        assert first_page["meta"]["total_count"] == second_page["meta"]["total_count"] == 2
        assert first_row["id"] != other_row["id"]
        anchor, omitted, no_groups = restore(1, version="1.0")
        _, unchanged, groups = restore(4, since=anchor)
        assert omitted is None and not no_groups
        assert unchanged is None and groups
        detail_path = f"api/lookup_table_item/v1/{first_row['id']}/"
        old = request(5, "GET", detail_path)
        detail = json.loads(old.body)
        assert old.status == 200
        detail["fields"]["name"]["field_list"][0]["field_value"] = "Changed by the HQ editor"
        updated = request(6, "PUT", detail_path, json.dumps({
            "data_type_id": table_id,
            "sort_key": detail["sort_key"],
            "fields": detail["fields"],
            "item_attributes": detail["item_attributes"],
        }).encode())
        assert updated.status in (200, 202, 204), updated.retained()
        after_edit, changed, groups_after = restore(7, since=anchor)
        assert changed == ["Changed by the HQ editor", "South"] and groups_after

        # HQ's detail PUT can move an item within the domain. Its cache
        # invalidation advances only the destination table's timestamp.
        other_table = LookupTable.objects.get(domain=state.domain, tag="other_villages")
        moved = request(8, "PUT", detail_path, json.dumps({
            "data_type_id": other_table.id.hex,
            "sort_key": detail["sort_key"],
            "fields": detail["fields"],
            "item_attributes": detail["item_attributes"],
        }).encode())
        assert moved.status in (200, 202, 204), moved.retained()
        selected_after_move = request(9, "GET", f"api/fixture/v1/?fixture_type_id={table_id}&offset=0&limit=1")
        assert selected_after_move.status == 200
        source_after_move = json.loads(selected_after_move.body)
        assert source_after_move["meta"]["total_count"] == 1
        assert [entry["id"] for entry in source_after_move["objects"]] == [other_row["id"]]
        _, omitted_source, complete_delta = restore(10, since=after_edit)
        assert omitted_source is None and complete_delta
        write_evidence("global-lookup-inventory-anchor", {
            "scopedOrder": [first_row["id"], other_row["id"]],
            "unchangedSinceVersionOne": unchanged,
            "changedSinceVersionOne": changed,
            "movedRow": first_row["id"],
            "sourceInventoryAfterMove": source_after_move["meta"]["total_count"],
            "sourceFixtureAfterMove": omitted_source,
        })


def test_selected_workbook_names_match_hq_for_both_upload_paths(hq, workbook_tools):
    import json
    import subprocess
    from io import BytesIO

    import openpyxl
    from couchexport.export import export_raw
    from couchexport.models import Format
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import (
        Field, LookupTable, LookupTableRow, LookupTableRowOwner, OwnerType, TypeField,
    )

    from proof.editors.conftest import write_evidence
    from proof.hq.test_lookup_upload import CONFIGURATION

    cases = {
        "routes": "routes",
        "Sheet": "Sheet",
        "sheet": "sheet1",
        "Types": "Types1",
        "selected_lookup_export_over_31xx": "selected_looku...port_over_31xx",
    }
    for tag, title in cases.items():
        with hq_check(CONFIGURATION) as (state, _):
            table = LookupTable.objects.create(
                domain=state.domain, tag=tag, is_global=False, fields=[TypeField(name="code")],
            )
            row = LookupTableRow.objects.create(
                domain=state.domain, table_id=table.id, sort_key=1, fields={"code": [Field(value="007")]},
            )
            worker = operations.seed_mobile_worker(state, "first", f"selected-title-{tag}")
            LookupTableRowOwner.objects.create(
                domain=state.domain, owner_type=OwnerType.User, owner_id=worker["_id"], row=row,
            )
            _, sheets = _prepare_fixture([table.id.hex], state.domain)
            selected = BytesIO()
            export_raw(
                ((key, sheets[key]["headers"]) for key in ("types", tag)),
                ((key, sheets[key]["rows"]) for key in ("types", tag)),
                selected, Format.XLS_2007,
            )
            book = openpyxl.load_workbook(BytesIO(selected.getvalue()), read_only=True)
            try:
                assert book.sheetnames == ["types", title]
            finally:
                book.close()
            parsed = subprocess.run(
                ("node", str(workbook_tools / "selected-lookup-workbook.mjs"), tag, str(workbook_tools)),
                cwd=workbook_tools, input=selected.getvalue(), capture_output=True, timeout=30,
            )
            assert parsed.returncode == 0, parsed.stderr.decode()
            results = json.loads(parsed.stdout)
            assert results["uploaded"] == results["staged"], results
            assert results["uploaded"]["definition"][1][1] == tag
            assert results["uploaded"]["items"] == [
                ["UID", "Delete(Y/N)", "field: code", "user 1"],
                [row.id.hex, "N", "007", "first"],
            ]
            write_evidence(f"selected-workbook-title-{tag.encode().hex()}", {"tag": tag, "title": title, "reading": results})


def test_large_selected_workbook_keeps_ordered_ids_and_exposes_hq_cell_spelling(hq):
    from io import BytesIO
    from random import Random
    from string import ascii_letters, digits

    import openpyxl
    from couchexport.export import export_raw
    from couchexport.models import Format
    from corehq import privileges
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import (
        Field, LookupTable, LookupTableRow, LookupTableRowOwner, OwnerType, TypeField,
    )

    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    tag = "selected_lookup_export_over_31xx"
    assert len(tag) == 32
    random = Random(972)
    large_values = ["".join(random.choices(ascii_letters + digits, k=24_000)) for _ in range(64)]
    values = ["duplicate", "duplicate", "line\x0bseparator", "=1+1", "#REF!", " 007 ", *large_values]
    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          also_granted(privileges.API_ACCESS), api_rate_limits(state)):
        table = LookupTable.objects.create(
            domain=state.domain, tag=tag, is_global=False, fields=[TypeField(name="code")],
        )
        rows = LookupTableRow.objects.bulk_create([
            LookupTableRow(
                domain=state.domain, table_id=table.id, sort_key=ordinal,
                fields={"code": [Field(value=value)]},
            )
            for ordinal, value in enumerate(values)
        ])
        for i, username in enumerate(("first", "second")):
            user = operations.seed_mobile_worker(state, username, f"selected-large-{username}")
            LookupTableRowOwner.objects.create(
                domain=state.domain, owner_type=OwnerType.User, owner_id=user["_id"], row=rows[i],
            )
        assert operations.served_lookup_rows(state, tag) == [
            {"fields": {"code": value}} for value in values
        ]
        tables, sheets = _prepare_fixture([table.id.hex], state.domain)
        titles = ["types", *(table.tag for table in tables)]
        selected = BytesIO()
        export_raw(
            ((title, sheets[title]["headers"]) for title in titles),
            ((title, sheets[title]["rows"]) for title in titles),
            selected,
            Format.XLS_2007,
        )
        archive = selected.getvalue()
        assert len(archive) > 768 * 1024
        book = openpyxl.load_workbook(BytesIO(archive), read_only=True)
        try:
            [definition_sheet, item_sheet] = book.sheetnames
            assert definition_sheet == "types"
            assert item_sheet == tag[:14] + "..." + tag[-14:]
            assert list(book[definition_sheet].values)[1][1] == tag
            [header, *observed] = list(book[item_sheet].rows)
            assert [cell.value for cell in header] == ["UID", "Delete(Y/N)", "field: code", "user 1"]
            assert [cells[0].value for cells in observed] == [row.id.hex for row in rows]
            assert [[cell.value for cell in cells[2:]] for cells in observed[:2]] == [
                ["duplicate", "first"], ["duplicate", "second"],
            ]
            assert [(cells[2].value, cells[2].data_type) for cells in observed[2:6]] == [
                ("line?separator", "s"), ("=1+1", "f"), ("#REF!", "e"), (" 007 ", "s"),
            ]
            assert [cells[2].value for cells in observed[6:]] == large_values
        finally:
            book.close()
        editor = operations.seed_api_user(
            state, "large-selected-reader@example.org", edit_data=True, mobile_access=True,
        )
        device_data = {}
        for username in ("first", "second"):
            path = (f"/a/{state.domain}/phone/restore/"
                    f"?as={username}%40{state.domain}.commcarehq.org&overwrite_cache=true")
            with state.operation(f"large-selected-restore-{username}", path.encode()):
                response = operations.api_request(state, "GET", path, credential=editor)
            assert response.status == 200, response.retained()
            payload = ElementTree.fromstring(response.body)
            [target] = [fixture for fixture in payload.findall("{*}fixture")
                        if fixture.get("id") == f"item-list:{tag}"]
            visible = [value.text for value in target.findall(f"./{{*}}{tag}_list/{{*}}{tag}/{{*}}code")]
            assert visible == ["duplicate"], visible
            device_data[username] = visible
        write_evidence("large-selected-lookup-native-workbook", {
            "tag": tag, "sheets": [definition_sheet, item_sheet], "rows": len(rows),
            "firstRows": [{"id": row.id.hex, "code": value} for row, value in zip(rows[:6], values[:6])],
            "compressedBytes": len(archive), "workerValues": device_data,
            "selectedWorkbookBase64": base64.b64encode(archive).decode("ascii"),
        })


@pytest.mark.parametrize("is_global", [False, True], ids=["assigned", "global"])
def test_selected_assigned_download_keeps_a_row_whose_fixture_list_fails(hq, is_global):
    import json
    from corehq import privileges
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow, TypeField
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state), also_granted(privileges.API_ACCESS):
        table = LookupTable.objects.create(
            domain=state.domain, tag="empty_occurrence", is_global=is_global,
            fields=[TypeField(name="code")],
        )
        row = LookupTableRow.objects.create(
            domain=state.domain, table_id=table.id, sort_key=7, fields={"code": []},
        )
        editor = operations.seed_api_user(
            state, "selected-empty@example.org", edit_data=True, mobile_access=True,
        )
        _, sheets = _prepare_fixture([table.id.hex], state.domain)
        selected = list(sheets[table.tag]["rows"])
        assert selected == [(row.id.hex, "N", "")]
        root = f"/a/{state.domain}/api"
        listing = f"{root}/fixture/v1/?fixture_type_id={table.id.hex}"
        # The proof adapter invokes the authorized view directly. The same
        # uncaught exception reaches Django's 500 handler on a served request.
        with pytest.raises(IndexError, match="list index out of range"):
            operations.api_request(state, "GET", listing, credential=editor)
        count = operations.api_request(
            state, "GET", listing + "&offset=9007199254740991&limit=1", credential=editor,
        )
        assert count.status == 200, count.retained()
        facts = json.loads(count.body)
        assert facts["objects"] == [] and facts["meta"]["total_count"] == 1
        detail = operations.api_request(
            state, "GET", f"{root}/lookup_table_item/v1/{row.id.hex}/", credential=editor,
        )
        assert detail.status == 200, detail.retained()
        facts = json.loads(detail.body)
        assert facts["id"] == row.id.hex and facts["data_type_id"] == table.id.hex and facts["sort_key"] == 7
        assert facts["fields"] == {"code": {"field_list": []}}
        restore = operations.api_request(
            state, "GET", f"/a/{state.domain}/phone/restore/?overwrite_cache=true",
            credential=editor,
        )
        assert restore.status == 200, restore.retained()
        payload = ElementTree.fromstring(restore.body)
        [fixture] = [item for item in payload.findall("{*}fixture")
                     if item.get("id") == "item-list:empty_occurrence"]
        rows = fixture.findall("./{*}empty_occurrence_list/{*}empty_occurrence")
        assert len(rows) == int(is_global)
        assert all(not row.findall("{*}code") for row in rows)
        write_evidence(f"empty-occurrence-{'global' if is_global else 'assigned'}", {
            "selected": selected, "listFailure": "IndexError", "count": count.retained(),
            "detail": detail.retained(), "restore": restore.retained(),
        })


def test_scalar_lookup_list_hides_a_retained_occurrence_property(hq):
    import json
    from corehq import privileges
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          api_rate_limits(state), also_granted(privileges.API_ACCESS)):
        tag = "retained_property"
        table = LookupTable.objects.create(
            domain=state.domain, tag=tag, is_global=True,
            fields=[TypeField(name="code", properties=["zone"])],
        )
        row = LookupTableRow.objects.create(
            domain=state.domain, table_id=table.id, sort_key=7,
            fields={"code": [Field(value="North", properties={"zone": "valley"})]},
        )
        editor = operations.seed_api_user(
            state, "selected-retained@example.org", edit_data=True, mobile_access=True,
        )
        root = f"/a/{state.domain}/api"
        body = json.dumps({"id": table.id.hex, "tag": tag,
                           "fields": [{"field_name": "code", "properties": []}]}).encode()
        edited = operations.api_request(
            state, "PUT", f"{root}/lookup_table/v1/{table.id.hex}/",
            credential=editor, body=body,
        )
        assert edited.status in (200, 202, 204), edited.retained()
        _, sheets = _prepare_fixture([table.id.hex], state.domain)
        assert list(sheets[tag]["rows"]) == [(row.id.hex, "N", "North")]
        listing = operations.api_request(
            state, "GET", f"{root}/fixture/v1/?fixture_type_id={table.id.hex}", credential=editor,
        )
        detail = operations.api_request(
            state, "GET", f"{root}/lookup_table_item/v1/{row.id.hex}/", credential=editor,
        )
        restore = operations.api_request(
            state, "GET", f"/a/{state.domain}/phone/restore/?overwrite_cache=true", credential=editor,
        )
        assert listing.status == detail.status == restore.status == 200
        [listed] = json.loads(listing.body)["objects"]
        assert listed["fields"] == {"code": "North"}
        stored = json.loads(detail.body)
        assert stored["fields"]["code"]["field_list"] == [
            {"field_value": "North", "properties": {"zone": "valley"}},
        ]
        device = ElementTree.fromstring(restore.body)
        [code] = device.findall(
            f".//{{*}}fixture[@id='item-list:{tag}']/{{*}}{tag}_list/{{*}}{tag}/{{*}}code"
        )
        assert code.text == "North" and code.attrib["zone"] == "valley"
        write_evidence("lookup-property-survives-its-definition", {
            "list": listed["fields"], "detail": stored["fields"],
            "workbook": ["North"], "restore": {"value": code.text, **code.attrib},
        })



def test_lookup_json_keeps_row_data_outside_the_definition(hq):
    import json
    from corehq import privileges
    from corehq.apps.fixtures.models import LookupTable
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          api_rate_limits(state), also_granted(privileges.API_ACCESS)):
        editor = operations.seed_api_user(
            state, "outside-definition@example.org", edit_data=True, mobile_access=True,
        )
        tag = "outside_definition"

        def api(method, path, payload=None):
            return operations.api_request(
                state, method, f"/a/{state.domain}/api/{path}",
                credential=editor, body=None if payload is None else json.dumps(payload).encode(),
            )

        def restore():
            reply = operations.api_request(
                state, "GET", f"/a/{state.domain}/phone/restore/?overwrite_cache=true", credential=editor,
            )
            assert reply.status == 200, reply.retained()
            items = ElementTree.fromstring(reply.body).findall(
                f".//{{*}}fixture[@id='item-list:{tag}']/{{*}}{tag}_list/{{*}}{tag}"
            )
            return {
                row.find("{*}code").text: {
                    "attributes": dict(row.attrib),
                    "fields": [(node.tag.split("}")[-1], node.text, dict(node.attrib)) for node in row],
                } for row in items
            }

        definition = {
            "tag": tag, "is_global": True, "item_attributes": [],
            "fields": [{"field_name": "code", "properties": []}, {"field_name": "ledge", "properties": []}],
        }
        reply = api("POST", "lookup_table/v1/", definition)
        assert reply.status == 201, reply.retained()
        table_id = LookupTable.objects.get(domain=state.domain, tag=tag).id.hex

        def content(code, zone, old):
            return {
                "data_type_id": table_id, "item_attributes": {"old_row": old},
                "fields": {
                    "code": {"field_list": [{"field_value": code, "properties": {"zone": zone}}]},
                    "old_field": {"field_list": [{"field_value": old, "properties": {"note": "kept"}}]},
                    "ledge": {"field_list": []},
                },
            }

        fresh = api("POST", "lookup_table_item/v2/", content("North", "plateau", "first"))
        assert fresh.status == 201, fresh.retained()
        other = api("POST", "lookup_table_item/v2/", content("South", "shore", "untouched"))
        assert other.status == 201, other.retained()
        ids = [json.loads(reply.body)["id"] for reply in (fresh, other)]
        amended = api("PUT", f"lookup_table_item/v1/{ids[0]}/", content("North", "valley", "new"))
        assert amended.status in (200, 202, 204), amended.retained()
        for row_id, expected in zip(ids, (content("North", "valley", "new"), content("South", "shore", "untouched"))):
            detail = api("GET", f"lookup_table_item/v1/{row_id}/")
            assert detail.status == 200, detail.retained()
            stored = json.loads(detail.body)
            assert stored["id"] == row_id
            assert {key: stored[key] for key in expected} == expected

        before = restore()
        assert before == {
            "North": {"attributes": {}, "fields": [("code", "North", {"zone": "valley"})]},
            "South": {"attributes": {}, "fields": [("code", "South", {"zone": "shore"})]},
        }
        restored_definition = {
            **definition, "item_attributes": ["old_row"],
            "fields": [*definition["fields"], {"field_name": "old_field", "properties": ["note"]}],
        }
        saved = api("PUT", f"lookup_table/v1/{table_id}/", restored_definition)
        assert saved.status in (200, 202, 204), saved.retained()
        after = restore()
        assert after == {
            "North": {"attributes": {"old_row": "new"},
                      "fields": [*before["North"]["fields"], ("old_field", "new", {"note": "kept"})]},
            "South": {"attributes": {"old_row": "untouched"},
                      "fields": [*before["South"]["fields"], ("old_field", "untouched", {"note": "kept"})]},
        }
        write_evidence("lookup-json-retains-undeclared-data", {"before": before, "after": after})



def test_lookup_row_json_preserves_workbook_owners_and_indexes(hq):
    import json
    from urllib.parse import urlencode

    from corehq import privileges
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow, LookupTableRowOwner
    from corehq.apps.groups.models import Group
    from corehq.apps.users.models import CommCareUser
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          api_rate_limits(state), also_granted(privileges.API_ACCESS)):
        with state.operation("assigned-carrier-seed", b"reviewed workbook and workers"):
            publisher = operations.seed_api_user(
                state, "lookup-publisher@example.invalid", edit_data=True, mobile_access=True,
                edit_commcare_users=True, view_commcare_users=True,
            )
            users = {
                name: CommCareUser.wrap(operations.seed_mobile_worker(state, name, f"worker-{name}"))
                for name in ("first", "second")
            }
            state.couch.seed({
                **Group(domain=state.domain, name="first team", users=[users["first"].user_id]).to_json(),
                "_id": "first-team",
            })
            tag = "carrier_lookup"
            uploaded = operations.upload_lookup_workbook(state, workbook([
                ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1", "field 1: is_indexed?",
                           "field 2", "field 2: is_indexed?"),
                 [("N", tag, "no", "name", "yes", "code", "yes")]),
                (tag, ("UID", "Delete(Y/N)", "field: name", "field: code", "user 1", "group 1"), [
                    (None, "N", "Direct", "001", "first", ""),
                    (None, "N", "Through group", "002", "", "first team"),
                    (None, "N", "Another worker", "003", "second", ""),
                ]),
            ]), replace=True)
            assert not uploaded.errors, uploaded.errors
            table = LookupTable.objects.get(domain=state.domain, tag=tag)
            table.description = "Clinic list maintained by the health team"
            table.save(update_fields=["description"])
        grouped = next(row for row in LookupTableRow.objects.filter(table=table)
                       if row.fields["name"][0].value == "Through group")

        def assignments():
            return sorted(
                (row.hex, str(kind), owner) for row, kind, owner in
                LookupTableRowOwner.objects.filter(row__table_id=table.id)
                .values_list("row_id", "owner_type", "owner_id")
            )

        def restore(phase, username):
            query = urlencode({"as": users[username].username, "overwrite_cache": "true"})
            path = f"/a/{state.domain}/phone/restore/?{query}"
            with state.operation(phase, path.encode()):
                reply = operations.api_request(state, "GET", path, credential=publisher)
            assert reply.status == 200, reply.retained()
            root = ElementTree.fromstring(reply.body)
            schemas = root.findall(f"./{{*}}schema[@id='item-list:{tag}']/{{*}}indices/{{*}}index")
            assert [node.text for node in schemas] == ["code", "name"]
            return [(node.text, dict(node.attrib)) for node in
                    root.findall(f"./{{*}}fixture[@id='item-list:{tag}']/{{*}}{tag}_list/{{*}}{tag}/{{*}}name")]

        editor_restore_path = f"/a/{state.domain}/phone/restore/?overwrite_cache=true"
        with state.operation("publisher-index-review", editor_restore_path.encode()):
            editor_restore = operations.api_request(state, "GET", editor_restore_path, credential=publisher)
        assert editor_restore.status == 200, editor_restore.retained()
        editor_fixture = ElementTree.fromstring(editor_restore.body)
        editor_indexes = editor_fixture.findall(f"./{{*}}schema[@id='item-list:{tag}']/{{*}}indices/{{*}}index")
        assert [entry.text for entry in editor_indexes] == ["code", "name"]
        assert not editor_fixture.findall(f"./{{*}}fixture[@id='item-list:{tag}']/{{*}}{tag}_list/{{*}}{tag}")

        before = assignments()
        assert len(before) == 3
        assert restore("before-first", "first") == [("Direct", {}), ("Through group", {})]
        assert restore("before-second", "second") == [("Another worker", {})]

        path = f"/a/{state.domain}/api/lookup_table_item/v2/{grouped.id.hex}/"
        patch = {
            "data_type_id": table.id.hex,
            "sort_key": grouped.sort_key,
            "item_attributes": {"historical_row": "keep"},
            "fields": {
                "name": {"field_list": [{"field_value": "Group clinic", "properties": {"zone": "valley"}}]},
                "code": {"field_list": [{"field_value": "002", "properties": {}}]},
                "historical_field": {"field_list": [{"field_value": "a prior value", "properties": {}}]},
            },
        }
        with state.operation("row-content-after-workbook", path.encode()):
            updated = operations.api_request(state, "PUT", path, credential=publisher, body=json.dumps(patch).encode())
            detail = operations.api_request(state, "GET", path, credential=publisher)
        assert updated.status in (200, 202, 204), updated.retained()
        assert detail.status == 200, detail.retained()
        body = json.loads(detail.body)
        assert body["id"] == grouped.id.hex
        assert {key: body[key] for key in patch} == patch
        table.refresh_from_db()
        assert table.description == "Clinic list maintained by the health team"
        assert assignments() == before
        assert restore("after-first", "first") == [("Direct", {}), ("Group clinic", {"zone": "valley"})]
        assert restore("after-second", "second") == [("Another worker", {})]
        table_path = f"/a/{state.domain}/api/lookup_table/v1/{table.id.hex}/"
        physical_index_order = [(field.field_name, field.is_indexed) for field in table.fields]
        assert physical_index_order == [("name", True), ("code", True)]
        native_rows = sorted(LookupTableRow.objects.filter(table=table).values_list("id", flat=True))

        def patch_metadata(phase, is_global, item_attributes):
            metadata = {"tag": tag, "is_global": is_global, "item_attributes": item_attributes}
            with state.operation(phase, table_path.encode()):
                result = operations.api_request(
                    state, "PUT", table_path, credential=publisher, body=json.dumps(metadata).encode()
                )
            assert result.status in (200, 202, 204), result.retained()
            table.refresh_from_db()
            assert table.is_global == is_global
            assert table.item_attributes == item_attributes
            assert table.description == "Clinic list maintained by the health team"
            assert [(field.field_name, field.is_indexed) for field in table.fields] == physical_index_order
            assert sorted(LookupTableRow.objects.filter(table=table).values_list("id", flat=True)) == native_rows
            assert assignments() == before

        patch_metadata("activate-global-distribution", True, [])
        every_row = [("Direct", {}), ("Group clinic", {"zone": "valley"}), ("Another worker", {})]
        assert restore("global-first", "first") == every_row
        assert restore("global-second", "second") == every_row
        patch_metadata("restore-assigned-distribution", False, [])
        assert restore("assigned-again-first", "first") == every_row[:2]
        assert restore("assigned-again-second", "second") == every_row[2:]
        # Backfill the attribute while it is still dormant. Adding its
        # declaration first would break any restore with a missing value.
        for row in LookupTableRow.objects.filter(table=table).exclude(id=grouped.id):
            row_path = f"/a/{state.domain}/api/lookup_table_item/v2/{row.id.hex}/"
            with state.operation(f"backfill-attribute-{row.sort_key}", row_path.encode()):
                original = operations.api_request(state, "GET", row_path, credential=publisher)
                assert original.status == 200, original.retained()
                answer = json.loads(original.body)
                data = {key: answer[key] for key in ("data_type_id", "sort_key", "fields", "item_attributes")}
                data["item_attributes"]["historical_row"] = f"slot-{row.sort_key}"
                installed = operations.api_request(
                    state, "PUT", row_path, credential=publisher, body=json.dumps(data).encode()
                )
                assert installed.status in (200, 202, 204), installed.retained()

        def worker_attribute(username, phase):
            query = urlencode({"as": users[username].username, "overwrite_cache": "true"})
            path = f"/a/{state.domain}/phone/restore/?{query}"
            with state.operation(phase, path.encode()):
                reply = operations.api_request(state, "GET", path, credential=publisher)
            assert reply.status == 200, reply.retained()
            fixture = ElementTree.fromstring(reply.body).find(f"./{{*}}fixture[@id='item-list:{tag}']")
            return [node.get("historical_row") for node in fixture.findall(f"./{{*}}{tag}_list/{{*}}{tag}")]

        patch_metadata("declare-backfilled-attribute", False, ["historical_row"])
        assert worker_attribute("first", "declared-first") == ["slot-0", "keep"]
        assert worker_attribute("second", "declared-second") == ["slot-2"]
        patch_metadata("retire-attribute", False, [])
        assert worker_attribute("first", "retired-first") == [None, None]
        assert worker_attribute("second", "retired-second") == [None]
        assert LookupTableRow.objects.get(id=grouped.id).item_attributes == {"historical_row": "keep"}
        direct = next(row for row in LookupTableRow.objects.filter(table=table)
                      if row.fields["name"][0].value == "Direct")
        deleted_path = f"/a/{state.domain}/api/lookup_table_item/v2/{direct.id.hex}/"
        with state.operation("delete-the-original-assigned-row", deleted_path.encode()):
            deleted = operations.api_request(state, "DELETE", deleted_path, credential=publisher)
        assert deleted.status in (202, 204), deleted.retained()
        assert not LookupTableRow.objects.filter(id=direct.id).exists()
        remaining = sorted(LookupTableRow.objects.filter(table=table).values_list("id", flat=True))
        assert remaining == [row_id for row_id in native_rows if row_id != direct.id]
        remaining_assignments = assignments()
        assert remaining_assignments == [link for link in before if link[0] != direct.id.hex]
        first_after_delete = restore("after-delete-first", "first")
        second_after_delete = restore("after-delete-second", "second")
        assert first_after_delete == every_row[1:2]
        assert second_after_delete == every_row[2:]
        write_evidence("workbook-plus-row-json-retains-assignments", {
            "table": table.id.hex, "description": table.description,
            "row": grouped.id.hex, "assignments": before, "detail": body,
            "deleted_row": direct.id.hex, "surviving_rows": [row_id.hex for row_id in remaining],
            "surviving_assignments": remaining_assignments,
            "first_after_delete": first_after_delete, "second_after_delete": second_after_delete,
        })



def test_selected_workbook_writes_asymmetric_field_declarations_in_native_order(hq):
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.fixturegenerators import ItemListsProvider
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField
    from proof.editors.conftest import write_evidence
    from proof.hq.test_lookup_upload import CONFIGURATION

    with hq_check(CONFIGURATION) as (state, _):
        table = LookupTable.objects.create(
            domain=state.domain, tag="asymmetric", is_global=True,
            fields=[
                TypeField(name="name", is_indexed=True),
                TypeField(name="name", properties=["lang"], is_indexed=False),
            ],
        )
        row = LookupTableRow.objects.create(
            domain=state.domain, table=table, sort_key=0,
            fields={"name": [Field(value="North", properties={"lang": "en"})]},
        )
        _, sheets = _prepare_fixture([table.id.hex], state.domain)
        definition = [list(sheets["types"]["headers"]), *[list(cells) for cells in sheets["types"]["rows"]]]
        items = [list(sheets[table.tag]["headers"]), *[list(cells) for cells in sheets[table.tag]["rows"]]]
        assert definition == [
            ["Delete(Y/N)", "table_id", "is_global?", "field 1", "field 1: is_indexed?",
             "field 2", "field 2 : property 1"],
            ["N", "asymmetric", "yes", "name", "yes", "name", "lang"],
        ]
        assert items == [
            ["UID", "Delete(Y/N)", "field: name", "name: lang 1", "field: name 1"],
            [row.id.hex, "N", "North", "en", "North"],
        ]
        provider = ItemListsProvider()

        def indices(definition):
            return [index.text for index in provider._get_schema_element(definition).findall("./indices/index")]

        assert indices(table) == ["name"]
        other = LookupTable(
            domain=state.domain, tag=table.tag, is_global=True,
            fields=[
                TypeField(name="name", is_indexed=False),
                TypeField(name="name", properties=["lang"], is_indexed=True),
            ],
        )
        assert indices(other) == indices(table)
        both = LookupTable(
            domain=state.domain, tag=table.tag, is_global=True,
            fields=[TypeField(name="name", is_indexed=True), TypeField(name="name", is_indexed=True)],
        )
        assert indices(both) == ["name", "name"]
        write_evidence("asymmetric-lookup-native-workbook", {
            "table": {
                "id": table.id.hex, "tag": table.tag, "isGlobal": table.is_global,
                "fields": ["name", "name"], "itemAttributes": [],
                "exactFieldDeclarations": [{"name": "name", "properties": []}, {"name": "name", "properties": ["lang"]}],
                "fieldProperties": {"name": ["lang"]},
            },
            "rows": [{
                "id": row.id.hex, "fields": {"name": [{"value": "North", "properties": {"lang": "en"}}]},
            }],
            "workbook": {"definition": definition, "items": items},
        })

def test_assigned_lookup_revision_spans_separate_quota_windows(hq):
    import json
    from datetime import timedelta
    from corehq import privileges
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.determinism import EPOCH, clock_at
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          api_rate_limits(state), also_granted(privileges.API_ACCESS)):
        tag = "resume_assigned_table"
        with (clock_at(EPOCH - timedelta(minutes=1)),
              state.operation("seed-workbook-review-source", b"assigned-lookup-review-source")):
            table = LookupTable.objects.create(
                domain=state.domain, tag=tag, is_global=False, fields=[TypeField(name="code")],
            )
            row = LookupTableRow.objects.create(
                domain=state.domain, table_id=table.id, sort_key=1,
                fields={"code": [Field(value="North")]},
            )
            editor = operations.seed_api_user(
                state, "resume-assigned@example.org", edit_data=True, mobile_access=True,
            )
        assert table.last_modified.replace(tzinfo=None) < EPOCH.replace(tzinfo=None)

        def restore(label, when, since=None):
            path = f"/a/{state.domain}/phone/restore/?overwrite_cache=true"
            if since:
                path += f"&since={since}"
            with clock_at(when), state.operation(label, path.encode()):
                answer = operations.api_request(state, "GET", path, credential=editor)
            assert answer.status == 200, answer.retained()
            device = ElementTree.fromstring(answer.body)
            token = device.findtext("{*}Sync/{*}restore_id")
            assert token
            fixtures = {node.attrib["id"] for node in device.findall("{*}fixture")}
            assert "user-groups" in fixtures
            return token, f"item-list:{tag}" in fixtures

        opening, contains_table = restore("initial-workbook-review", EPOCH)
        assert contains_table
        later = EPOCH + timedelta(days=29)
        _, unchanged = restore("before-resuming-workbook-review", later, opening)
        assert not unchanged
        path = f"/a/{state.domain}/api/lookup_table_item/v1/{row.id.hex}/"
        body = json.dumps({"data_type_id": table.id.hex, "sort_key": 1,
                           "fields": {"code": {"field_list": [{"field_value": "South",
                                                              "properties": {}}]}}}).encode()
        with (clock_at(later + timedelta(minutes=1)), state.operation("edit-after-resume", body)):
            changed = operations.api_request(state, "PUT", path, credential=editor, body=body)
            assert changed.status in (200, 202, 204), changed.retained()
        _, seen = restore("after-resuming-workbook-review", later + timedelta(minutes=2), opening)
        assert seen
        write_evidence("lookup-review-continues-across-quota-windows", {
            "daysBeforeResume": 29, "unchangedBeforeResume": not unchanged, "changedAfterResume": seen,
        })


def test_group_names_can_swap_without_changing_a_lookup_revision_or_worker_values(hq):
    """The selected workbook labels owners while lookup deltas track owner IDs."""
    import json
    from datetime import timedelta, timezone
    from corehq import privileges
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, LookupTableRowOwner, OwnerType, TypeField
    from corehq.apps.groups.models import Group
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.determinism import clock_at
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          api_rate_limits(state), also_granted(privileges.API_ACCESS)):
        table = LookupTable.objects.create(
            domain=state.domain, tag="same_value", is_global=False, fields=[TypeField(name="code")],
        )
        groups = []
        for ordinal, (username, heading) in enumerate((("first", "Red"), ("second", "Blue"))):
            person = operations.seed_mobile_worker(state, username, f"name-review-{username}")
            group = Group(domain=state.domain, name=heading, users=[person["_id"]])
            group = Group.wrap(state.couch.seed({**group.to_json(), "_id": f"name-review-group-{ordinal}"}))
            row = LookupTableRow.objects.create(
                domain=state.domain, table_id=table.id, sort_key=ordinal, fields={"code": [Field(value="same")]},
            )
            LookupTableRowOwner.objects.create(
                domain=state.domain, owner_type=OwnerType.Group, owner_id=group.get_id, row=row,
            )
            groups.append((group, row))
        editor = operations.seed_api_user(
            state, "directory-review@example.invalid", edit_data=True, mobile_access=True,
            edit_commcare_users=True,
        )

        def directory(phase):
            result = {}
            for group, _ in groups:
                path = f"/a/{state.domain}/api/group/v1/{group.get_id}/"
                with state.operation(f"groups-{phase}-{group.get_id}", path.encode()):
                    answer = operations.api_request(state, "GET", path, credential=editor)
                assert answer.status == 200, answer.retained()
                row = json.loads(answer.body)
                assert row["id"] == group.get_id
                result[row["id"]] = row["name"]
            return result

        original_revision = LookupTable.objects.get(id=table.id).last_modified

        def restore(phase, username=None, since=None):
            path = f"/a/{state.domain}/phone/restore/?overwrite_cache=true"
            if username:
                path += f"&as={username}%40{state.domain}.commcarehq.org"
            if since:
                path += f"&since={since}"
            minute = {"before": 1, "unchanged": 2, "after": 3, "restored-names": 4}[phase]
            native_time = original_revision.replace(tzinfo=timezone.utc) if original_revision.tzinfo is None else original_revision
            with clock_at(native_time + timedelta(minutes=minute)), state.operation(
                f"restore-{phase}-{username}", path.encode(),
            ):
                reply = operations.api_request(state, "GET", path, credential=editor)
            assert reply.status == 200, reply.retained()
            return ElementTree.fromstring(reply.body)

        def worker_values(phase):
            result = {}
            for name in ("first", "second"):
                xml = restore(phase, name)
                [fixture] = [node for node in xml.findall("{*}fixture") if node.get("id") == "item-list:same_value"]
                result[name] = [cell.text for cell in fixture.findall("./{*}same_value_list/{*}same_value/{*}code")]
            return result

        before = directory("before")
        base = restore("before")
        token = base.findtext("{*}Sync/{*}restore_id")
        assert token
        visible = worker_values("before")
        assert visible == {"first": ["same"], "second": ["same"]}
        _, sheets = _prepare_fixture([table.id.hex], state.domain)
        downloaded = list(sheets[table.tag]["rows"])
        assert downloaded == [(groups[0][1].id.hex, "N", "same", "Red"), (groups[1][1].id.hex, "N", "same", "Blue")]
        unchanged = restore("unchanged", since=token)
        assert all(node.get("id") != "item-list:same_value" for node in unchanged.findall("{*}fixture"))
        for (group, _), name in zip(groups, ["Blue", "Red"], strict=True):
            group.name = name
            group.save()
        after = directory("after")
        assert [before[group.get_id] for group, _ in groups] == ["Red", "Blue"]
        assert [after[group.get_id] for group, _ in groups] == ["Blue", "Red"]
        assert LookupTable.objects.get(id=table.id).last_modified == original_revision
        delta = restore("after", since=token)
        assert all(node.get("id") != "item-list:same_value" for node in delta.findall("{*}fixture"))
        assert worker_values("after") == visible

        # A genuinely fresh file can be downloaded during the swap. Neither
        # restore cursor can distinguish that file from an unchanged download
        # after both groups return to their opening names.
        _, sheets_during_swap = _prepare_fixture([table.id.hex], state.domain)
        during_swap = list(sheets_during_swap[table.tag]["rows"])
        for (group, _), name in zip(groups, ["Red", "Blue"], strict=True):
            group.name = name
            group.save()
        restored_names = directory("restored-names")
        assert restored_names == before
        unchanged_cursor = restore("restored-names", since=token)
        assert all(node.get("id") != "item-list:same_value" for node in unchanged_cursor.findall("{*}fixture"))
        assert worker_values("restored-names") == visible
        current_ids = {name: group_id for group_id, name in restored_names.items()}
        actual_owners = {row.id.hex: group.get_id for group, row in groups}
        by_downloaded_name = {row[0]: current_ids[row[3]] for row in during_swap}
        assert all(by_downloaded_name[key] != owner for key, owner in actual_owners.items())
        write_evidence("lookup-directory-name-swap", {
            "downloaded": downloaded, "before": before, "after": after, "workerValues": visible,
            "beforeRenameDeltaFixtures": [n.get("id") for n in unchanged.findall("{*}fixture")],
            "afterRenameDeltaFixtures": [n.get("id") for n in delta.findall("{*}fixture")],
            "duringSwap": during_swap, "actualOwners": actual_owners, "byDownloadedName": by_downloaded_name,
        })


@pytest.mark.parametrize(("description", "all_rows", "nova", "delivery"), [
    *[
        pytest.param(description, all_rows, nova, "owners",
                     id=f"{emitter}-{scope}-{kind}")
        for nova, emitter in [(False, "native-workbook"), (True, "nova-workbook")]
        for all_rows, scope in [(False, "sparse"), (True, "all-with-one-implicit-rank")]
        for description, kind in [("", "plain"), ("Clinic list maintained by the health team", "described")]
    ],
    pytest.param("", False, True, "content", id="nova-workbook-after-json-row-edit"),
    pytest.param("", False, True, "dormant", id="nova-workbook-before-narrowing-distribution"),
    pytest.param("", False, True, "astral", id="nova-workbook-with-astral-cell-at-limit"),
])
def test_workbook_owner_edit_and_original_native_row_ids(hq, workbook_tools, description, all_rows, nova, delivery):
    import json
    import subprocess
    from urllib.parse import urlencode

    from corehq import privileges
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow, LookupTableRowOwner
    from proof.editors.conftest import write_evidence
    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.hq.test_lookup_upload import CONFIGURATION

    tag = "owner_workbook"
    original = "a" * 32766 + "😀" if delivery == "astral" else "Clinic to reassign"
    declarations = ("Delete(Y/N)", "table_id", "is_global?", "field 1", "field 1: is_indexed?")
    headings = ("UID", "Delete(Y/N)", "field: name", "user 1")

    def selected(rows):
        return workbook([
            ("types", declarations, [("N", tag, "yes" if delivery == "dormant" else "no", "name", "yes")]),
            (tag, headings, rows),
        ])

    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          api_rate_limits(state), also_granted(privileges.API_ACCESS)):
        users = {}
        with state.operation("seed workbook and its original owners", b"two synthetic workers"):
            publisher = operations.seed_api_user(
                state, "workbook-editor@example.invalid", edit_data=True, mobile_access=True,
                edit_commcare_users=True, view_commcare_users=True,
            )
            for name in ("first", "second"):
                users[name] = operations.seed_mobile_worker(state, name, f"worker-{name}")
            loaded = operations.upload_lookup_workbook(state, selected([
                (None, "N", original, "first"),
                (None, "N", "Unrelated clinic", "first"),
            ]), replace=True)
            assert not loaded.errors, loaded.errors
            table = LookupTable.objects.get(domain=state.domain, tag=tag)
            if description:
                table.description = description
                table.save(update_fields=["description"])
            if nova:
                for offset, row in enumerate(LookupTableRow.objects.filter(table=table).order_by("sort_key")):
                    row.sort_key = 2 + 3 * offset
                    row.save(update_fields=["sort_key"])

        def identity():
            live = LookupTable.objects.get(domain=state.domain, tag=tag)
            rows = {row.fields["name"][0].value: (row.id.hex, row.sort_key) for row in
                    LookupTableRow.objects.filter(table=live)}
            return live.id.hex, live.description, rows

        def assignments():
            return sorted((row.hex, owner) for row, owner in
                          LookupTableRowOwner.objects.filter(row__table__tag=tag, domain=state.domain)
                          .values_list("row_id", "owner_id"))

        def restore(phase, username):
            query = urlencode({"as": users[username]["username"], "overwrite_cache": "true"})
            path = f"/a/{state.domain}/phone/restore/?{query}"
            with state.operation(phase, path.encode()):
                reply = operations.api_request(state, "GET", path, credential=publisher)
            assert reply.status == 200, reply.retained()
            root = ElementTree.fromstring(reply.body)
            return [node.text for node in root.findall(
                f"./{{*}}fixture[@id='item-list:{tag}']/{{*}}{tag}_list/{{*}}{tag}/{{*}}name"
            )]

        before = identity()
        name = original
        clinic_row, rank = before[2][name]
        unrelated_row, _ = before[2]["Unrelated clinic"]
        assert restore("first worker before the edit", "first") == [original, "Unrelated clinic"]
        assert restore("second worker before the edit", "second") == (
            ["Clinic to reassign", "Unrelated clinic"] if delivery == "dormant" else []
        )
        assert assignments() == sorted([(clinic_row, users["first"]["_id"]), (unrelated_row, users["first"]["_id"])])
        if delivery == "content":
            path = f"/a/{state.domain}/api/lookup_table_item/v2/{clinic_row}/"
            name = "Clinic moved across the river"
            body = {
                "data_type_id": table.id.hex, "sort_key": rank, "item_attributes": {},
                "fields": {"name": {"field_list": [{"field_value": name, "properties": {}}]}},
            }
            with state.operation("edit row contents by ID", path.encode()):
                updated = operations.api_request(
                    state, "PUT", path, credential=publisher, body=json.dumps(body).encode(),
                )
            assert updated.status in (200, 202, 204), updated.retained()
            observed = identity()
            assert observed[:2] == before[:2] and observed[2][name] == (clinic_row, rank)
            assert observed[2]["Unrelated clinic"] == before[2]["Unrelated clinic"]
            before = observed
            assert restore("contents updated under the old assignment", "first") == [name, "Unrelated clinic"]
            assert restore("new owner still has no rows", "second") == []

        if nova:
            emitted = subprocess.run(
                ("node", str(workbook_tools / "assignment-workbook.mjs")),
                cwd=workbook_tools,
                input=json.dumps({
                    "rows": [{"id": row_id, "rank": rank, "name": name}
                             for name, (row_id, rank) in before[2].items()],
                    "changes": [clinic_row, unrelated_row] if all_rows else [clinic_row],
                    "global": delivery == "dormant",
                }).encode(),
                capture_output=True, timeout=60,
            )
            assert emitted.returncode == 0, emitted.stderr.decode()
            carrier = emitted.stdout
        elif all_rows:
            assert before[2]["Clinic to reassign"][1] == 0
            changes = [
                (None, "N", "Clinic to reassign", "second"),
                (unrelated_row, "N", "Unrelated clinic", "second"),
            ]
        else:
            changes = [(clinic_row, "N", "Clinic to reassign", "second")]
        if not nova:
            carrier = selected(changes)
        with state.operation("upload revised owners", b"selected owner-only workbook"):
            result = operations.upload_lookup_workbook(state, carrier, replace=False)
        after = identity()
        first = restore("first worker after the edit", "first")
        second = restore("second worker after the edit", "second")
        if delivery == "dormant":
            assert first == second == [name, "Unrelated clinic"]
            path = f"/a/{state.domain}/api/lookup_table/v1/{table.id.hex}/"
            with state.operation("activate the reviewed dormant assignments", path.encode()):
                restricted = operations.api_request(state, "PUT", path, credential=publisher,
                    body=json.dumps({"tag": tag, "is_global": False, "item_attributes": []}).encode())
            assert restricted.status in (200, 202, 204), restricted.retained()
            assert identity() == after
            first = restore("first worker after narrowing access", "first")
            second = restore("second worker after narrowing access", "second")
        label = f"{'described' if description else 'plain'}-{'all' if all_rows else 'sparse'}"
        producer = "nova" if nova else "native"
        evidence_name = f"workbook-owner-edit-and-original-native-ids-{label}"
        if delivery != "owners":
            evidence_name = f"{evidence_name}-{delivery}"
        write_evidence(f"{evidence_name}-{producer}" if nova else evidence_name, {
            "before": before, "after": after, "errors": [str(error) for error in result.errors],
            "assignments": assignments(), "first": first, "second": second,
        })
        assert after == before
        if description:
            assert result.errors
            assert assignments() == sorted([(clinic_row, users["first"]["_id"]), (unrelated_row, users["first"]["_id"])])
            assert first == ["Clinic to reassign", "Unrelated clinic"] and second == []
        else:
            assert not result.errors, result.errors
            other_owner = users["second" if all_rows else "first"]["_id"]
            assert assignments() == sorted([(clinic_row, users["second"]["_id"]), (unrelated_row, other_owner)])
            assert first == ([] if all_rows else ["Unrelated clinic"])
            assert second == ([name, "Unrelated clinic"] if all_rows else [name])
