"""Round-trip the HQ Search editor save through Nova’s reader and publisher."""

from contextlib import contextmanager

from proof.hq import operations


@contextmanager
def saved_receiver_source(project):
    """Read the saved Search app, its lookup rows and the API worker's own restore."""
    from corehq import privileges

    from proof.hq import redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix.author import Authoring, READER
    from proof.matrix.registry import BASES
    from proof.matrix.retain import app_reads, project_data_reads, reading_input

    unit, app_id = project.unit, project.app_id
    document = project.document
    base = next(base for base in BASES if base.id == document.id)
    author = Authoring(unit, {document.id: document}, document.id, operation=unit.operation)
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        with author.step("search-receiver:api-user"):
            credential = operations.seed_api_user(unit, READER, mobile_access=True)

        answers = app_reads(author, app_id, credential)
        project_data, media = project_data_reads(author, app_id, credential)
        source_input = reading_input(answers, project_data, media, base, claims="full")
        yield author, credential, source_input


def rebuild_reviewed_receivers(project, expected, *, evidence=None):
    """Read the HQ save through Nova's normal review and send the generated app back."""
    from proof.hq.conftest import nova_shaped_upload
    from proof.matrix.retain import app_reads, run_bundle

    unit, app_id = project.unit, project.app_id
    original = project.document.document
    with saved_receiver_source(project) as (author, credential, source_input):
        if evidence:
            evidence("search-hq-source", source_input)
        (incoming,) = run_bundle([{
            "id": "address-receiver-source",
            "mode": "first-read",
            "input": source_input,
            "expected": original["doc"],
            "reviewChanges": True,
        }])
        assert incoming["kind"] == "read", incoming
        review = incoming["review"]
        assert review["kind"] == "changes", review
        application = review["application"]
        fields = application["modules"][0]["search_config"]["properties"]
        aliases = {field["name"]: field["receiver_expression"] for field in fields if field.get("receiver_expression")}
        assert aliases == expected
        with author.step("search-receiver:publish"):
            result = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert result.status == 200, result.response

        target = {**original, "doc": review["target"]}
        answers = app_reads(author, app_id, credential)
        (reread,) = run_bundle([{
            "id": "published-address-receiver",
            "mode": "read-back",
            "input": {
                "appId": target["doc"]["appId"], "identity": "match", "claims": "full",
                "document": target, "application": answers["application"].retained(),
                "source": answers["source"].retained(), "currentVersion": answers["currentVersion"].retained(),
            },
            "expected": target["doc"],
        }])
        assert reread["kind"] == "read", reread
        assert reread["differences"] == [], reread["differences"]
        return aliases
