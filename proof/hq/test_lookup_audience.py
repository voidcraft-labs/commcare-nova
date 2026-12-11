"""Native directory and restore facts used to distinguish lookup audiences."""

import json
from urllib.parse import urlencode

from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.seams import api_rate_limits
from proof.hq.test_lookup_json_publish import CONFIGURATION


def test_mobile_lookup_directory_lists_active_workers_by_identity_and_primary_place(hq):
    from corehq.apps.es.users import user_adapter
    from corehq.apps.users.models import CommCareUser
    from corehq.apps.users.util import normalize_username
    from corehq.const import USER_CHANGE_VIA_API

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state):
        with state.operation("lookup-audience-users", b""):
            publisher = operations.seed_api_user(
                state, "audience-editor@example.org", edit_commcare_users=True, view_commcare_users=True,
            )
            limited = operations.seed_api_user(state, "app-editor@example.org")
            clinic = operations.seed_location(state, "Primary clinic", "primary-clinic")
            other = operations.seed_location(state, "Additional clinic", "additional-clinic")
            def worker(name):
                return CommCareUser.create(
                    state.domain, normalize_username(name, state.domain), f"{name}-password",
                    None, USER_CHANGE_VIA_API,
                )

            first, second, inactive = (worker(name) for name in ("first", "second", "archived"))
            first.set_location(clinic)
            first.add_to_assigned_locations(other)
            inactive.is_active = False
            inactive.save()

        def read(path, credential=publisher):
            with state.operation("lookup-audience-directory", path.encode()):
                return operations.api_request(state, "GET", f"/a/{state.domain}/api/{path}", credential=credential)

        assert read("user/v1/?limit=1", limited).status in (401, 403)
        page_one, page_two = (read(f"user/v1/?limit=1&offset={offset}") for offset in range(2))
        assert page_one.status == page_two.status == 200, (page_one.retained(), page_two.retained())
        one, two = (json.loads(answer.body) for answer in (page_one, page_two))
        assert one["meta"]["total_count"] == two["meta"]["total_count"] == 2
        assert one["meta"]["offset"] == 0 and two["meta"]["offset"] == 1
        assert one["meta"]["next"] and two["meta"]["next"] is None
        [first_row], [second_row] = one["objects"], two["objects"]
        assert first_row["id"] == first.user_id and first_row["username"] == first.username
        assert first_row["primary_location"] == clinic.location_id
        assert set(first_row["locations"]) == {clinic.location_id, other.location_id}
        assert second_row["id"] == second.user_id and second_row["username"] == second.username
        assert second_row["primary_location"] in (None, "")
        archive = read("user/v1/?limit=1&archived=true")
        assert archive.status == 200 and [row["id"] for row in json.loads(archive.body)["objects"]] == [inactive.user_id]

        assert read("domain_usernames/v1/?limit=20", limited).status in (401, 403)
        directory = read("domain_usernames/v1/?limit=20")
        assert directory.status == 200, directory.retained()
        people = [row["user_id"] for row in json.loads(directory.body)["objects"]]
        assert {first.user_id, second.user_id, inactive.user_id} <= set(people)
        assert people[:2] == [first.user_id, second.user_id]
        assert people.index(inactive.user_id) > 2
        ids = " OR ".join(f'"{key}"' for key in people)
        params = urlencode([("limit", 20), ("fields", "id"), ("fields", "username"),
                            ("q", f"doc_type:CommCareUser AND _id:({ids})")])
        selected = read(f"bulk-user/v1/?{params}")
        assert selected.status == 200, selected.retained()
        assert {(row["id"], row["username"]) for row in json.loads(selected.body)["objects"]} == {
            (first.user_id, first.username), (second.user_id, second.username),
        }
        detail = read(f"user/v1/{first.user_id}/")
        assert detail.status == 200, detail.retained()
        assert json.loads(detail.body)["primary_location"] == clinic.location_id
        assert json.loads(detail.body)["id"] == first.user_id

        # The saved user is valid through the live endpoint before the
        # asynchronous index is available to the published list.
        with state.operation("simulate lagging mobile index", b"one missing active worker"):
            user_adapter.delete(first.user_id, refresh=True)
        lagging = read("user/v1/?limit=20")
        live = read("domain_usernames/v1/?limit=20")
        assert lagging.status == live.status == 200
        assert first.user_id not in {row["id"] for row in json.loads(lagging.body)["objects"]}
        assert json.loads(live.body)["objects"][0] == {"user_id": first.user_id, "user_name": "first"}
        assert read(f"user/v1/{first.user_id}/").status == 200

