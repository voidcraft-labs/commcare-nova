"""A named household Search and its child both ask for first_name.

The household answer chooses a server filter and the child's required and
validation rules. Using the current Search's answer instead changes all three.
"""

from dataclasses import replace

from proof.checks.xpath_tree import same
from proof.editors import pages
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.observe import casedata


FAMILY = "results:FamilyLookup"
MEMBER = "results:MemberLookup"
ANSWER = f"instance('search-input:{FAMILY}')/input/field[@name = 'first_name']"
NORTH = f"{ANSWER} = 'North'"
MESSAGE = "Give a member name."
WRONG = "Check the member name."
QUERY = f"""if({NORTH}, "first_name != 'absent'", "first_name = 'absent'")"""


def records(document):
    database = casedata.document_case_database(document)
    parent = next(row for row in database.cases if row.case_type == "parent_case")
    child = next(row for row in database.cases if row.case_type == "patient")
    parent = replace(parent, name="North")
    children = tuple(
        replace(child, case_id=direction.lower(), name="River", properties=(("first_name", direction),),
                indices=(("parent", parent.case_type, parent.case_id, "child"),))
        for direction in ("West", "East")
    )
    return replace(database, cases=(parent, *children))


def settings(config):
    return replace(config, privileges=config.privileges | {"LOOKUP_TABLES"},
                   flags=config.flags | {"CASE_SEARCH_ADVANCED"})


def configure(project, slot):
    from corehq.apps.app_manager.models.base import Assertion
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty, DefaultCaseSearchProperty, Itemset

    app = operations.held_app(project.unit, project.app_id)
    child, parent = [menu.search_config for menu in app.modules]
    assert (child.instance_name, parent.instance_name) == ("MemberLookup", "FamilyLookup")
    [prompt] = child.properties
    assert prompt.name == parent.properties[0].name == "first_name"
    if slot in ("all", "choices"):
        from proof.matrix.bases.lookups import make_tables
        from proof.matrix.bases.search import DISTRICTS

        # HQ requires the table in the editor. The worker's options come
        # from the parent's submitted answers, which have different keys.
        author = Authoring(project.unit, {}, project.document.id, operation=project.unit.operation)
        make_tables(author, [DISTRICTS])
        child.properties.append(CaseSearchProperty(
            name="household", label={"en": "Household"}, input_="select1", exclude=True,
            itemset=Itemset(instance_id="item-list:districts", nodeset=ANSWER, label="@name", value=".", sort="."),
        ))
    if slot in ("all", "required"):
        prompt.required = Assertion(test=NORTH, text={"en": MESSAGE})
    if slot in ("all", "validation", "started"):
        prompt.validations = [Assertion(test=f"join(' ', {ANSWER}, .) = 'North West'", text={"en": WRONG})]
        if slot == "started":
            prompt.default_value = "'West'"
    if slot in ("all", "filter"):
        child.default_properties.append(DefaultCaseSearchProperty(property="_xpath_query", defaultValue=QUERY))
    app.save()


def save(project, driver, slot, stage):
    """Insist HQ actually kept the parent reference on the child's Search page."""
    saved = pages.fresh_section_save(driver, project.unit, pages.CASE_SEARCH, project.app_id, project.module_id(0))
    assert saved.save and saved.save.status == 200 and not saved.refused, (stage, saved.alerts, saved.unsent)
    app = operations.held_app(project.unit, project.app_id)
    child, parent = [menu.search_config for menu in app.modules]
    assert (child.instance_name, parent.instance_name) == ("MemberLookup", "FamilyLookup")
    prompt, *choices = child.properties
    if slot in ("all", "choices"):
        [choice] = choices
        assert choice.itemset.instance_id == "item-list:districts" and same(choice.itemset.nodeset, ANSWER)
    if slot in ("all", "required"):
        assert prompt.required.text["en"] == MESSAGE and FAMILY in prompt.required.test
    if slot in ("all", "validation", "started"):
        [rule] = prompt.validations
        assert rule.text["en"] == WRONG and FAMILY in rule.test
        assert ("North East" if stage == "edited" else "North West") in rule.test
        if slot == "started":
            assert same(prompt.default_value, "'West'")
        else:
            assert not prompt.default_value
    if slot in ("all", "filter"):
        [condition] = [row.defaultValue for row in child.default_properties
                       if row.property == "_xpath_query" and FAMILY in row.defaultValue]
        if stage == "source":
            assert same(condition, QUERY), condition
    return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]
