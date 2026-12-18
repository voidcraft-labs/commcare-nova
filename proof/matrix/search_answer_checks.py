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
from proof.matrix.search_worker_pattern import matched_search_read, prepare_client_search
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
REQUIRED_MESSAGE = "Enter a village for this code"
# The position belongs to the name step on the first restored client.
# With no code there is no position zero. One code selects the name.
NAME_POSITION = (
    "count(instance('casedb')/casedb/case[@case_type = 'client'][1]"
    f"/case_name[count({CODE})]) > 0"
)


def checked_database(document):
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    active = (("standing", "active"), ("district", "d1"), ("village", "north"))
    return replace(seed, cases=(
        replace(client, case_id="no-code", name="Missing code", properties=active, indices=()),
        replace(client, case_id="with-code", name="Recorded code", properties=(*active, ("client_code", "A'1")), indices=()),
    ))


def save_failing_start(project):
    """Exercise validation before either client has received a widget edit."""
    from proof.matrix.bases.search import RECUT_ROW, field, save_search

    author = Authoring(project.unit, {}, project.document.id, operation=project.unit.operation)
    _pages.turn_web_apps_on(author, project.app_id)
    save_search(
        author, project.app_id, 1, auto_launch=True, rows=[RECUT_ROW],
        fields=[
            field("village", "Village", default_value="'north'",
                  validation_test=CHECKS["village"][0], validation_text=COUNT_MESSAGE),
            field("client_code", "Client code", allow_blank_value=True),
        ],
    )


def built_checks(archive):
    """Read the actual validation and its English locale from the worker's build."""
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
        strings = parse_app_strings(files.read("en/app_strings.txt"))
    queries = suite.xpath(".//remote-request[command/@id=$command]//query", command=COMMAND)
    assert queries
    for query in queries:
        assert query.get("storage-instance") == "results"
        [required] = query.xpath("prompt[@key='village']/required")
        assert required.get("test") == NAME_POSITION
        [message_key] = required.xpath("text/locale/@id")
        assert strings[message_key] == REQUIRED_MESSAGE
        for name, (test, message) in CHECKS.items():
            [check] = query.xpath("prompt[@key=$name]/validation", name=name)
            assert check.get("test") == test
            [key] = check.xpath("text/locale/@id")
            assert strings[key] == message
    return etree.tostring(queries[0], encoding="unicode")


def exercise_search_checks(
    project, editor_driver, worker, *, configure_visits=None, before_read=None, check_read=None, property_filter=False,
):
    from proof.hq.conftest import nova_shaped_upload

    unit, app_id = project.unit, project.app_id
    base = registry.base(project.document.id)
    author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
    if property_filter:
        prepare_client_search(author, app_id, "answer-checks")
    else:
        _pages.turn_web_apps_on(author, app_id)
    _pages.save_case_actions(author, app_id, 1, 0, updates={"check_note": "/data/check_note"})
    checks_of_search_answers(
        author, app_id,
        village_requirement={"required_test": NAME_POSITION, "required_text": REQUIRED_MESSAGE} if property_filter else None,
    )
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
        if property_filter:
            required = village["required"]
            assert (required["test"], required["text"]["en"]) == (NAME_POSITION, REQUIRED_MESSAGE)
        for prompt in (village, code):
            [check] = prompt["validations"]
            assert (check["test"], check["text"]["en"]) == CHECKS[prompt["name"]]

    def save(label):
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        if configure_visits:
            visits = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(2))
            assert visits.save and visits.save.status == 200 and not visits.refused, visits
        if before_read:
            before_read()
        assert identities() == original
        verify(operations.held_app(unit, app_id).get_module(1).search_config.to_json(), label)

    original_label = "Client code"
    save(original_label)
    worker("source", original_label)
    with saved_receiver_source(project) as (author, credential, source):
        target = {"appId": app_id, "domain": project.domain, "keepDocument": True}

        def review(stage, source):
            if property_filter:
                source["declaration"] = {"runsOnlyOn": None, "splitDatetime": False}
            # This is the first-publish review a new builder would receive.
            # The existing builder's later edit uses the matched document.
            [fresh] = retain.run_bundle([{
                "id": f"{stage}-answer-checks", "mode": "first-read", "input": source, "emitApplication": target,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert fresh["kind"] == "read", fresh.get("findings", fresh)
            assert fresh["document"]["doc"] == {
                key: value for key, value in fresh["held"][0]["found"].items() if key != "fieldParent"
            }
            assert not any(place.startswith("/menu/1/search_config/properties/")
                           for change in fresh["firstPublishPlaces"] if change["id"] == "search-value-guards"
                           for place in change["places"])
            if property_filter:
                assert fresh["declaration"] == source["declaration"]
                saved = fresh["document"]["doc"]
                assert saved["appSettings"].get("runsOnlyOn") is None
                village, code = saved["modules"][saved["moduleOrder"][1]]["caseListConfig"]["searchInputs"]
                names = village["required"]["when"]["left"]["via"]
                assert names["kind"] == "filtered-nodes" and names["of"]["kind"] == "project", names
                [position] = names["where"]
                assert position["kind"] == "count" and position["via"]["term"]["searchInputUuid"] == code["uuid"], names
            if check_read:
                check_read(stage, source, fresh)
            return fresh

        published = review("source", source)
        doc = published["document"]["doc"]
        menu = doc["moduleOrder"][1]
        village, code = doc["modules"][menu]["caseListConfig"]["searchInputs"]
        assert village["validation"]["rule"]["left"]["via"]["term"]["searchInputUuid"] == code["uuid"]
        assert [village["validation"]["message"], code["validation"]["message"]] == [COUNT_MESSAGE, QUOTE_MESSAGE]

        edited_label = "Code from the register"
        content = {key: value for key, value in code.items() if key != "uuid"}
        mutation = {"kind": "updateSearchInput", "moduleUuid": menu, "uuid": code["uuid"],
                    "searchInput": {**content, "label": edited_label}}
        for stage, label in (("published", original_label), ("edited", edited_label)):
            adopted = published["document"]
            application = published["application"]
            verify(application["modules"][1]["search_config"], label)
            with author.step(f"publish-answer-checks:{stage}"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            assert uploaded.response["app_id"] == app_id, uploaded
            save(label)
            answers = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, data, media, base, claims="full")
            source["appId"] = f"{base.id}-answer-checks-{stage}"
            fresh = review(stage, source)["document"]["doc"]
            assert fresh["appId"] == source["appId"] != adopted["doc"]["appId"]
            assert fresh["moduleOrder"][1] != menu
            published = matched_search_read(
                f"{stage}-answer-checks-matched", source, adopted,
                publish={**target, "mutations": [mutation]} if stage == "published" else None,
            )
            if check_read:
                check_read(stage, source, published)
            if stage == "published":
                edited = published["document"]["doc"]["modules"][menu]["caseListConfig"]["searchInputs"]
                assert edited == [village, {**code, "label": edited_label}]
            worker(stage, label)
