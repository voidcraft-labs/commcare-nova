"""The Case List editor's chosen table and the worker's group choices survive independent edits."""

from urllib.parse import parse_qs, urlsplit

import pytest

from proof.android import observe
from proof.editors import pages
from proof.formplayer.test_restored_case_name_search import _republish_search
from proof.hq import operations
from proof.matrix.registry import load_variants
from proof.observe import casedata
from proof.observe.record import Blobs
from proof.webapps import hq as webapps_hq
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


def _edit_paths(project, driver, before, after):
    """Read the selected table and edit its paths in the Case List page's own Search controls."""
    unit, app_id = project.unit, project.app_id
    path, save_path = pages._urls(unit, pages.CASE_SEARCH, app_id, project.module_id(0))
    pages.editor_build()
    editor = pages._steps(pages.CASE_SEARCH, path, save_path)
    answers = pages.HQAnswers(unit, unit)
    driver.run([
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


def _web_choices(release, driver, title, expected, stage, evidence):
    opening = [
        *steps.open_app("Client search"), *steps.choose(title), *steps.choose("Followup Form"),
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
    blobs = Blobs()
    record = observe.app(release, blobs, label=f"group-choices-{stage}", archive=observe.release_archive(release),
                         commands=[command])
    answer = blobs.get_json(record["answer"])
    exchanges = blobs.get_json(record["hq"])
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    walk = answer["walks"][command]
    evidence(f"group-choices-{stage}", {"walk": walk, "requests": exchanges})
    [query] = [step["query"] for step in walk["steps"] if "typed" in step.get("query", {})]
    assert query["items"]["district"] == [""] + [name for _, name in expected], query
    typed = query["typed"]
    key, label = expected[0]
    assert typed["given"]["district"] == label, typed
    assert typed["RemoteQuerySessionManager.getRawQueryParams"]["district"] == [key], typed
    # The native walk also probes an untouched spinner. Attribute the request to this press.
    sent = exchanges[typed["hqAnsweredBeforePress"]:typed["hqAnsweredAfterPress"]]
    [request] = [item for item in sent if "/phone/search/" in item["url"]]
    assert request["status"] == 200 and parse_qs(urlsplit(request["url"]).query)["district"] == [key], request


@pytest.mark.parametrize("reader", [
    pytest.param("webapps", marks=pytest.mark.reader("webapps")),
    pytest.param("android", marks=pytest.mark.reader("android")),
])
def test_search_uses_the_signed_workers_groups_after_a_filter_edit(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, reader,
):
    document = webapps_documents["hq-search"]
    variants = {row.id: row for row in load_variants() if row.base == document.id}
    itemset = variants["hq-search/worker-group-choices-with-an-editor-table"].change["value"]
    missing_source = variants["hq-search/choices-from-the-worker-groups"].change["value"]["itemset"]
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        app = operations.held_app(unit, app_id)
        menu = app.modules[0]
        search = menu.search_config
        [field] = [prompt for prompt in search.properties if prompt.name == "district"]
        # Only the editor's actual selection distinguishes these two itemsets.
        assert field.itemset.instance_id == "item-list:districts"
        assert "districts" in operations.served_lookup_tables(unit)
        assert itemset == {**missing_source, "instance_id": field.itemset.instance_id}
        selected = field.itemset.to_json()
        search.properties = [field]
        search.default_properties = []
        app.cloudcare_enabled = True
        app.save()
        _edit_paths(project, editor_driver, selected, itemset)
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        title = "Clients by group"
        filtered = dict(itemset, nodeset=itemset["nodeset"] + "[@id != 'zedkey']")

        def run(stage, worker, expected):
            label = f"{stage}-{worker}"
            with project.released(formplayer_runner, database=_clients(worker), label=label) as release:
                [prompt] = release.doc["modules"][0]["search_config"]["properties"]
                assert prompt["itemset"] == (filtered if stage == "edited" else itemset)
                _groups(unit)
                if reader == "webapps":
                    _web_choices(release, editor_driver, "Clients" if stage == "source" else title,
                                 expected, label, evidence)
                else:
                    _android_choices(release, expected, label, evidence)

        original = [["zedkey", "Amber"], ["pinekey", "Harbor"], ["junikey", "Willow"]]

        def edit_filter():
            run("reopened", FIRST, original)
            _edit_paths(project, editor_driver, itemset, filtered)

        run("source", FIRST, original)
        before, after = _republish_search(
            unit, editor_driver, app_id, menu, 0, title, evidence=evidence, review_prompt="district",
            edit_choice_in_hq=edit_filter,
        )
        options = before["options"]
        assert options["kind"] == "query" and options["tableId"]
        assert options["rows"] == {"kind": "worker-groups", "where": []}
        assert options["rowLabel"] == options["rowSort"] == {
            "kind": "term", "term": {"kind": "worker-group-field", "field": "name"},
        }
        assert options["rowValue"] == {"kind": "term", "term": {"kind": "worker-group-field", "field": "id"}}
        where = [{
            "kind": "neq",
            "left": options["rowValue"],
            "right": {"kind": "term", "term": {"kind": "literal", "value": "zedkey"}},
        }]
        assert after == {**before, "options": {**options, "rows": {"kind": "worker-groups", "where": where}}}
        run("edited", FIRST, [["pinekey", "Harbor"], ["junikey", "Willow"]])
        run("edited", SECOND, [["baykey", "Birch"], ["pinekey", "Harbor"]])