def test_only_web_roles_with_canonical_app_access_get_the_web_principal_scope(hq):
    from corehq.apps.cloudcare.utils import can_user_access_web_app
    from corehq.apps.users.models import HqPermissions, WebUser
    from corehq.apps.users.models_role import UserRole

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state):
        app_id = "canonical-lookup-app"
        with state.operation("lookup-audience-web-users", b""):
            admin = operations.seed_api_user(
                state, "web-audience-editor@example.org", edit_web_users=True,
            )

            def create(name, **permissions):
                role = UserRole.create(state.domain, name, permissions=HqPermissions(**permissions))
                return WebUser.create(
                    state.domain, f"{name}@example.org", "synthetic-password", None, None,
                    role_id=role.get_id,
                )

            all_apps = create("all-apps", access_web_apps=True)
            one_app = create("one-app", web_apps_list=[app_id])
            another_app = create("another-app", web_apps_list=["other-app"])
            editor = create("editor-actor", edit_apps=True)

        with state.operation("web-lookup-audience-directory", b""):
            answer = operations.api_request(state, "GET", f"/a/{state.domain}/api/web-user/v1/?limit=20", credential=admin)
        assert answer.status == 200, answer.retained()
        rows = {row["id"]: row for row in json.loads(answer.body)["objects"]}
        for user, expected in [(all_apps, True), (one_app, True), (another_app, False), (editor, False)]:
            assert can_user_access_web_app(state.domain, user, app_id) == expected
            raw = rows[user.user_id]
            assert raw["username"] == user.username
            assert raw["is_active_in_domain"] and not raw["is_admin"]
            perms = raw["permissions"]
            assert (perms["access_web_apps"] or app_id in perms["web_apps_list"]) == expected


