"""HQ builds independent translations for a case image in each view."""

from dataclasses import replace

import pytest
from lxml import etree

from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists, search
from proof.matrix.variants.menus_and_case_lists import case_list_icon_column_over_values

VIEWS = ("case_short", "case_long", "search_short", "search_long")
FILES = {view: f"jr://file/commcare/image/{view}-active.png" for view in VIEWS}


def _view_image_keys(suite, *, description=False):
    carrier = "alt_text" if description else "template[@form='image']"
    for view in VIEWS:
        [key] = suite.xpath(
            f"./detail[@id=$detail]/field/{carrier}//variable[@name='ka']/locale/@id",
            detail=f"m0_{view}",
        )
        yield view, key


@pytest.mark.parametrize("descriptions", [False, True], ids=["image-files", "image-files-and-descriptions"])
def test_hq_keeps_case_image_overrides_in_each_saved_view(hq, editor_driver, descriptions):
    config = replace(case_lists.BASE.configuration, case_search_enabled=True)
    base = replace(case_lists.BASE, configuration=config)
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        case_list_icon_column_over_values(author, app_id)
        app = operations.held_app(state, app_id)
        menu = app.modules[0]
        _pages.save_case_detail(
            author, app_id, 0,
            columns=[column.to_json() for column in menu.case_details.long.columns]
            + [menu.case_details.short.columns[-1].to_json()],
        )
        search.save_search(
            author, app_id, 0, fields=[search.field("village", "Village")], auto_launch=False,
        )

        # A regular form picture maps each file in the installation. The four
        # localized case rules independently select those same packaged bytes.
        for form, (view, path) in enumerate(FILES.items()):
            _pages.attach_media(author, app_id, path)
            target_menu, target_form = [(0, 0), (0, 1), (1, 0), (2, 0)][form]
            _pages.save_form_media(author, app_id, target_menu, target_form, image=path)
        app = operations.held_app(state, app_id)
        suite = etree.fromstring(app.create_suite())
        translations = {
            **app.translations.get("en", {}),
            **{key: FILES[view] for view, key in _view_image_keys(suite)},
        }
        descriptions_by_view = {view: f"Image description for {view}" for view in VIEWS}
        if descriptions:
            translations.update({
                key: descriptions_by_view[view]
                for view, key in _view_image_keys(suite, description=True)
            })
        _pages.save_ui_translations(author, app_id, {"en": translations})
        menu_id = app.modules[0].unique_id

        def observe(stage):
            for page in (pages.CASE_LIST, pages.CASE_DETAIL):
                saved = pages.fresh_section_save(editor_driver, state, page, app_id, menu_id)
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
            built = compare.build(state, app_id, record)
            assert not built.errors, built.errors
            suite = etree.fromstring(built.files["suite.xml"])
            strings = compare._parsed("en/app_strings.txt", built.files["en/app_strings.txt"])
            found = {view: strings[key] for view, key in _view_image_keys(suite)}
            assert found == FILES
            if descriptions:
                found_descriptions = {
                    view: strings[key] for view, key in _view_image_keys(suite, description=True)
                }
                assert found_descriptions == descriptions_by_view
                write_evidence(f"case-image-descriptions-{stage}", found_descriptions)

            kept = operations.held_app(state, app_id).modules[0].case_details
            for detail in (kept.short, kept.long):
                [column] = [item for item in detail.columns if item.format == "enum-image"]
                assert column.enum[1].value["en"] == "jr://file/commcare/image/active.png"
            write_evidence(f"case-image-locales-{stage}", found)

        observe("hq-source")
        later_review = republish_linked_form(
            author, base, app_id, 0, 1, "/data/visit_note", "case-image-locales",
            capture_source=lambda source: write_evidence("case-image-locales-reader-source", source),
        )
        observe("nova-published-and-reopened")
        later_review()
