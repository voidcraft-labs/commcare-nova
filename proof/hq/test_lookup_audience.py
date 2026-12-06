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
