"""Native directory and restore facts used to distinguish lookup audiences."""

import json

from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.seams import api_rate_limits
from proof.hq.test_lookup_json_publish import CONFIGURATION


def test_mobile_lookup_directory_lists_active_workers_by_identity_and_primary_place(hq):
    from corehq.apps.users.models import CommCareUser
    from corehq.apps.users.util import normalize_username
    from corehq.const import USER_CHANGE_VIA_API

    with hq_check(CONFIGURATION) as (state, _), hq_redis.shared(None), state.committing(), api_rate_limits(state):
        with state.operation("lookup-audience-users", b""):
            publisher = operations.seed_api_user(
                state, "audience-editor@example.org", edit_commcare_users=True,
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
