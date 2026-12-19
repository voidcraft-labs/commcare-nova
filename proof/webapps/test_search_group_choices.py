"""HQ keeps its selected table while Nova filters the groups a worker can choose."""

from urllib.parse import parse_qs, urlsplit

import pytest

from proof.android import observe
from proof.checks import parity
from proof.editors import pages
from proof.formplayer.hq import serve
from proof.hq import operations
from proof.matrix.registry import load_variants
from proof.matrix.search_worker_pattern import exercise_saved_search
from proof.observe import casedata
from proof.observe.record import Blobs
from proof.webapps import steps
from proof.webapps.session import Session


FIRST = casedata.USER_ID
SECOND = "another-worker-id"


def _groups(unit):
    from corehq.apps.groups.models import Group

    # Both Couch's ID order and insertion order disagree with ascending label order.
    # UserGroupsFixtureProvider.get_group_fixture restores only case-sharing memberships.
    with unit.committing():
        for key, name, users, sharing in (
            ("baykey", "Birch", [SECOND], True),
            ("junikey", "Willow", [FIRST], True),
            ("pinekey", "Harbor", [FIRST, SECOND], True),
            ("zedkey", "Amber", [FIRST], True),
            ("otherkey", "Reporting only", [FIRST, SECOND], False),
        ):
            group = Group(domain=unit.domain, name=name, users=users, case_sharing=sharing)
            unit.couch.seed({**group.to_json(), "_id": key})


def _clients(worker):
    # Matching a label, a row of the editor table or a different group finds another client.
    stamp = "2025-01-01T08:00:00.000Z"
    cases = tuple(
        casedata.CaseRecord(
            f"client-{district}", "client", f"Client {district}", worker, stamp, stamp, None,
            (("district", district), ("last_visit", "2025-01-01")),
        )
        for district in ("zedkey", "pinekey", "junikey", "baykey", "Amber", "Harbor", "Birch", "d1")
    )
    return casedata.CaseDatabase(worker, casedata.USERNAME if worker == FIRST else "another-worker", (), cases)


def _edit_paths(author, app_id, menu_id, before, after):
    """Read the selected table and edit its paths in the Case List page's own Search controls."""
    unit = author.state
    path, save_path = pages._urls(unit, pages.CASE_SEARCH, app_id, menu_id)
    pages.editor_build()
    editor = pages._steps(pages.CASE_SEARCH, path, save_path)
    answers = pages.HQAnswers(unit, unit)
    author.driver.run([
        *editor[:3],
        {"arg": {"before": before, "after": after}, "eval": """({before, after}) => {
            const row = [...document.querySelectorAll('tbody[data-bind^="foreach: search_properties"] tr')]
                .find(tr => tr.querySelector('input[data-bind="value: name"]')?.value === "district");
            const table = row.querySelector('select[data-bind*="itemset.lookupTableNodeset"]');
            if (table.value !== before.instance_id) throw Error("The editor lost its table");
            for (const key of ["nodeset", "label", "value", "sort"]) {
                const field = row.querySelector('input[data-bind^="value: itemset.' + key + '"]');
                if (field.value !== before[key]) throw Error("The editor lost " + key);
                if (field.value === after[key]) continue;
                field.value = after[key];
                field.dispatchEvent(new Event("change", {bubbles: true}));
            }
        }"""},
        *editor[3:],
    ], answer=answers, deadline=120)
    answers.check()
    [save] = [exchange for exchange in answers.exchanges if exchange.method == "POST" and exchange.path == save_path]
    assert save.status == 200, save
    [stored] = operations.held_app(unit, app_id).modules[0].search_config.properties
    assert stored.itemset.to_json() == after


