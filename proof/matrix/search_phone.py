"""Two text fields match the same case property, one through a Search row and one directly."""

from dataclasses import replace

from proof.matrix.search_worker_pattern import exercise_saved_search
from proof.observe import casedata
from proof.observe.sessions import answered_cases


MIXED = "A'1\"2"
PLAIN = "A12"
SEARCHES = (("lookup", PLAIN), ("lookup", MIXED), ("phone", MIXED))
MESSAGE = "This search can't use both single and double quotation marks. Remove one kind and try again"
ANSWER = "instance('search-input:results')/input/field[@name = 'lookup']"
ROW = f"""if(count({ANSWER}), concat("phone = '", {ANSWER}, "'"), 'match-all()')"""


def exercise_phone_search(document, driver, observe):
    seed = casedata.document_case_database(document)
    sample = next(case for case in seed.cases if case.case_type == "client")
    database = replace(seed, cases=tuple(
        replace(sample, case_id=key, name=key, owner_id=seed.user_id, indices=(), properties=(("phone", value),))
        for key, value in (("quoted", MIXED), ("plain", PLAIN))
    ))

    def configure(author, app_id):
        from proof.matrix.bases.search import field, save_list_filter, save_search

        save_list_filter(author, app_id, 1, "")
        save_search(
            author, app_id, 1, auto_launch=True, rows=[ROW],
            fields=[field("lookup", "Find by phone", exclude=True), field("phone", "Phone")],
        )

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
                "/menu/1/search_config/default_properties",
                "/menu/1/search_config/properties/0/validations",
            }, places
        else:
            [guard] = lookup.validations
            assert guard.text["en"] == MESSAGE
            assert "search-value-guards" not in read["firstPublish"], read["firstPublish"]

        fresh = read["held"][0]["found"]
        imported = fresh["modules"][fresh["moduleOrder"][1]]["caseListConfig"]["searchInputs"]
        doc = adopted["doc"]
        module = doc["moduleOrder"][1]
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

    exercise_saved_search(document, driver, "phone-search", configure, inspect)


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
