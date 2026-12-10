"""A moment ordered against a moment in a case list's filter, its calculated sort, a Details tab and a conditional
column, on Android.

The Web Apps walk of the same four slots (``proof/formplayer/test_case_list_moments.py``) states the contract: HQ's
Case List and Case Detail tabs save ``now() > '<moment>'`` into one slot of the ``hq-case-lists`` Patients menu, HQ's
text is false on every case (``XPathCmpExpr.evalRaw`` reads the moment's text as NaN through
``FunctionUtils.toNumeric``), and Nova's first publish prints the two moments in microseconds
(``instant-comparison``), which hold for 2020 and not for 2999. Android runs the same Core evaluator in each slot:
the filter as the predicate of the list's nodeset (``EntityLoaderHelper.kt::loadEntities``, ``expandReferenceList``),
a sort key and a cell in each case's own context (``NodeEntityFactory.getEntity``), and a tab's display condition
at the chosen case (``EntityDetailPagerAdapter``, ``Detail.getDisplayableChildDetails``). Where no tab's condition
holds, Android's pager has no page (``EntityDetailPagerAdapter.getItemCount``), where Web Apps shows the whole detail
as one (``EntityScreen.getLongDetailList``). Each walk reads the list, its order and the chosen case's detail before
and after the publish, as an installed HQ release.

The plausible failures: Nova's printed comparison answering otherwise on Android than in Web Apps and Preview (its
``format-date(now(), '%Y-%m-%dT%H:%M:%S.%3%Z')`` read back another way by Android's own date formatting), or a slot
whose reading stops.
"""

from __future__ import annotations

from dataclasses import replace

import pytest

pytestmark = pytest.mark.reader("android")

# The Patients form that asks for a case: the walk opens its list and the list's first case.
COMMAND = "m0-f1"


def _texts(view):
    """Every text a laid-out view shows, in the order its tree holds them."""
    found = [view["text"]] if view.get("text") else []
    for child in view.get("children", ()):
        found.extend(_texts(child))
    return found


@pytest.mark.parametrize("year", ["2020", "2999"])
@pytest.mark.parametrize("slot", ["filter", "sort", "tab", "column"])
def test_android_runs_nova_s_comparison_of_moments_in_each_list_slot(
    android_documents, hq, android_evidence, slot, year,
):
    from corehq import privileges

    from proof.android import observe
    from proof.formplayer.test_case_list_moments import (
        COLUMN, LATE, MOMENTS, TAB, _conditional_column, _save_tab, _saved, _sorting,
    )
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.case_lists import save_list
    from proof.matrix.registry import base
    from proof.observe import casedata, services
    from proof.observe.record import Blobs
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    # The names order the cases Ash, Birch, Cedar; their phones order them Cedar, Birch, Ash.
    names = ("Ash", "Birch", "Cedar")
    patients = tuple(
        replace(
            sample, case_id=f"moment-patient-{i}", name=name,
            properties=tuple(pair for pair in sample.properties if pair[0] != "phone") + (("phone", phone),),
        )
        for i, (name, phone) in enumerate(zip(names, ("3", "2", "1")))
    )
    database = replace(database, cases=patients)
    moment = MOMENTS[year]
    saved = _saved(slot, moment)
    holds = year == "2020"
    with webapps_hq.authored_project(document, "A", configure=_sorting) as project:
        app = operations.held_app(project.unit, project.app_id)
        module = app.get_module(0)
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in module.case_details.short.columns]
        if slot == "filter":
            save_list(author, project.app_id, 0, columns=columns, sort_elements=[], filter=moment)
        elif slot == "sort":
            save_list(author, project.app_id, 0, columns=columns, sort_elements=[{
                "field": "", "type": "plain", "direction": "ascending", "blanks": "first",
                "display": "Moment order", "sort_calculation": saved,
            }])
        elif slot == "column":
            conditional, _village = _conditional_column(columns, moment)
            save_list(author, project.app_id, 0, columns=conditional, sort_elements=[])
        else:
            _save_tab(
                author, project.app_id, 0, [column.to_json() for column in module.case_details.long.columns], moment,
            )

        def observe_list(stage):
            with project.released(services.formplayer(), database=database, label=f"moments-{slot}-{year}") as release:
                archive = observe.release_archive(release)
                blobs = Blobs()
                record = observe.app(
                    release, blobs, label=f"moments-{slot}-{year}-{stage}", archive=archive, commands=[COMMAND],
                )
                answer = blobs.get_json(record["answer"])
            assert answer["install"] == "Installed", answer["install"]
            walk = answer["walks"][COMMAND]
            raised = walk.get("raised") or {}
            assert "steps" in walk, f"the walk raised {raised.get('class')}: {raised.get('stack', '')[:3000]}"
            (listed, *_) = [step["list"] for step in walk["steps"] if step["screen"] == "EntitySelectActivity"]
            rows = [_texts(row) for row in listed["rows"]]
            order = [texts[0] for texts in rows if texts]
            shown = None
            if slot == "tab":
                shown = [tab["title"] for tab in listed["detail"]["tabs"]]
            elif slot == "column":
                # Each row lays out one cell for each header cell, a blank cell with no text.
                [at] = [i for i, cell in enumerate(listed["header"][0]["children"]) if _texts(cell) == [COLUMN]]
                shown = sorted({"".join(_texts(row["children"][at])) for row in listed["rows"]})
            android_evidence(f"{stage}", {"order": order, "shown": shown, "list": listed})
            return order, shown

        def expect_false(order, shown):
            """What CommCare shows where the comparison is false on every case."""
            if slot == "filter":
                assert order == [], order
                return
            assert sorted(order) == list(names), order
            if slot == "sort":
                assert order == list(reversed(names)), order
            elif slot == "column":
                assert shown == [""], shown
            else:
                # No tab's condition holds: Android's detail pager has no page at all
                # (``EntityDetailPagerAdapter.getItemCount`` counts the displayable tabs of a compound detail), where
                # Web Apps shows the whole detail as one (``EntityScreen.getLongDetailList``).
                assert shown == [], shown

        order, shown = observe_list("source")
        expect_false(order, shown)

        with hq_redis.shared(None), project.unit.committing(), also_granted(privileges.API_ACCESS), \
                api_rate_limits(project.unit):
            credential = operations.seed_api_user(project.unit, "moments@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, project.app_id, credential)
            data, media = retain.project_data_reads(author, project.app_id, credential)
        reading = retain.reading_input(answers, data, media, base(document.id), claims="full")
        [result] = retain.run_bundle([{
            "id": f"republish-moments-{slot}-{year}-android", "mode": "first-read", "input": reading,
            "emitApplication": {"appId": project.app_id, "domain": project.unit.domain},
        }])
        assert result["kind"] == "read", result.get("findings")
        application = result["application"]
        uploaded = operations.apply_upload(
            project.unit, nova_shaped_upload(application, application["name"], app_id=project.app_id),
        )
        assert uploaded.status == 200 and uploaded.response["success"], uploaded

        order, shown = observe_list("published")
        if not holds:
            expect_false(order, shown)
        elif slot == "filter":
            assert sorted(order) == list(names), order
        elif slot == "sort":
            assert order == list(names), order
        elif slot == "column":
            assert sorted(order) == list(names) and shown == [LATE], shown
        else:
            assert sorted(order) == list(names) and shown == [TAB], shown