def _web_choices(release, driver, expected, stage, evidence):
    opening = [
        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
        *steps.arrive(any_screen=True),
    ]
    chosen = expected[0][0]
    run = Session(release, driver).run([
        *opening,
        {"eval": """() => [...document.querySelectorAll("#query-properties select.query-field option")]
            .filter(option => option.value).map(option => [option.value, option.textContent.trim()])"""},
        *steps.type_prompt(0, chosen), *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN,
    ])
    observations = {
        "options": run.value(len(opening)), "errors": run.page_errors, "dialogs": run.dialogs,
        "requests": [request.params for request in release.hq.searches], "screens": run.screens,
    }
    evidence(f"group-choices-{stage}", observations)
    assert not run.page_errors and not run.dialogs, observations
    assert observations["options"] == expected, observations
    answers = (exchange.json() for exchange in run.answered("navigate_menu"))
    first = next(answer for answer in answers if answer.get("type") == "query")
    [prompt] = first["displays"]
    assert prompt["id"] == "district"
    assert prompt["itemsetChoicesKey"] == [key for key, _ in expected]
    assert prompt["itemsetChoices"] == [name for _, name in expected]
    [request] = release.hq.searches
    assert request.values("district") == (chosen,), request.params
    assert [row["id"] for row in run.screens[-1]["list"]["rows"]] == [f"row-client-{chosen}"], observations


def _android_choices(release, expected, stage, evidence):
    command = "search_command.m0"
    key, label = expected[0]
    blobs = Blobs()
    record = observe.app(release, blobs, label=f"group-choices-{stage}", archive=observe.release_archive(release),
                         commands=[command], search_answers={"results": {"district": label}})
    answer = blobs.get_json(record["answer"])
    exchanges = blobs.get_json(record["hq"])
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    walk = answer["walks"][command]
    completed = answer["completedSearches"]
    evidence(f"group-choices-{stage}", {"walk": walk, "requests": exchanges, "completed": completed})
    assert not walk.get("raised"), walk
    [query] = [step["query"] for step in walk["steps"] if "query" in step]
    assert query["items"]["district"] == [""] + [name for _, name in expected], query
    typed = query["typed"]
    assert typed["given"]["district"] == label, typed
    assert query["RemoteQuerySessionManager.getUserQueryValues"] == {"district": key}, query
    # The probe and the walk each press Search. Each must send its own request.
    for press in (typed, query):
        assert press["RemoteQuerySessionManager.getRawQueryParams"]["district"] == [key], press
        sent = exchanges[press["hqAnsweredBeforePress"]:press["hqAnsweredAfterPress"]]
        [request] = [item for item in sent if "/phone/search/" in item["url"]]
        assert request["status"] == 200, request
        assert parse_qs(urlsplit(request["url"]).query, keep_blank_values=True)["district"] == [key], request
    assert completed == [{
        "query": "results", "submitted": {"district": key},
        "sources": {"results": True, "search-input:results": False},
    }], completed
    [results] = [step["list"] for step in walk["steps"] if "list" in step]
    assert results["order"] == [f"client-{key}"], results


