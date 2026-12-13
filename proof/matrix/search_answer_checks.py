"""The same HQ Search save, first publish and later Nova edit on both clients."""

from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.editors import pages
from proof.hq import operations
from proof.matrix import registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.search_address_publication import saved_receiver_source
from proof.matrix.variants.case_search import checks_of_search_answers
from proof.observe import casedata


COUNT_MESSAGE = "Enter a code or include blank codes"
QUOTE_MESSAGE = "Use one kind of quotation mark"
CODE = "instance('search-input:results')/input/field[@name = 'client_code']"
CHECKS = {
    "village": (f"count({CODE}) > 0", COUNT_MESSAGE),
    "client_code": (f"not(count({CODE}) and contains({CODE}, \"'\") and contains({CODE}, '\"'))", QUOTE_MESSAGE),
}
COMMAND = "search_command.m1"


def checked_database(document):
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    active = (("standing", "active"), ("district", "d1"), ("village", "north"))
    return replace(seed, cases=(
        replace(client, case_id="no-code", name="Missing code", properties=active, indices=()),
        replace(client, case_id="with-code", name="Recorded code", properties=(*active, ("client_code", "A'1")), indices=()),
    ))


def built_checks(archive):
    """Read the actual validation and its English locale from the worker's build."""
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
        strings = parse_app_strings(files.read("en/app_strings.txt"))
    queries = suite.xpath(".//remote-request[command/@id=$command]//query", command=COMMAND)
    assert queries
    for query in queries:
        assert query.get("storage-instance") == "results"
        for name, (test, message) in CHECKS.items():
            [check] = query.xpath("prompt[@key=$name]/validation", name=name)
            assert check.get("test") == test
            [key] = check.xpath("text/locale/@id")
            assert strings[key] == message
    return etree.tostring(queries[0], encoding="unicode")


def exercise_search_checks(project, editor_driver, worker, *, configure_visits=None, check_read=None):
    from proof.hq.conftest import nova_shaped_upload

    unit, app_id = project.unit, project.app_id
    base = registry.base(project.document.id)
    author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
    _pages.turn_web_apps_on(author, app_id)
    _pages.save_case_actions(author, app_id, 1, 0, updates={"check_note": "/data/check_note"})
    checks_of_search_answers(author, app_id)
    if configure_visits:
        configure_visits(author, app_id)
    menu_id = project.module_id(1)

    def identities():
        return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                for menu in operations.held_app(unit, app_id).modules]

    original = identities()

    def verify(config, label):
        village, code = config["properties"]
        assert [village["name"], code["name"]] == ["village", "client_code"]
        assert code["allow_blank_value"] and code["label"]["en"] == label
        for prompt in (village, code):
            [check] = prompt["validations"]
            assert (check["test"], check["text"]["en"]) == CHECKS[prompt["name"]]

    def save(label):
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        if configure_visits:
            visits = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(2))
            assert visits.save and visits.save.status == 200 and not visits.refused, visits
        assert identities() == original
        verify(operations.held_app(unit, app_id).get_module(1).search_config.to_json(), label)

    label = "Client code"
    save(label)
    worker("source", label)
    with saved_receiver_source(project) as (author, credential, source):
        target = {"appId": app_id, "domain": project.domain}
        [first] = retain.run_bundle([{
            "id": "saved-answer-checks", "mode": "first-read", "input": source, "emitApplication": target,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert first["kind"] == "read", first.get("findings")
        doc = {key: value for key, value in first["held"][0]["found"].items() if key not in {"fieldParent", "refIndex"}}
        menu = doc["moduleOrder"][1]
        village, code = doc["modules"][menu]["caseListConfig"]["searchInputs"]
        assert village["validation"]["rule"]["left"]["via"]["term"]["searchInputUuid"] == code["uuid"]
        assert [village["validation"]["message"], code["validation"]["message"]] == [COUNT_MESSAGE, QUOTE_MESSAGE]

        for before, stage in (("source", "published"), ("published", "edited")):
            if stage == "edited":
                label = "Code from the register"
                code["label"] = label
                mutation = {"kind": "updateSearchInput", "moduleUuid": menu, "uuid": code["uuid"],
                            "searchInput": {key: value for key, value in code.items() if key != "uuid"}}
                [published] = retain.run_bundle([{
                    "id": "edit-answer-checks", "mode": "first-read", "input": source,
                    "emitApplication": {**target, "mutations": [mutation]},
                }])
                assert published["kind"] == "read", published.get("findings")
            else:
                published = first
            if check_read:
                check_read(before, source, published)
            application = published["application"]
            verify(application["modules"][1]["search_config"], label)
            assert not any(place.startswith("/menu/1/search_config/properties/")
                           for change in published["firstPublishPlaces"] if change["id"] == "search-value-guards"
                           for place in change["places"])
            with author.step(f"publish-answer-checks:{stage}"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id))
            assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
            save(label)
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, data, media, base, claims="full")
            [reread] = retain.run_bundle([{
                "id": f"read-{stage}-answer-checks", "mode": "read-back", "expected": doc,
                "input": {**source, "identity": "match", "document": {**project.document.document, "doc": doc}},
            }])
            assert reread["kind"] == "read", reread.get("findings")
            assert reread["differences"] == [], reread["differences"]
            if check_read:
                check_read(stage, source, reread)
            worker(stage, label)
