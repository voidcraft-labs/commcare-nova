"""A worker chooses a village clause. HQ intersects it with the active clients filter.

Core's XPathRegexFunc.regex uses find(), so ^a matches amina and misses bea.
An empty pattern matches both. Changing only the pattern in Nova must pick
the new clause without narrowing either worker's ordinary list.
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
EMPTY_PATTERN = "hq-search/filter-chosen-by-an-empty-pattern"
RUNTIME_CHOICE = "case-search/clause-chosen-at-runtime-by-a-condition-over-session-worker"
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


def matched_search_read(name, source, document, *, publish=None):
    """Match the saved HQ app against the document Nova actually published."""
    doc = document["doc"]
    request = {
        "id": name, "mode": "read-back", "expected": doc, "canon": True,
        "input": {**source, "appId": doc["appId"], "identity": "match", "document": document},
    }
    if publish is not None:
        request["emitApplication"] = publish
    [read] = retain.run_bundle([request])
    assert read["kind"] == "read", read.get("findings", read)
    assert read["differences"] == [], (name, read["differences"])
    if publish is not None:
        assert read["document"]["identity"] == document["identity"], name
        assert read["document"]["doc"]["appId"] == doc["appId"], name
        assert read["document"]["doc"]["moduleOrder"] == doc["moduleOrder"], name
        assert read["document"].get("lookup") == document.get("lookup"), name
    return read


def prepare_client_search(author, app_id, name, menu_index=1):
    """The same saved search must admit both Web Apps and Android."""
    from corehq.apps.app_manager.models import CaseSearch

    unit = author.state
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


def exercise_saved_search(document, driver, name, configure, inspect, *, menu_index=1, extra_flags=()):
    """Inspect each fresh import alongside the adopted document. Edit only the latter."""
    from corehq import privileges

    def settings(config):
        config = enable_address_search(config)
        return replace(config, flags=config.flags.union(extra_flags))

    with webapps_hq.authored_project(document, "A", configure=settings) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, driver, unit.operation)
        prepare_client_search(author, app_id, name, menu_index)
        configure(author, app_id)

        def identities():
            app = operations.held_app(unit, app_id)
            return [(menu.unique_id, [(f.unique_id, f.xmlns) for f in menu.forms]) for menu in app.modules]

        original = identities()
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step(f"{name}:reader"):
                credential = operations.seed_api_user(unit, "search@example.org", edit_locations=True, mobile_access=True)
        target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
        adopted = None
        for stage in ("source", "published", "edited"):
            saved = pages.fresh_section_save(driver, unit, pages.CASE_SEARCH, app_id, original[menu_index][0])
            assert saved.save and saved.save.status == 200 and not saved.refused, (stage, saved)
            assert identities() == original
            menu = operations.held_app(unit, app_id).get_module(menu_index)
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, data, media, BASE, claims="full")
            source["declaration"] = {"runsOnlyOn": None, "splitDatetime": False}
            # A second builder imports the same saved HQ app into a different
            # Nova app. Its menu and prompt IDs cannot drive the original edit.
            if stage != "source":
                source["appId"] = f"{BASE.id}-{name}-{stage}"
            request = {
                "id": f"{name}-{stage}", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }
            if stage == "source":
                request["emitApplication"] = target
            [read] = retain.run_bundle([request])
            assert read["kind"] == "read", read.get("findings", read)
            assert read["declaration"] == source["declaration"]
            fresh = read["held"][0]["found"]
            assert fresh["appId"] == source["appId"]
            if stage == "source":
                adopted = read["document"]
                assert adopted["doc"] == {key: value for key, value in fresh.items() if key != "fieldParent"}
            else:
                assert fresh["appId"] != adopted["doc"]["appId"]
                assert fresh["moduleOrder"][menu_index] != adopted["doc"]["moduleOrder"][menu_index]
            edit = inspect(project, stage, menu, read, adopted)
            if stage == "edited":
                matched_search_read(f"{name}-{stage}-matched", source, adopted)
                break
            if stage == "published":
                assert edit, stage
                read = matched_search_read(
                    f"{name}-{stage}-matched", source, adopted, publish={**target, "mutations": [edit]},
                )
                adopted = read["document"]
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


def exercise_search(document, driver, observe, *, empty_pattern):
    workers = _workers(document)
    source = EMPTY_PATTERN if empty_pattern else VARIANT
    variant, = [row for row in registry.load_variants() if row.id == source]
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

    def inspect(project, stage, menu, read, adopted):
        from proof.checks import parity
        from proof.observe.manifest import expression_tree

        assert same(menu.case_details.short.filter, ACTIVE_FILTER), menu.case_details.short.filter
        rows = menu.search_config.default_properties
        if stage == "source":
            assert [row.defaultValue for row in rows if row.property == "_xpath_query"][-1] == change["value"]["defaultValue"]
        fresh = read["held"][0]["found"]
        imported = fresh["modules"][fresh["moduleOrder"][1]]["caseListConfig"]["searchCondition"]
        doc = adopted["doc"]
        module = doc["moduleOrder"][1]
        condition = doc["modules"][module]["caseListConfig"]["searchCondition"]
        initial = ("", ("north", "north")) if empty_pattern else ("^a", ("north", "south"))
        pattern, villages = ("^b", ("south", "north")) if stage == "edited" else initial
        assert _pattern(imported)["pattern"] == _pattern(condition)["pattern"] == pattern, (imported, condition)
        # Publishing may split off the list's own clauses. Locate the
        # conditional on the saved page independently of the reader's log.
        test = expression_tree(f"regex(instance('commcaresession')/session/context/username, '{pattern}')")

        def chooses_village(node):
            if not isinstance(node, list):
                return False
            if node[:2] == ["call", "if"] and node[2][0] == test:
                return True
            return any(chooses_village(child) for child in node)

        [index] = [
            i for i, row in enumerate(rows)
            if row.property == "_xpath_query" and chooses_village(expression_tree(row.defaultValue))
        ]
        path = f"/modules/1/search_config/default_properties/{index}/defaultValue"
        assert [
            (record.where, record.key, record.standing) for record in parity.records_of(read["claims"])
            if record.artifact == "app.json" and record.entry == RUNTIME_CHOICE
        ] == [(path, "schema:DefaultCaseSearchProperty.defaultValue", "held")], (stage, path)
        for worker, village in zip(workers, villages, strict=True):
            observe(project, stage, worker, village)
        if stage == "published":
            changed = deepcopy(condition)
            _pattern(changed)["pattern"] = "^b"
            return {"kind": "setCaseListMeta", "uuid": module, "patch": {"searchCondition": changed}}

    exercise_saved_search(document, driver, "empty-pattern" if empty_pattern else "worker-pattern", configure, inspect)


COUNT_ANSWERS = ("2", "-1", "2026-01-01")
COUNT_MESSAGE = "Enter a whole number that is zero or greater"


def exercise_child_count(document, driver, observe):
    """Add the condition in Nova so the installed query and its prompt check come from the real count printer."""
    from proof.matrix.bases.search import field, save_list_filter, save_search

    def configure(author, app_id):
        save_list_filter(author, app_id, 1, "")
        save_search(author, app_id, 1, auto_launch=True, fields=[field("children", "Child count", exclude=True)])

    def inspect(project, stage, menu, read, adopted):
        if stage == "published":
            doc = adopted["doc"]
            module = doc["moduleOrder"][1]
            [prompt] = doc["modules"][module]["caseListConfig"]["searchInputs"]
            ref = {"kind": "input", "searchInputUuid": prompt["uuid"]}
            link = {"kind": "subcase", "identifier": "parent", "searchUnqualified": True}
            clause = {
                "kind": "eq",
                "left": {"kind": "count", "via": link},
                "right": {"kind": "double", "value": {"kind": "term", "term": ref}},
            }
            return {"kind": "updateSearchInput", "moduleUuid": module, "uuid": prompt["uuid"], "searchInput": {
                "kind": "advanced", "name": "children", "label": "Child count", "type": "text",
                "predicate": {"kind": "when-input-present", "input": ref, "clause": clause},
            }}
        if stage == "edited":
            [prompt] = menu.search_config.properties
            [guard] = prompt.validations
            assert guard.text["en"] == COUNT_MESSAGE
            seed = casedata.document_case_database(document)
            sample = next(case for case in seed.cases if case.case_type == "client")
            cases = tuple(
                replace(sample, case_id=key, name=key, owner_id=seed.user_id, properties=(),
                        indices=(("parent", "client", "two", "child"),) if key != "two" else ())
                for key in ("two", "child-a", "child-b")
            )
            observe(project, replace(seed, cases=cases))

    exercise_saved_search(document, driver, "child-count", configure, inspect)


def check_child_count(value, response):
    """Core's FunctionUtils.toNumeric accepts a date, but HQ's _extract_subcase_query_parts needs an integer."""
    params = response["params"]
    assert list(params["case_type"]) == ["client"] and "children" not in params, response
    [query] = params["_xpath_query"]
    if value == "-1":
        assert query == "match-none()" and response["status"] == 200 and response["ids"] == [], response
    else:
        assert query == f"subcase-count('parent') = {value}", response
        if value == "2":
            assert response["status"] == 200 and response["ids"] == ["two"], response
        else:
            assert response["status"] == 400, response
            assert "must be compared to a positive integer" in response["refusal"], response
