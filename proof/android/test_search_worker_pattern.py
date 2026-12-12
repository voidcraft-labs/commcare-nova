"""Android opens the assigned list and chooses the Search clause on the installed app."""

from urllib.parse import parse_qs

import pytest

from proof.android import observe
from proof.android.hq import DevicePeer
from proof.android.test_case_lists import _first_list
from proof.formplayer.hq import serve
from proof.matrix.search_worker_pattern import LOCAL, MATCHES, check_search, exercise_search
from proof.observe import services
from proof.observe.record import Blobs

pytestmark = pytest.mark.reader("android")


def test_installed_search_follows_the_workers_name_pattern(
    hq, editor_driver, android_documents, android_walk_evidence, monkeypatch,
):
    observations = {}
    original = DevicePeer.http

    def worker(project, stage, database, village):
        label = f"{stage}-{database.username}"
        requests = []

        # Android sends the query in its URL. Retain HQ's actual response
        # before the device applies its own display sort to the returned cases.
        def capture(peer, request):
            response = original(peer, request)
            if "/phone/search/" in request.path:
                status, _, body = response
                requests.append((parse_qs(request.query, keep_blank_values=True), status, body))
            return response

        with monkeypatch.context() as patch, serve(
            project.unit, None, project.app_id, runner=services.formplayer(), database=database, label=label,
        ) as release:
            patch.setattr(DevicePeer, "http", capture)
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=label, archive=observe.release_archive(release), views=True,
                commands=["m1-f0", "search_command.m1"], search_answers={"results": {}},
            )
            answer = blobs.get_json(record["answer"])
        assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
        assert requests, answer
        responses = []
        for params, status, body in requests:
            assert status == 200, (params, status, body[:300])
            responses.append(check_search(params, body, village))
        local = _first_list(answer["walks"]["m1-f0"])
        results = _first_list(answer["walks"]["search_command.m1"])
        observations[label] = {"requests": responses, "local": local, "results": results}
        assert local["order"] == LOCAL, local
        assert results["order"] == MATCHES[village], results
        assert results["chose"] == MATCHES[village][0], results

    exercise_search(android_documents["hq-search"], editor_driver, worker)
    android_walk_evidence(observations)
