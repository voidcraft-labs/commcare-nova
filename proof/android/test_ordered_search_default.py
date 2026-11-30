"""The installed worker keeps the computed starting text in a manual Search."""

from urllib.parse import parse_qs, urlsplit

import pytest

from proof.android import observe
from proof.matrix.search_ordered_default import (
    COERCED,
    LITERAL,
    USERNAME,
    NUMERIC_ORDER,
    NONNUMERIC_ORDER,
    ordered_default_database,
    ordered_default_variant,
    query_scope,
    save_ordered_default,
)
from proof.observe import services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq

pytestmark = pytest.mark.reader("android")


def test_installed_search_uses_the_retained_ordered_default(android_documents, hq, android_walk_evidence):
    document = android_documents["hq-search"]
    variant = ordered_default_variant()
    choices = (
        ("literal", LITERAL, "south"),
        ("retained", variant.change["value"]["default_value"], "south"),
        ("worker-id", ordered_default_variant("userid").change["value"]["default_value"], "south"),
        ("device-id", ordered_default_variant("deviceid").change["value"]["default_value"], "south"),
        ("number-conversion", COERCED, "south"),
        ("numeric-order", NUMERIC_ORDER, "north"),
        ("nonnumeric-order", NONNUMERIC_ORDER, "south"),
        ("context-value", USERNAME, "proof-worker"),
    )
    command = "search_command.m0"
    observations = {}
    for label, expression, expected in choices:
        with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
            save_ordered_default(project, variant, expression)
            with project.released(
                services.formplayer(), database=ordered_default_database(document), label=label,
            ) as release:
                archive = observe.release_archive(release)
                scope = query_scope(archive, expression)
                storage, = {item["instance"] for item in scope}
                assert storage, scope
                blobs = Blobs()
                recorded = observe.app(
                    release, blobs, label=f"ordered-search-{label}", archive=archive,
                    commands=[command], views=True, search_answers={storage: {"client_name": "Amina"}},
                )
                answer = blobs.get_json(recorded["answer"])
                exchanges = blobs.get_json(recorded["hq"])
        assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
        walk = answer["walks"][command]
        (query,) = [step["query"] for step in walk["steps"] if "query" in step]
        searched = [
            {"status": exchange["status"], "params": parse_qs(urlsplit(exchange["url"]).query)}
            for exchange in exchanges if "/phone/search/" in exchange["url"]
        ]
        observations[label] = {"expected": expected, "scope": scope, "query": query, "searched": searched}

    android_walk_evidence(observations)
    for label, observed in observations.items():
        expected = observed["expected"]
        assert observed["query"]["RemoteQuerySessionManager.getRawQueryParams"]["village"] == [expected], (label, observed)
        # The installed walker independently exercises the generic quote and
        # text controls. This request is the explicit search over our fixture.
        search, = (
            request for request in observed["searched"]
            if "case_name = 'Amina'" in request["params"].get("_xpath_query", [])
        )
        assert search["status"] == 200 and search["params"]["village"] == [expected], (label, observed)


@pytest.mark.parametrize("exclude", [False, True], ids=["sent", "local-to-search"])
def test_installed_worker_can_replace_the_hidden_blank_search_default(android_documents, hq, android_walk_evidence, exclude):
    from proof.hq import operations

    document = android_documents["hq-search"]
    command = "search_command.m0"
    expression = "'#,#north'"
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        village = next(prompt for prompt in app.modules[0].search_config.properties if prompt.name == "village")
        village.default_value = expression
        village.hidden = village.allow_blank_value = True
        village.exclude = exclude
        app.save()
        with project.released(services.formplayer(), database=ordered_default_database(document)) as release:
            archive = observe.release_archive(release)
            storage, = {prompt["instance"] for prompt in query_scope(archive, expression)}
            blobs = Blobs()
            record = observe.app(
                release, blobs, label="hidden-search-entered", archive=archive, commands=[command], views=True,
                search_answers={storage: {"client_name": "Amina", "village": "south"}},
            )
            answer = blobs.get_json(record["answer"])
            exchanges = blobs.get_json(record["hq"])
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    query, = [step["query"] for step in answer["walks"][command]["steps"] if "query" in step]
    requests = [{"status": item["status"], "params": parse_qs(urlsplit(item["url"]).query, keep_blank_values=True)}
                for item in exchanges if "/phone/search/" in item["url"]]
    android_walk_evidence({"prompts": query["prompts"], "worker": query, "requests": requests})
    assert query["RemoteQuerySessionManager.getUserQueryValues"]["village"] == "south", query
    expected = None if exclude else ["south"]
    assert query["RemoteQuerySessionManager.getRawQueryParams"].get("village") == expected, query
    request, = [entry for entry in requests if "case_name = 'Amina'" in entry["params"].get("_xpath_query", [])]
    assert request["status"] == 200 and request["params"].get("village") == expected, request