@pytest.mark.parametrize("wildcard", [False, True], ids=["named", "wildcard"])
@pytest.mark.parametrize("reader", [
    pytest.param("webapps", marks=pytest.mark.reader("webapps")),
    pytest.param("android", marks=pytest.mark.reader("android")),
])
def test_search_uses_the_signed_workers_groups_after_a_filter_edit(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, reader, wildcard,
):
    document = webapps_documents["hq-search"]
    variants = {row.id: row for row in load_variants() if row.base == document.id}
    itemset = variants["hq-search/worker-group-choices-with-an-editor-table"].change["value"]
    missing_source = variants["hq-search/choices-from-the-worker-groups"].change["value"]["itemset"]
    if wildcard:
        # The restore's <groups> element contains only case-sharing groups.
        # Preserve the editor's wildcard spelling through both publishes.
        itemset = {**itemset, "nodeset": "instance('groups')/groups/*"}
        missing_source = {**missing_source, "nodeset": itemset["nodeset"]}
    source_rows = {"kind": "worker-groups", "where": []}
    if wildcard:
        source_rows["anyChildRow"] = True
    filtered = dict(itemset, nodeset=itemset["nodeset"] + "[@id != 'zedkey']")
    group_id = {"kind": "term", "term": {"kind": "worker-group-field", "field": "id"}}
    where = [{
        "kind": "neq",
        "left": group_id,
        "right": {"kind": "term", "term": {"kind": "literal", "value": "zedkey"}},
    }]

    def configure(author, app_id):
        with author.step("group-choices:district"):
            app = operations.held_app(author.state, app_id)
            menu = app.modules[0]
            search = menu.search_config
            [field] = [prompt for prompt in search.properties if prompt.name == "district"]
            # Only the editor's actual selection distinguishes these two itemsets.
            assert field.itemset.instance_id == "item-list:districts"
            assert "districts" in operations.served_lookup_tables(author.state)
            assert itemset == {**missing_source, "instance_id": field.itemset.instance_id}
            selected = field.itemset.to_json()
            search.properties = [field]
            search.default_properties = []
            app.save()
        _edit_paths(author, app_id, menu.unique_id, selected, itemset)

    def run(project, stage, worker, expected):
        label = f"{stage}-{worker}"
        with serve(
            project.unit, None, project.app_id, runner=formplayer_runner, database=_clients(worker), label=label,
        ) as release:
            [prompt] = release.doc["modules"][0]["search_config"]["properties"]
            assert prompt["itemset"] == (filtered if stage == "edited" else itemset)
            _groups(project.unit)
            if reader == "webapps":
                _web_choices(release, editor_driver, expected, label, evidence)
            else:
                _android_choices(release, expected, label, evidence)

    prompts = {}

    def inspect(project, stage, menu, read, adopted):
        [stored] = menu.search_config.properties
        assert stored.itemset.to_json() == (filtered if stage == "edited" else itemset)
        # The table declaration and all four expressions must be held at
        # this prompt, even if a different itemset has the same schema keys.
        root = "/modules/0/search_config/properties/0/itemset"
        assert sorted(
            (record.where, record.key, record.standing) for record in parity.records_of(read["claims"])
            if record.artifact == "app.json" and record.entry == "case-search/queried-search-choice-rows"
        ) == sorted(
            (f"{root}/{key}", f"schema:Itemset.{key}", "held")
            for key in ("instance_id", "nodeset", "label", "value", "sort")
        ), stage
        fresh = read["held"][0]["found"]
        [imported] = fresh["modules"][fresh["moduleOrder"][0]]["caseListConfig"]["searchInputs"]
        doc = adopted["doc"]
        module = doc["moduleOrder"][0]
        [prompt] = doc["modules"][module]["caseListConfig"]["searchInputs"]
        assert prompt["name"] == "district"
        options = prompt["options"]
        assert options["kind"] == "query" and options["tableId"]
        [districts] = [table for table in adopted["lookup"]["definitions"] if table["tag"] == "districts"]
        assert options["tableId"] == districts["id"]
        imported_table = imported["options"]["tableId"]
        if stage != "source":
            assert imported["uuid"] != prompt["uuid"]
            assert imported_table and imported_table != options["tableId"]
        # Compare each independent import under the original app's identities.
        prompts[stage] = {
            **imported, "uuid": prompt["uuid"], "options": {**imported["options"], "tableId": options["tableId"]},
        }
        assert prompts[stage] == prompt, stage
        assert options["rows"] == {**source_rows, "where": where if stage == "edited" else []}
        assert options["rowLabel"] == options["rowSort"] == {
            "kind": "term", "term": {"kind": "worker-group-field", "field": "name"},
        }
        assert options["rowValue"] == group_id
        if stage == "edited":
            run(project, stage, FIRST, [["pinekey", "Harbor"], ["junikey", "Willow"]])
            run(project, stage, SECOND, [["baykey", "Birch"], ["pinekey", "Harbor"]])
        else:
            run(project, stage, FIRST, [["zedkey", "Amber"], ["pinekey", "Harbor"], ["junikey", "Willow"]])
        if stage == "published":
            content = {key: value for key, value in prompt.items() if key != "uuid"}
            rows = {**options["rows"], "where": where}
            return {"kind": "updateSearchInput", "moduleUuid": module, "uuid": prompt["uuid"],
                    "searchInput": {**content, "options": {**options, "rows": rows}}}

    exercise_saved_search(document, editor_driver, "group-choices", configure, inspect, menu_index=0)
    before = prompts["source"]
    assert prompts["published"] == before
    assert prompts["edited"] == {
        **before, "options": {**before["options"], "rows": {**source_rows, "where": where}},
    }
