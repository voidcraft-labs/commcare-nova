"""A worker's household answer reaches the member Search after both publishes."""

from copy import deepcopy
from dataclasses import replace

import pytest

from proof.checks.xpath_tree import same
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import retain
from proof.matrix.authoring import Authoring
from proof.matrix.parent_search_answers import MESSAGE, WRONG, configure, records, save, settings
from proof.matrix.registry import Declaration
from proof.matrix.search_worker_pattern import matched_search_read
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session


pytestmark = pytest.mark.reader("webapps")


def _prompt(doc, expected):
    child, family = doc["moduleOrder"]
    member = doc["modules"][child]["caseListConfig"]
    [earlier] = doc["modules"][family]["caseListConfig"]["searchInputs"]
    prompt, choice = member["searchInputs"]
    assert choice["kind"] == "advanced" and choice["name"] == "household"
    assert choice["options"]["kind"] == "query" and choice["options"]["tableId"]
    assert prompt["name"] == earlier["name"] == "first_name"
    parent_answer = {"kind": "term", "term": {"kind": "input", "supplier": family, "searchInputUuid": earlier["uuid"]}}
    # The excluded choice can carry the request predicate (rows.ts::classifySearchRows).
    # Both that condition and the choices themselves read the earlier answer.
    assert choice["options"]["rows"] == parent_answer
    query = choice["predicate"]
    assert query["kind"] == "if" and query["cond"] == prompt["required"]["when"], query
    assert query["cond"]["kind"] == "eq" and query["cond"]["left"] == parent_answer
    assert query["cond"]["right"]["term"]["value"] == "North"
    assert (query["then"]["kind"], query["else"]["kind"]) == ("neq", "eq")
    rule = prompt["validation"]["rule"]
    assert rule["kind"] == "eq" and rule["left"]["fn"] == "join", rule
    separator, parent, current = rule["left"]["args"]
    assert separator["term"]["value"] == " " and parent == parent_answer, rule
    assert current["term"] == {"kind": "input", "relativeToAnswer": True, "searchInputUuid": prompt["uuid"]}, rule
    assert rule["right"]["term"]["value"] == f"North {expected}", rule
    return prompt


def _visit(project, runner, driver, database, stage, expected, evidence):
    with project.released(runner, database=database, label=stage) as release:
        run = Session(release, driver).run([
            *steps.open_app("Inline"), *steps.choose("Followup"),
            *steps.type_prompt(0, "North"), *steps.run_search(), steps.SCREEN,
            *steps.click(f"#menu-region [id='row-{database.cases[0].case_id}']"),
            *steps.click(steps.CONTINUE, visible=True, within=steps.WITHIN_MS),
            *steps.run_search(), steps.SCREEN,
            *steps.type_prompt(0, "East" if expected == "West" else "West"), *steps.run_search(), steps.SCREEN,
            *steps.type_prompt(0, expected), *steps.run_search(), steps.SCREEN,
        ], name=stage)
        evidence(f"{stage}-worker", {"screens": run.screens, "requests": [r.params for r in release.hq.searches]})
        assert not run.page_errors and not run.dialogs, run.screens
        parents, blank, rejected, selected = run.screens
        queries = [exchange.json() for exchange in run.answered("navigate_menu")]
        child = next(q for q in queries if q.get("type") == "query" and len(q["displays"]) == 2)
        [picker] = [p for p in child["displays"] if p["id"] == "household"]
        assert picker["itemsetChoicesKey"] == ["North"] and picker["itemsetChoices"] == ["first_name"], picker
        assert [row["id"] for row in parents["list"]["rows"]] == [f"row-{database.cases[0].case_id}"]
        assert blank["query"]["prompts"][0]["error"] == MESSAGE, blank
        assert rejected["query"]["prompts"][0]["error"] == WRONG, rejected
        assert [row["id"] for row in selected["list"]["rows"]] == [f"row-{expected.lower()}"], selected
        members = [r for r in release.hq.searches if r.values("case_type") == ("patient",)]
        assert members and all(
            any(same(part, "first_name != 'absent'") for part in r.values("_xpath_query")) for r in members
        ), [r.params for r in members]


def test_saved_parent_answers_control_the_child_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq import privileges
    from proof.matrix.bases.search import BASE

    document = webapps_documents["search-named-parent"]
    database = records(document)
    with webapps_hq.project(document, configure=settings) as project:
        configure(project, "all")
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, editor_driver, unit.operation)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            credential = operations.seed_api_user(unit, "family@example.invalid", edit_locations=True, mobile_access=True)
        base = replace(BASE, id=document.id, declaration=Declaration(runs_only_on="web-apps"))
        target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
        adopted = None
        for stage, expected in (("source", "West"), ("published", "West"), ("edited", "East")):
            identities = save(project, editor_driver, "all", stage)
            if stage == "source":
                original = identities
            assert identities == original
            _visit(project, formplayer_runner, editor_driver, database, stage, expected, evidence)
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, data, media, base, claims="full")
            source["appId"] = f"family-{stage}"
            [fresh] = retain.run_bundle([{
                "id": f"family-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert fresh["kind"] == "read", fresh.get("findings", fresh)
            assert fresh["declaration"] == source["declaration"]
            assert set(fresh["firstPublish"]) == {row["id"] for row in fresh["firstPublishPlaces"]}
            evidence(f"{stage}-review", {"places": fresh["firstPublishPlaces"], "doc": fresh["held"][0]["found"]})
            guards = {path for row in fresh["firstPublishPlaces"] if row["id"] == "empty-rows-guard"
                      for path in row["places"]}
            assert guards == ({
                "/menu/0/search_config/default_properties",
                "/menu/0/search_config/properties/0/required/test",
                "/menu/0/search_config/properties/0/validations/0/test",
            } if stage == "source" else set()), (stage, guards)
            _prompt(fresh["held"][0]["found"], expected)
            if adopted is None:
                outgoing = fresh
            else:
                assert fresh["document"]["doc"]["moduleOrder"] != adopted["doc"]["moduleOrder"]
                prompt = deepcopy(_prompt(adopted["doc"], expected))
                if stage == "edited":
                    matched_search_read("family-edited-matched", source, adopted)
                    return
                prompt["validation"]["rule"]["right"]["term"]["value"] = "North East"
                edit = {"kind": "updateSearchInput", "moduleUuid": adopted["doc"]["moduleOrder"][0],
                        "uuid": prompt.pop("uuid"), "searchInput": prompt}
                outgoing = matched_search_read("family-published-matched", source, adopted,
                                               publish={**target, "mutations": [edit]})
            adopted = outgoing["document"]
            payload = outgoing["application"]
            with author.step(f"publish-family-{stage}"):
                reply = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id=app_id))
            assert reply.status == 200 and reply.response["success"] and reply.response["app_id"] == app_id, reply