def test_selected_workbook_keeps_an_archived_worker_assignment(hq):
    from xml.etree import ElementTree

    from corehq import privileges
    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import LookupTable, LookupTableRowOwner
    from corehq.apps.users.models import CommCareUser, WebUser
    from corehq.apps.users.util import normalize_username
    from corehq.const import USER_CHANGE_VIA_API
    from proof.editors.conftest import write_evidence
    from proof.hq.seams import also_granted
    from proof.hq.test_lookup_upload import workbook

    with (hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(),
          api_rate_limits(state), also_granted(privileges.API_ACCESS)):
        tag = "worker_assignment"
        with state.operation("lookup-archived-owner", b"seed assigned lookup"):
            publisher = operations.seed_api_user(
                state, "lookup-archive@example.invalid", edit_data=True, mobile_access=True,
                edit_commcare_users=True, view_commcare_users=True,
            )
            worker = CommCareUser.create(state.domain, normalize_username("collector", state.domain),
                                         "test-collector-password", None, USER_CHANGE_VIA_API)
            web_namesake = WebUser.create(state.domain, "collector@other.commcarehq.org", "test-web-password", None, None)
            initial = operations.upload_lookup_workbook(state, workbook([
                ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1"), [("N", tag, "no", "code")]),
                (tag, ("UID", "Delete(Y/N)", "field: code", "user 1"), [(None, "N", "assigned", "collector")]),
            ]), replace=True)
            assert not initial.errors, initial.errors
            table = LookupTable.objects.get(domain=state.domain, tag=tag)
        [original] = list(LookupTableRowOwner.objects.filter(row__table_id=table.id))
        assert original.owner_id == worker.user_id

        def request(phase, path):
            path = f"/a/{state.domain}/{path}"
            with state.operation(phase, path.encode()):
                return operations.api_request(state, "GET", path, credential=publisher)

        def worker_restore(phase):
            query = {"as": worker.username, "overwrite_cache": "true"}
            return request(phase, "phone/restore/?" + urlencode(query))

        def restored_values(reply):
            assert reply.status == 200, reply.retained()
            xml = ElementTree.fromstring(reply.body)
            [fixture] = [node for node in xml.findall("{*}fixture") if node.get("id") == f"item-list:{tag}"]
            return [cell.text for cell in fixture.findall(f"./{{*}}{tag}_list/{{*}}{tag}/{{*}}code")]

        assert restored_values(worker_restore("before archive")) == ["assigned"]
        with state.operation("archive worker", b"make lookup owner dormant"):
            worker.is_active = False
            worker.save()
        roster_response = request("read authoritative directory", "api/domain_usernames/v1/?limit=1000")
        assert roster_response.status == 200, roster_response.retained()
        roster = json.loads(roster_response.body)["objects"]
        assert {row["user_id"] for row in roster if row["user_name"] == "collector"} == {
            worker.user_id, web_namesake.user_id,
        }
        _, sheets = _prepare_fixture([table.id.hex], state.domain)
        assert list(sheets[tag]["rows"]) == [(original.row_id.hex, "N", "assigned", "collector")]
        archived = worker_restore("archived worker")
        assert restored_values(archived) == ["assigned"]
        identity = ElementTree.fromstring(archived.body)
        assert identity.findtext("{*}Registration/{*}uuid") == worker.user_id
        assert identity.findtext("{*}Registration/{*}username") == "collector"
        with state.operation("reactivate worker", b"make original lookup owner active"):
            worker.is_active = True
            worker.save()
        assert restored_values(worker_restore("after reactivation")) == ["assigned"]
        [after] = list(LookupTableRowOwner.objects.filter(row__table_id=table.id))
        assert (after.row_id, after.owner_id) == (original.row_id, original.owner_id)
        write_evidence("archived-lookup-assignment", {
            "row": original.row_id.hex, "owner": original.owner_id,
            "name": "collector", "archivedRestore": archived.retained(),
            "webNamesake": web_namesake.user_id,
            "mobileDetail": request("read exact mobile detail", f"api/user/v1/{worker.user_id}/").retained(),
        })


