"""A required test whose only data source is a table, beside a join over the worker's answer."""

from copy import deepcopy
from dataclasses import replace
from io import BytesIO
from zipfile import ZipFile

from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.checks.xpath_tree import same
from proof.editors import pages
from proof.matrix.authoring import Authoring
from proof.matrix.bases.search import field, save_list_filter, save_search
from proof.matrix.search_worker_pattern import exercise_saved_search, prepare_client_search
from proof.observe import casedata
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq

HINT = "instance(&apos;item-list:districts&apos;)"
REQUIRED = ("count(instance('item-list:districts')/districts_list/districts) > 0 and "
            f"string-length('{HINT}') = {len(HINT)}")
PROTECTED = REQUIRED.replace(f"'{HINT}'", "concat('instance(&', 'apos;item-list:districts&', 'apos;)')")
MISSING = "Give a village."
WRONG = "Check the village."
STALE = "search-input:results:inline"
UNAVAILABLE = f"count(instance('{STALE}')/input/field) > 0"
DISABLED_FILTER = f"""if(false() and {UNAVAILABLE}, "village = 'missing'", "village != 'missing'")"""


def exercise_stale_answer(document, driver, slot, observe):
    """HQ declares both standard names. Only the active Search supplies answers here."""
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, driver, unit.operation)
        prepare_client_search(author, app_id, f"stale-{slot}")
        save_list_filter(author, app_id, 1, "")
        test = f"count(instance('{STALE}')/input/field[@name = 'village']) > 0"
        settings, rows = {}, []
        if slot == "filter":
            rows.append(f"""if({test}, "village = 'north'", "village = 'south'")""")
        else:
            settings[f"{slot}_test"] = test
            settings[f"{slot}_text"] = MISSING if slot == "required" else WRONG
        save_search(
            author, app_id, 1, auto_launch=True, rows=rows,
            fields=[field("village", "Village", default_value="'north'", **settings)],
        )
        saved = pages.fresh_section_save(driver, unit, pages.CASE_SEARCH, app_id, project.module_id(1))
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        observe(project, casedata.document_case_database(document))


def assert_missing_instance(error):
    assert STALE in error and ("has not been loaded" in error or "does not exist in the form" in error), error


def joined(village):
    # The same submitted field must be visible through both of the query manager's
    # names. A missing instance or a second field would change this verdict.
    return (f"join(' ', ., 'district') = '{village} district' and "
            "count(instance('search-input')/input/field[@name != 'district']) = 1 and "
            "join('', '0', '2') + 1 = 3 and string-length('a') and "
            f"if(false(), {UNAVAILABLE}, true())")


def built_assertions(archive, village, stage):
    """Check the actual installed assertions, wording and table declaration."""
    with ZipFile(BytesIO(archive)) as files:
        suite = etree.fromstring(files.read("suite.xml"))
        strings = parse_app_strings(files.read("en/app_strings.txt"))
    requests = suite.xpath(".//remote-request[command/@id='search_command.m1']")
    assert requests
    for request in requests:
        assert request.xpath(".//instance[@id='item-list:districts']")
        required = REQUIRED if stage == "source" else PROTECTED
        for tag, test, message in (("required", required, MISSING), ("validation", joined(village), WRONG)):
            [check] = request.xpath(f".//query/prompt[@key='village']/{tag}")
            [key] = check.xpath("text/locale/@id")
            assert same(check.get("test"), test) and strings[key] == message
    return [etree.tostring(request, encoding="unicode") for request in requests]


def exercise_prompt_functions(document, driver, observe):
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    database = replace(seed, cases=tuple(
        replace(client, case_id=value, name=value, owner_id=seed.user_id, indices=(), properties=(("village", value),))
        for value in ("north", "south")
    ))

    def configure(author, app_id):
        save_list_filter(author, app_id, 1, "")
        save_search(
            author, app_id, 1, auto_launch=True, rows=[DISABLED_FILTER], fields=[
                field("village", "Village", required_test=REQUIRED, required_text=MISSING,
                      validation_test=joined("north"), validation_text=WRONG),
            ],
        )

    def inspect(project, stage, menu, read, adopted):
        expected = "south" if stage == "edited" else "north"
        [saved] = menu.search_config.properties
        required = REQUIRED if stage == "source" else PROTECTED
        assert same(saved.required.test, required) and saved.required.text["en"] == MISSING, saved.required.test
        [check] = saved.validations
        assert same(check.test, joined(expected)) and check.text["en"] == WRONG
        [row] = [item for item in menu.search_config.default_properties if item.property == "_xpath_query"]
        assert same(row.defaultValue, DISABLED_FILTER), row.defaultValue
        assert "search-value-guards" not in read["firstPublish"]
        for doc in (read["held"][0]["found"], adopted["doc"]):
            module = doc["moduleOrder"][1]
            [prompt] = doc["modules"][module]["caseListConfig"]["searchInputs"]
            assert prompt["name"] == prompt["property"] == "village"
            counted, literal = prompt["required"]["when"]["clauses"]
            count = counted["left"]
            assert count["kind"] == "count" and count["via"]["kind"] == "table-rows" and count["via"]["tableId"]
            assert literal["left"]["args"][0]["term"] == {"kind": "literal", "value": HINT}
            assert prompt["validation"]["rule"]["kind"] == "and"
            rule, collection, addition, length, disabled = prompt["validation"]["rule"]["clauses"]
            assert addition["left"]["kind"] == "arith" and length["fn"] == "string-length"
            assert disabled["cond"]["kind"] == "match-none"
            assert disabled["then"]["left"]["via"]["term"]["unavailable"] == {"inline": "inline"}
            condition = doc["modules"][module]["caseListConfig"]["searchCondition"]
            assert condition["cond"]["clauses"][1]["left"]["via"]["term"]["unavailable"] == {"inline": "inline"}
            rows = collection["left"]["via"]
            assert rows["kind"] == "filtered-nodes"
            assert rows["of"]["term"] == {"kind": "search-field-nodes", "legacySearchInstance": True}
            assert rows["where"][0]["left"]["term"]["detail"] == "search-field-name"
            assert rule["kind"] == "eq" and rule["left"]["fn"] == "join"
            answer = rule["left"]["args"][1]["term"]
            assert answer == {"kind": "input", "searchInputUuid": prompt["uuid"], "relativeToAnswer": True}
            assert rule["right"]["term"]["value"] == f"{expected} district"
        observe(project, stage, database, expected)
        if stage == "published":
            edited = deepcopy(prompt)
            edited["validation"]["rule"]["clauses"][0]["right"]["term"]["value"] = "south district"
            return {"kind": "updateSearchInput", "moduleUuid": module, "uuid": edited.pop("uuid"),
                    "searchInput": edited}

    exercise_saved_search(document, driver, "prompt-functions", configure, inspect)
