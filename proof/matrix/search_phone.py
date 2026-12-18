"""Two text fields match the same case property, one through a Search row and one directly."""

from dataclasses import replace

from proof.hq import operations
from proof.matrix.search_worker_pattern import exercise_saved_search
from proof.observe import casedata
from proof.observe.sessions import answered_cases


MIXED = "A'1\"2"
PLAIN = "A12"
PHONE_MENUS = {1: "Active clients", 2: "Clients by phone"}
SEARCHES = (("lookup", PLAIN), ("lookup", MIXED), ("phone", MIXED))
MESSAGE = "This search can't use both single and double quotation marks. Remove one kind and try again"
ANSWER = "instance('search-input:results')/input/field[@name = 'lookup']"
ROW = f"""if(count({ANSWER}), concat("phone = '", {ANSWER}, "'"), 'match-all()')"""


def exercise_phone_search(document, driver, observe, *, menu_index):
    """The same phone match on the menu owning the form and on a menu listing it."""
    listing = menu_index == 2
    seed = casedata.document_case_database(document)
    sample = next(case for case in seed.cases if case.case_type == "client")
    database = replace(seed, cases=tuple(
        replace(sample, case_id=key, name=key, owner_id=seed.user_id, indices=(), properties=(("phone", value),))
        for key, value in (("quoted", MIXED), ("plain", PLAIN))
    ))

    def configure(author, app_id):
        from proof.matrix.bases.search import field, save_list_filter, save_search

        save_list_filter(author, app_id, 1, "")
        if listing:
            from corehq.apps.app_manager.models import ShadowModule
            from proof.matrix.bases import _pages

            # ShadowModule.case_type reads the source. Its search_config is its own.
            save_search(author, app_id, 1, auto_launch=True, fields=[field("district", "Home district")])

            def add_listing(app):
                route = app.add_module(ShadowModule.new_module(PHONE_MENUS[menu_index], "en"))
                route.source_module_id = app.modules[1].unique_id

            _pages.change_app_model(author, app_id, "list the Active clients form", add_listing)
        save_search(
            author, app_id, menu_index, auto_launch=True, rows=[ROW],
            fields=[field("lookup", "Find by phone", exclude=True), field("phone", "Phone")],
        )

    def verify_listing(project, menu, fresh, doc):
        source = operations.held_app(project.unit, project.app_id).modules[1]
        assert menu.source_module_id == source.unique_id and menu.case_type == source.case_type == "client"
        [listed] = menu.get_suite_forms()
        [original] = source.forms
        assert (listed.unique_id, listed.xmlns) == (original.unique_id, original.xmlns)
        [district] = source.search_config.properties
        assert district.name == "district" and district.label["en"] == "Home district"
        assert not district.validations and not district.exclude and not source.search_config.default_properties
        for saved in (fresh, doc):
            [client] = [kind for kind in saved["caseTypes"] if kind["name"] == "client"]
            assert [p["name"] for p in client["properties"]].count("phone") == 1, client
            owner = saved["moduleOrder"][1]
            route = saved["modules"][saved["moduleOrder"][menu_index]]
            assert route["formsFromMenu"] == {"menuUuid": owner} and "caseType" not in route, route
            assert saved["modules"][owner]["caseType"] == "client"
            [prompt] = saved["modules"][owner]["caseListConfig"]["searchInputs"]
            assert prompt["name"] == prompt["property"] == "district" and prompt["label"] == "Home district"
            assert "validation" not in prompt

    def inspect(project, stage, menu, read, adopted):
        label = "Number to find" if stage == "edited" else "Find by phone"
        lookup, phone = menu.search_config.properties
        assert lookup.name == "lookup" and lookup.exclude and lookup.label["en"] == label
        assert phone.name == "phone" and not phone.exclude and not phone.validations
        [row] = menu.search_config.default_properties
        assert row.property == "_xpath_query"
        if stage == "source":
            assert row.defaultValue == ROW and not lookup.validations
            places = {path for change in read["firstPublishPlaces"] if change["id"] == "search-value-guards"
                      for path in change["places"]}
            assert places == {
                f"/menu/{menu_index}/search_config/default_properties",
                f"/menu/{menu_index}/search_config/properties/0/validations",
            }, places
        else:
            [guard] = lookup.validations
            assert guard.text["en"] == MESSAGE
            assert "search-value-guards" not in read["firstPublish"], read["firstPublish"]

        fresh = read["held"][0]["found"]
        imported = fresh["modules"][fresh["moduleOrder"][menu_index]]["caseListConfig"]["searchInputs"]
        doc = adopted["doc"]
        if listing:
            verify_listing(project, menu, fresh, doc)
        module = doc["moduleOrder"][menu_index]
        alias, direct = doc["modules"][module]["caseListConfig"]["searchInputs"]
        for fresh_prompt, prompt, key in zip(imported, (alias, direct), ("lookup", "phone"), strict=True):
            if stage != "source":
                assert fresh_prompt["uuid"] != prompt["uuid"], key
            assert fresh_prompt == {**prompt, "uuid": fresh_prompt["uuid"]}, (stage, key)
            assert prompt["name"] == key and prompt["kind"] == "simple" and prompt["property"] == "phone", prompt
            assert "validation" not in prompt, prompt
        assert alias["label"] == label
        observe(project, stage, database, label)
        if stage == "published":
            content = {key: value for key, value in alias.items() if key != "uuid"}
            return {"kind": "updateSearchInput", "moduleUuid": module, "uuid": alias["uuid"],
                    "searchInput": {**content, "label": "Number to find"}}

    exercise_saved_search(
        document, driver, "listed-phone-search" if listing else "phone-search", configure, inspect,
        menu_index=menu_index, extra_flags=("APP_BUILDER_SHADOW_MODULES",) if listing else (),
    )


def phone_response(params, status, body):
    if status != 200:
        return {"params": params, "status": status, "refusal": body[:300].decode("utf-8", "replace")}
    return {"params": params, "status": status, "ids": answered_cases(body)}


def check_phone(stage, key, value, response):
    params = response["params"]
    assert list(params["case_type"]) == ["client"] and "lookup" not in params, response
    [clause] = params["_xpath_query"]
    if key == "phone":
        assert list(params["phone"]) == [MIXED] and clause == "match-all()", response
        expected = ["quoted"]
    else:
        assert "phone" not in params, response
        if value == PLAIN:
            assert clause == (f"phone = '{PLAIN}'" if stage == "source" else f'phone = "{PLAIN}"'), response
            expected = ["plain"]
        elif stage == "source":
            assert clause == f"phone = '{MIXED}'" and response["status"] == 400, response
            return
        else:
            assert clause == "match-none()", response
            expected = []
    assert response["status"] == 200 and response["ids"] == expected, response