def test_selected_workbook_keeps_the_code_of_an_archived_place(hq, editor_driver):
    from dataclasses import replace

    from corehq.apps.fixtures.download import _prepare_fixture
    from corehq.apps.fixtures.models import LookupTable, LookupTableRowOwner
    from corehq.apps.fixtures.upload.run_upload import load_owner_ids
    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from corehq.apps.users.models import CommCareUser
    from corehq.apps.users.util import normalize_username
    from corehq.const import USER_CHANGE_VIA_API
    from lxml import etree
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.hq.test_lookup_upload import workbook
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages, lookups, shared_table_journey
    from proof.observe import casedata

    configuration = replace(
        CONFIGURATION,
        privileges=CONFIGURATION.privileges | {"LOCATIONS", "LOOKUP_TABLES", "CLOUDCARE"},
    )
    with (hq_check(configuration) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state)):
        tag = "place_assignment"
        with state.operation("assign lookup row to a place", b"place owner"):
            publisher = operations.seed_api_user(state, "lookup-place@example.invalid", edit_data=True, edit_locations=True)
            place = operations.seed_location(state, "Remote office", "remote-office")
            initial = operations.upload_lookup_workbook(state, workbook([
                ("types", ("Delete(Y/N)", "table_id", "is_global?", "field 1"), [("N", tag, "no", "code")]),
                (tag, ("UID", "Delete(Y/N)", "field: code", "location 1"), [(None, "N", "assigned", "remote-office")]),
            ]), replace=True)
            assert not initial.errors, initial.errors
            table = LookupTable.objects.get(domain=state.domain, tag=tag)

        author = Authoring(state, {}, shared_table_journey.BASE.id, editor_driver, operation=state.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Visits at a remote clinic")
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Visits")

        def source(name):
            form = XFormBuilder(name)
            lookups.lookup_select(form, "site", "Clinic", tag, label_field="code", value_field="code")
            lookups.declare_instance(form, f"item-list:{tag}", f"jr://fixture/item-list:{tag}")
            form.new_question("note", "Visit note", "string")
            return form.tostring(xml_declaration=True).decode()

        ops.upload_form_source(author, app_id, 0, 0, source, "Visit at the remote clinic")
        saved = ops.builder_save(author, app_id, 0, 0)
        assert not saved.question_errors(), saved.question_errors()

        def request(phase, suffix):
            path = f"/a/{state.domain}/api/location/v2/{suffix}"
            with state.operation(phase, path.encode()):
                return operations.api_request(state, "GET", path, credential=publisher)

        def selected():
            _, sheets = _prepare_fixture([table.id.hex], state.domain)
            return list(sheets[tag]["rows"])

        [assignment] = list(LookupTableRowOwner.objects.filter(row__table_id=table.id))
        assert assignment.owner_id == place.location_id
        before = request("active place detail", f"{place.location_id}/")
        assert before.status == 200 and json.loads(before.body)["site_code"] == "remote-office", before.retained()
        before_list = request("active place directory before archive", "?limit=100")
        assert before_list.status == 200, before_list.retained()
        [listed] = [row for row in json.loads(before_list.body)["objects"] if row["location_id"] == place.location_id]
        assert listed["last_modified"]
        assert {key: listed[key] for key in ("location_id", "site_code", "last_modified")} == {
            key: json.loads(before.body)[key] for key in ("location_id", "site_code", "last_modified")
        }
        rows = selected()
        assert rows == [(assignment.row_id.hex, "N", "assigned", "remote-office")]
        with state.operation("archive place", b"dormant place owner"):
            place.archive()
        archived = request("archived place detail", f"{place.location_id}/")
        assert archived.status == 404, archived.retained()
        directory = request("active place list", "?limit=100")
        assert directory.status == 200, directory.retained()
        assert all(row["location_id"] != place.location_id for row in json.loads(directory.body)["objects"])
        assert selected() == rows
        assert load_owner_ids({"group": [], "user": [], "location": ["remote-office"]}, state.domain)["location"] == {}
        republish_linked_form(
            author, replace(shared_table_journey.BASE, configuration=configuration), app_id,
            0, 0, "/data/note", "archived-place-assignment",
            capture_source=lambda value: write_evidence("archived-place-same-app-source", value),
        )
        assert selected() == rows
        with state.operation("reactivate place", b"original place identity"):
            place.unarchive()
            def create_worker(username):
                return CommCareUser.create(
                    state.domain, normalize_username(username, state.domain),
                    "proof-worker-password", None, USER_CHANGE_VIA_API,
                )
            permitted = create_worker("remote-collector")
            permitted.set_location(place)
            other = create_worker("unassigned-collector")
        after = request("reactivated place detail", f"{place.location_id}/")
        assert after.status == 200 and json.loads(after.body)["site_code"] == "remote-office", after.retained()
        after_list = request("active place directory after reactivation", "?limit=100")
        assert after_list.status == 200, after_list.retained()
        [reactivated] = [row for row in json.loads(after_list.body)["objects"] if row["location_id"] == place.location_id]
        assert reactivated["last_modified"]
        assert {key: reactivated[key] for key in ("location_id", "site_code", "last_modified")} == {
            key: json.loads(after.body)[key] for key in ("location_id", "site_code", "last_modified")
        }
        [remaining] = list(LookupTableRowOwner.objects.filter(row__table_id=table.id))
        assert (remaining.row_id, remaining.owner_id) == (assignment.row_id, assignment.owner_id)
        restores = {}
        for worker, expected in [(permitted, ["assigned"]), (other, [])]:
            [fixture] = [
                fixture for fixture in casedata.served_fixtures(state, worker.user_id, username=worker.raw_username)
                if f'item-list:{tag}'.encode() in fixture
            ]
            restores[worker.raw_username] = etree.fromstring(fixture).xpath(f"./{tag}_list/{tag}/code/text()")
            assert restores[worker.raw_username] == expected
        write_evidence("archived-place-lookup-assignment", {"rows": rows, "owner": assignment.owner_id,
            "archivedDetail": archived.retained(), "placeAfterReactivation": after.retained(), "restores": restores,
            "activeDirectoryEntryBeforeArchive": listed, "activeDirectoryEntryAfterReactivation": reactivated})
