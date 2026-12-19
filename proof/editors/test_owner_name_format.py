"""Case List keeps a legacy owner-name format but does not offer it on a property."""

from lxml import etree

from proof.editors import pages
from proof.editors.conftest import write_evidence
from proof.editors.hq import HQAnswers, editor_build
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists

FORMATS = """() => {
    const rows = document.querySelectorAll(
        "#case-detail-screen-config-tab [data-bind='jqueryElement: header.ui'] input"
    );
    return Object.fromEntries(Array.from(rows, header => {
        const field = header.closest('tr').querySelector('[data-bind*="jqueryElement: $format"] select');
        return [header.value, Array.from(field.options, option => option.value)];
    }));
}"""


def test_owner_name_cannot_be_authored_with_translatable_text(hq, editor_driver):
    from django.urls import reverse
    from corehq.apps.app_manager.models import MappingItem

    base = case_lists.BASE
    field = "parent/#owner_name"
    with hq_check(base.configuration) as (unit, _):
        author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
        app_id = base.build(author)
        ops.set_json(author, app_id, "/add_ons/calc_xpaths", True)
        _pages.save_case_list(author, app_id, 1, columns=[
            case_lists._column(field, "Plain owner"),
            case_lists._column(field, "Legacy owner", format="translatable-enum",
                               enum=[MappingItem(key="north", value={"en": "North"})]),
            case_lists._column("case_name", "Calculated", useXpathExpression=True),
        ])
        app = operations.held_app(unit, app_id)
        module = app.modules[1].unique_id
        page = pages.CASE_LIST
        path = reverse(page.view, args=[unit.domain, app_id, module])
        editor_build()
        answers = HQAnswers(unit)
        run = editor_driver.run([
            {"goto": path},
            {"until": "pages/ready", "arg": {"bar": page.bar}},
            {"settle": True},
            {"eval": FORMATS},
        ], answer=answers)
        answers.check()
        assert not run["pageErrors"], run["pageErrors"]
        choices = run["outcomes"][-1]["value"]
        write_evidence("owner-name-formats", choices)
        assert "translatable-enum" not in choices["Plain owner"]
        assert "plain" in choices["Plain owner"] and "translatable-enum" in choices["Calculated"]
        # Select.val adds the existing format back to this particular column.
        assert "translatable-enum" in choices["Legacy owner"]
        saved = pages.fresh_section_save(editor_driver, unit, page, app_id, module)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        reopened = operations.held_app(unit, app_id)
        owner = reopened.modules[1].case_details.short.columns[1]
        assert owner.field == field and not owner.useXpathExpression and owner.format == "translatable-enum"
        assert [(item.key, item.value["en"]) for item in owner.enum] == [("north", "North")]
        suite = etree.fromstring(reopened.create_suite())
        functions = suite.xpath("./detail[@id='m1_case_short']/field[2]/template//xpath/@function")
        assert any("instance('groups')" in value and "username" in value for value in functions), functions
