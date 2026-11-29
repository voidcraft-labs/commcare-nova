"""Root Advanced form openings skip the inline Search query even with automatic start."""

from lxml import etree

from proof.editors import compare
from proof.editors.conftest import corpus_document, write_evidence
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring
from proof.webapps.hq import authored_project


def test_retained_root_advanced_automatic_search_has_no_opening_query(hq):
    document = corpus_document("hq-advanced")
    advanced_menu = 1
    basic_menu = 0
    retained = next(
        row for row in registry.load_variants()
        if row.id == "hq-advanced/advanced-menu-whose-forms-read-the-search"
    )
    with authored_project(document, "A") as project:
        unit = project.unit
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        change = registry.named_change("advanced_inline_search_with_automatic_start")
        change(author, project.app_id)
        ops.set_json(
            author, project.app_id, f"/modules/{basic_menu}/search_config",
            {**retained.change["value"], "default_search": True},
        )
        built = compare.build(unit, project.app_id, unit.record)
        assert not built.errors, built.errors
        advanced = built.app.modules[advanced_menu]
        assert advanced.search_config.default_search and advanced.search_config.inline_search
        assert advanced.search_config.auto_launch
        suite = etree.fromstring(built.files["suite.xml"])
        advanced_entry, = suite.xpath(".//entry[form=$xmlns]", xmlns=advanced.forms[0].xmlns)
        basic_entry, = suite.xpath(".//entry[form=$xmlns]", xmlns=built.app.modules[basic_menu].forms[1].xmlns)
        evidence = {
            "advanced": etree.tostring(advanced_entry, encoding="unicode"),
            "basic": etree.tostring(basic_entry, encoding="unicode"),
        }
        write_evidence("advanced-automatic-inline-search", evidence)
        assert basic_entry.xpath("./session/query[@default_search='true']"), evidence
        assert not advanced_entry.xpath("./session/query"), evidence
        assert advanced_entry.xpath("./session/datum[contains(@nodeset, 'casedb')]"), evidence
