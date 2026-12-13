"""A worker chooses a village clause. HQ intersects it with the active clients filter.

Core's XPathRegexFunc.regex uses find(), so ^a matches amina and misses bea.
The two workers have the same cases. Changing only the pattern must swap their
results without narrowing either worker's ordinary list.
"""

from copy import deepcopy
from dataclasses import replace

from proof.checks.xpath_tree import same
from proof.editors import pages
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.authoring import Authoring
from proof.matrix.bases.case_lists import _column, _sort, save_list
from proof.matrix.bases.search import ACTIVE_FILTER, BASE
from proof.observe import casedata
from proof.observe.search_address import enable_address_search
from proof.observe.sessions import answered_cases
from proof.webapps import hq as webapps_hq

VARIANT = "hq-search/filter-chosen-by-a-pattern-on-the-worker-name"
ORDER = "+priority:numeric"
MATCHES = {"north": ["north-2", "north-10"], "south": ["south-3", "south-11"]}
LOCAL = ["north-2", "south-3", "north-10", "south-11"]


def _workers(document):
    seed = casedata.document_case_database(document)
    sample = next(case for case in seed.cases if case.case_type == "client")
    # Lexical and insertion order both put 10 before 2. Smaller numbers
    # in the wrong district or standing must never enter either list.
    cases = tuple(
        replace(
            sample, case_id=f"{village}-{priority}", name=f"{village}-{priority}", owner_id=seed.user_id, indices=(),
            properties=(("village", village), ("priority", priority), ("standing", standing), ("district", district)),
        )
        for village, priority, standing, district in (
            ("north", "10", "active", "d1"),
            ("north", "2", "active", "d1"),
            ("north", "1", "inactive", "d1"),
            ("north", "0", "active", "d2"),
            ("south", "11", "active", "d1"),
            ("south", "3", "active", "d1"),
            ("south", "1", "inactive", "d1"),
            ("south", "0", "active", "d2"),
        )
    )
    return [replace(seed, cases=cases, username=name) for name in ("amina", "bea")]


def check_search(params, body, village):
    """Keep the raw order of HQ's response, even when a client also sorts its list."""
    assert list(params["case_type"]) == ["client"], params
    assert list(params["commcare_sort"]) == [ORDER], params
    # HQ ANDs the request values. Nova can split the first two tests into
    # their own rows. Only the selected clause may cross the network.
    query = " and ".join(f"({row})" for row in params["_xpath_query"])
    assert same(query, f"{ACTIVE_FILTER} and village = '{village}'"), params
    ids = answered_cases(body)
    assert ids == MATCHES[village], (params, ids)
    return {"params": params, "ids": ids}


def exercise_saved_search(document, driver, name, configure, inspect, *, menu_index=1):
    """Save the HQ Search page on the source, first publish and a real edit of the reopened app."""
    from corehq import privileges
    from corehq.apps.app_manager.models import CaseSearch

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, driver, unit.operation)
        # Retain the Clients registration and Active clients. The full corpus
        # app also has a single-date Search field that requires Web Apps.
        with author.step(f"{name}:both-platforms"):
            app = operations.held_app(unit, app_id)
            app.modules = app.modules[:2]
            for index, menu in enumerate(app.modules):
                if index != menu_index:
                    menu.search_config = CaseSearch()
            app.cloudcare_enabled = True
            app.save()
        configure(author, app_id)

        def identities():
            app = operations.held_app(unit, app_id)
            return [(menu.unique_id, [(f.unique_id, f.xmlns) for f in menu.forms]) for menu in app.modules]

        original = identities()
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step(f"{name}:reader"):
                credential = operations.seed_api_user(unit, "search@example.org", edit_locations=True, mobile_access=True)
        target = {"appId": app_id, "domain": unit.domain}
        for stage in ("source", "published", "edited"):
            saved = pages.fresh_section_save(driver, unit, pages.CASE_SEARCH, app_id, original[menu_index][0])
            assert saved.save and saved.save.status == 200 and not saved.refused, (stage, saved)
            assert identities() == original
            menu = operations.held_app(unit, app_id).modules[menu_index]
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, data, media, BASE, claims="full")
            source["declaration"] = {"runsOnlyOn": None, "splitDatetime": False}
            request = {
                "id": f"{name}-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            if stage == "source":
                request["emitApplication"] = target
            [read] = retain.run_bundle([request])
            assert read["kind"] == "read", read.get("findings", read)
            assert read["declaration"] == source["declaration"]
            edit = inspect(project, stage, menu, read)
            if stage == "edited":
                break
            if stage == "published":
                [read] = retain.run_bundle([{**request, "emitApplication": {**target, "mutations": [edit]}}])
                assert read["kind"] == "read", read.get("findings", read)
            application = read["application"]
            with author.step(f"{name}:publish-{stage}"):
                result = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert result.status == 200 and result.response["success"], result
            assert result.response["app_id"] == app_id, result


def _pattern(condition):
    [choice] = [clause for clause in condition["clauses"] if clause["kind"] == "if"]
    assert choice["cond"]["kind"] == "matches-pattern", choice
    assert choice["cond"]["left"] == {"kind": "term", "term": {"kind": "session-context", "field": "username"}}
    return choice["cond"]


def exercise_search(document, driver, observe):
    workers = _workers(document)
    variant, = [row for row in registry.load_variants() if row.id == VARIANT]
    change = variant.change

    def configure(author, app_id):
        save_list(
            author, app_id, 1, columns=[_column("name", "Name")],
            sort_elements=[_sort("priority", "int", "ascending", "last")], filter=ACTIVE_FILTER,
        )
        ops.set_json(author, app_id, change["pointer"], change["value"])
        ops.set_json(author, app_id, "/modules/1/search_config/default_properties/-", {
            "property": "commcare_sort", "doc_type": "DefaultCaseSearchProperty", "defaultValue": f"'{ORDER}'",
        })

    def inspect(project, stage, menu, read):
        assert same(menu.case_details.short.filter, ACTIVE_FILTER), menu.case_details.short.filter
        if stage == "source":
            rows = menu.search_config.default_properties
            assert [row.defaultValue for row in rows if row.property == "_xpath_query"][-1] == change["value"]["defaultValue"]
        doc = read["held"][0]["found"]
        module = doc["moduleOrder"][1]
        condition = doc["modules"][module]["caseListConfig"]["searchCondition"]
        pattern, villages = ("^b", ("south", "north")) if stage == "edited" else ("^a", ("north", "south"))
        assert _pattern(condition)["pattern"] == pattern, condition
        for worker, village in zip(workers, villages, strict=True):
            observe(project, stage, worker, village)
        if stage == "published":
            changed = deepcopy(condition)
            _pattern(changed)["pattern"] = "^b"
            return {"kind": "setCaseListMeta", "uuid": module, "patch": {"searchCondition": changed}}

    exercise_saved_search(document, driver, "worker-pattern", configure, inspect)
