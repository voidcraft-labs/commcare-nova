"""A Search action's several-case datum posts every chosen, unheld record."""

from dataclasses import replace

from proof.editors import pages
from proof.editors.test_case_list_selection_limit import _edit_maximum
from proof.formplayer import apps
from proof.formplayer.hq import serve
from proof.formplayer.walk import USE_SELECTED_VALUES, screen_kind
from proof.hq.check import hq_check
from proof.hq.operations import held_app
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.observe import casedata, publish

DOCUMENT = "targeted-several-case-close"
MAXIMUM = 103


def test_search_posts_the_whole_selection_across_pages(
    hq, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    from corehq.form_processor.models import CommCareCase

    doc = formplayer_documents[DOCUMENT]
    config = doc.exports["minimum"].configuration.hq()
    config = replace(
        config, case_search_enabled=True, sync_cases_on_form_entry=True,
        flags=config.flags | {"CASE_SEARCH_ADVANCED", "SYNC_SEARCH_CASE_CLAIM"},
        privileges=config.privileges | {"CLOUDCARE"},
    )
    database = casedata.document_case_database(doc)
    sample = next(case for case in database.cases if case.case_type == "sample")
    matching = [
        replace(sample, case_id=f"search-{number:03}", name=f"Batch {number:03}",
                owner_id="another-worker", properties=(("region", "north"),))
        for number in range(MAXIMUM - 1)
    ]
    owned = replace(sample, case_id="search-owned", name="My batch", properties=(("region", "north"),))
    outside = replace(sample, case_id="search-outside", name="South batch", owner_id="another-worker",
                      properties=(("region", "south"),))
    rows = replace(database, cases=(*matching, owned, outside))

    with hq_check(config) as (unit, _):
        with unit.operation("many-search-claims", b"source"):
            app_id, refusal, _ = publish.create(unit, doc.exports["minimum"])
            assert refusal is None
        author = Authoring(unit, {}, base=DOCUMENT, operation=unit.operation)
        _pages.turn_web_apps_on(author, app_id)
        _pages.save_search_fields(author, app_id, 0, [("region", "Region")])
        with author.step("set-many-search-choices"):
            app = held_app(unit, app_id)
            module = app.get_module(0)
            module.case_details.short.multi_select = True
            module.case_details.short.max_select_value = 100
            module.search_config.auto_launch = True
            app.save()
        _edit_maximum(editor_driver, unit, app_id, module.unique_id, 100, MAXIMUM)
        reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, module.unique_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
        assert held_app(unit, app_id).get_module(0).case_details.short.max_select_value == MAXIMUM


        with serve(unit, None, app_id, runner=formplayer_runner, database=rows) as served, served.run("choose"):
            web = apps.web(formplayer_runner, served)
            query = web.navigate(["0"])
            assert screen_kind(query) == "query", query
            data = {query["queryKey"]: {"inputs": {"region": "north"}, "execute": True}}
            first = web.navigate(["0"], query_data=data, cases_per_page=20)
            assert screen_kind(first) == "entities" and first.get("multiSelect"), first
            offered = []
            for offset in range(0, MAXIMUM, 20):
                page = first if offset == 0 else web.navigate(
                    ["0"], query_data=data, cases_per_page=20, offset=offset
                )
                offered.extend(row["id"] for row in page["entities"])
            assert len(offered) == MAXIMUM and set(offered) == {row.case_id for row in [*matching, owned]}, offered
            chosen = list(reversed(offered))
            advanced = web.navigate([*first["selections"], USE_SELECTED_VALUES], query_data=data, selected_values=chosen)
            assert screen_kind(advanced) in {"entities", "commands", "form"}, advanced
            posted = [case_id for request in served.hq.claims for case_id in request.values("case_id")]
            assert len(posted) == MAXIMUM - 1 and set(posted) == {row.case_id for row in matching}, posted
            assert not served.hq.failures(), served.hq.failures()
            worker = database.user_id
            ids = CommCareCase.objects.get_case_ids_in_domain_by_owners(
                unit.domain, [worker], closed=False, case_type="commcare-case-claim",
            )
            actual = [CommCareCase.objects.get_case(case_id, unit.domain) for case_id in ids]
            assert {index.referenced_id for case in actual for index in case.indices if index.identifier == "host"} == set(posted)
            evidence("many-search-claims", {"offered": offered, "chosen": chosen, "posted": posted})
