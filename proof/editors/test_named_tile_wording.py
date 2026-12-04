"""A built-in tile can use the heading of an otherwise invisible column."""

from dataclasses import replace

from lxml import etree

from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists
from proof.matrix.variants.menus_and_case_lists import all_named_tile_positions


def test_named_tile_keeps_an_override_of_its_hidden_fields_heading(hq, editor_driver):
    base = case_lists.BASE
    config = replace(base.configuration, flags=base.configuration.flags | {"CASE_LIST_TILE"})
    with hq_check(config) as (unit, record):
        author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
        app_id = base.build(author)
        all_named_tile_positions(author, app_id)
        held = operations.held_app(unit, app_id).modules[0]
        columns = [column.to_json() for column in held.case_details.short.columns]
        columns[1].update(format="invisible", header={"en": "Saved column heading"})
        _pages.save_case_list(author, app_id, 0, columns=columns)
        ops.set_json(author, app_id, "/modules/0/case_details/short/case_tile_template", "icon_text_grid")

        def key_in_suite(suite):
            tree = etree.fromstring(suite)
            [key] = tree.xpath(
                "./detail[@id='m0_case_short']/field[style/grid[@grid-x='1' and @grid-y='0']]"
                "/template/text/locale/@id"
            )
            return key

        source = operations.held_app(unit, app_id)
        key = key_in_suite(source.create_suite())
        override = "Worker tile heading"
        _pages.save_ui_translations(author, app_id, {"en": {**source.translations.get("en", {}), key: override}})

        def observe(stage):
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, held.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            current = key_in_suite(built.files["suite.xml"])
            words = compare._parsed("en/app_strings.txt", built.files["en/app_strings.txt"])
            assert words[current] == override, words.get(current)
            column = next(item for item in operations.held_app(unit, app_id).modules[0].case_details.short.columns
                          if item.case_tile_field == "top_left_text")
            assert column.header["en"] == "Saved column heading"
            write_evidence(f"named-tile-hidden-heading-{stage}", {"locale": current, "workerText": words[current]})

        observe("hq-source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", "named-tile-hidden-heading",
            capture_source=lambda source: write_evidence("named-tile-hidden-heading-source", source),
        )
        observe("nova-published-and-reopened")
        later_review()
