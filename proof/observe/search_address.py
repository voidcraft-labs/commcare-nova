"""Stock HQ setup and wire checks shared by the address-default witnesses."""

from contextlib import contextmanager
from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

from lxml import etree

from proof.hq import operations
from proof.observe import casedata


def enable_address_search(config):
    return replace(
        config, privileges=config.privileges | {"CLOUDCARE", "GEOCODER"},
        flags=config.flags | {"CASE_SEARCH_ADVANCED"},
    )


def save_address_default(project, change):
    """Use the matrix's exact non-excluded prompt, with no attached receiver."""
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty

    app = operations.held_app(project.unit, project.app_id)
    menu = app.modules[0]
    assert change["pointer"] == "/modules/0/search_config/properties/1"
    assert menu.search_config.properties[1].name == "village"
    menu.search_config.properties[1] = CaseSearchProperty.wrap(dict(change["value"]))
    app.cloudcare_enabled = True
    app.save()
    return menu.unique_id


def address_default_database(document):
    database = casedata.document_case_database(document)
    original = next(case for case in database.cases if case.case_type == "client")
    properties = dict(original.properties)
    properties.update(client_name="Amina", last_visit="2025-12-01")
    return replace(database, cases=(replace(original, name="Amina", properties=tuple(properties.items())),))


def built_address_default(archive, expected_default):
    with ZipFile(BytesIO(archive)) as zipped:
        suite = etree.fromstring(zipped.read("suite.xml"))
    prompts = suite.xpath(".//query/prompt[@key='village'][@input='address']")
    assert prompts, "HQ emitted no address picker for the saved Village field"
    held = {(prompt.getparent().get("storage-instance"), prompt.get("default"), prompt.get("exclude")) for prompt in prompts}
    (storage, default, exclude), = held
    assert default == expected_default and exclude is None, held
    assert storage
    return {"storage": storage, "default": default, "exclude": exclude}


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


def save_search_prompts(project, change):
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty

    app = operations.held_app(project.unit, project.app_id)
    source = app.to_json()
    change(source)
    menu = app.modules[0]
    menu.search_config.properties = [CaseSearchProperty.wrap(f) for f in source["modules"][0]["search_config"]["properties"]]
    app.cloudcare_enabled = source["cloudcare_enabled"]
    app.save()
    return menu.unique_id


def set_district_choices(project, pairs):
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow

    with project.unit.operation("address-choice-keys", repr(pairs).encode()):
        table = LookupTable.objects.get(domain=project.unit.domain, tag="districts")
        rows = LookupTableRow.objects.filter(domain=project.unit.domain, table=table).order_by("sort_key", "id")
        for row, (code, label) in zip(rows, pairs, strict=True):
            row.fields["id"] = [Field(value=code, properties={})]
            row.fields["name"] = [Field(value=label, properties={})]
            row.save()
