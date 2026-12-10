"""A moment ordered against a moment in a case list's filter, its calculated sort and a Details tab, in Web Apps.

HQ's Case List tab saves ``now() > '2020-01-01T00:00:00.000Z'`` into one slot of the ``hq-case-lists`` Patients
menu: the list's filter, a calculated sort ``if(<it>, name, phone)``, or the display condition of the one Details
tab. Core evaluates each slot with one XPath evaluator, per case: the filter as the nodeset's predicate
(``EntityScreenHelper.java::initEntities``), a sort key in the case's own context (``NodeEntityFactory.getEntity``,
``Text.evaluate``), and a tab's condition at the chosen case (``Detail.getDisplayableChildDetails`` through
``EntityScreen.getLongDetailList``, which shows the whole detail when no tab's condition holds). HQ's text orders
``now()``'s day count against a text Core reads as NaN (``XPathCmpExpr.evalRaw``, ``FunctionUtils.toNumeric``), so
the comparison is false on every case: the list is empty, its order is the phones', and Details shows no tab.

Nova reads the slot as its comparison of moments and its first publish prints the moments in microseconds
(``instant-comparison``, ``proof/first-publish-changes.json``). Republished, the comparison holds after 2020, as
Nova's Preview computes it (``caseListOrder.postgres.test.ts``, ``caseDataBinding.postgres.test.ts``,
``chosenCaseFilter``): every case is listed, the list orders by name, and Details shows the tab. The plausible
failures: a slot whose printed comparison Core evaluates otherwise than Nova (a list order or a tab Nova's Preview
does not show), or a reading of the slot that stops.

Each slot is walked with two moments: 2020, which Nova's print holds today, and 2999, which it does not. Published,
the 2999 comparison is false as HQ's text was: the list is empty, its order is the phones', Details shows the whole
detail and no tab alone, and the conditional column shows nothing. HQ's text is false on every case for both, so the
two walks differ only after the publish: Nova's print answers the comparison both ways, as Preview does.

A conditional column's condition (``conditional-enum``) is walked too: its cell shows ``Late`` where the condition
holds and nothing where none does (``detail_screen.py::ConditionalEnum``), so at the source the cell is blank on every
case, and published it is ``Late`` on every case for 2020 and blank for 2999.
"""

import json
from dataclasses import replace

import pytest

from proof.editors import pages
from proof.formplayer import apps
from proof.formplayer.walk import screen_kind
from proof.hq import operations, redis as hq_redis
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, retain
from proof.matrix.authoring import Authoring
from proof.matrix.registry import base
from proof.observe import casedata
from proof.webapps import hq as webapps_hq


# A moment Nova's print holds today, and one it does not.
MOMENTS = {"2020": "now() > '2020-01-01T00:00:00.000Z'", "2999": "now() > '2999-01-01T00:00:00.000Z'"}
TAB = "Since then"
COLUMN = "Due"
LATE = "Late"


def _saved(slot, moment):
    """What HQ stores in ``slot`` for ``moment``."""
    return f"if({moment}, name, phone)" if slot == "sort" else moment


def _sorting(config):
    return replace(config, flags=config.flags | {"SORT_CALCULATION_IN_CASE_LIST"})


def _save_tab(author, app_id, menu, columns, moment):
    """The case detail saved as the Case Detail tab saves it, with one tab over every column whose display condition
    is ``moment`` (``screen.js::serialize``, ``column.js``: a tab's ``header``, ``isTab``, ``starting_index``,
    ``relevant`` and ``has_nodeset``)."""
    tabs = [{"header": {"en": TAB}, "isTab": True, "starting_index": 0, "relevant": moment, "has_nodeset": False}]
    pairs = [("type", json.dumps("case")), ("long", json.dumps(columns)), ("tabs", json.dumps(tabs))]
    with author.step(f"build:case-detail-tab:{menu}", json.dumps(pairs).encode()):
        module = operations.held_app(author.state, app_id).get_module(menu)
        body, content_type = ops.form_body(pairs)
        ops.post(author, "edit_module_detail_screens", [app_id, module.unique_id], body, content_type,
                 f"the case detail of menu {menu}")


def _conditional_column(columns, moment):
    """The list's columns with its Village column made a conditional column headed ``COLUMN`` that shows ``LATE``
    where ``moment`` holds (the Case List tab's ``conditional-enum`` format, each key a condition)."""
    found = [dict(column) for column in columns]
    [village] = [i for i, column in enumerate(found) if column.get("field") == "village"]
    found[village] = {
        **found[village], "header": {"en": COLUMN}, "format": "conditional-enum",
        "enum": [{"key": moment, "value": {"en": LATE}, "alt_text": {}, "doc_type": "MappingItem"}],
    }
    return found, village


@pytest.mark.parametrize("year", sorted(MOMENTS))
@pytest.mark.parametrize("slot", ["filter", "sort", "tab", "column"])
def test_web_apps_runs_nova_s_comparison_of_moments_in_each_list_slot(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, slot, year,
):
    from corehq import privileges

    from proof.matrix.bases.case_lists import save_list

    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    sample = next(case for case in database.cases if case.case_type == "patient")
    # The names order the cases 0, 1, 2; their phones order them 2, 1, 0.
    patients = tuple(
        replace(
            sample, case_id=f"moment-patient-{i}", name=name,
            properties=tuple(pair for pair in sample.properties if pair[0] != "phone") + (("phone", phone),),
        )
        for i, (name, phone) in enumerate((("Ash", "3"), ("Birch", "2"), ("Cedar", "1")))
    )
    database = replace(database, cases=patients)
    by_name = [case.case_id for case in patients]
    moment = MOMENTS[year]
    saved = _saved(slot, moment)
    holds = year == "2020"
    with webapps_hq.authored_project(document, "A", configure=_sorting) as project:
        app = operations.held_app(project.unit, project.app_id)
        module = app.get_module(0)
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in module.case_details.short.columns]
        village = None
        if slot == "filter":
            save_list(author, project.app_id, 0, columns=columns, sort_elements=[], filter=moment)
        elif slot == "sort":
            save_list(author, project.app_id, 0, columns=columns, sort_elements=[{
                "field": "", "type": "plain", "direction": "ascending", "blanks": "first",
                "display": "Moment order", "sort_calculation": saved,
            }])
        elif slot == "column":
            conditional, village = _conditional_column(columns, moment)
            save_list(author, project.app_id, 0, columns=conditional, sort_elements=[])
        else:
            _save_tab(
                author, project.app_id, 0, [column.to_json() for column in module.case_details.long.columns], moment,
            )

        def stored(doc):
            menu = doc["modules"][0]["case_details"]
            if slot == "filter":
                return menu["short"]["filter"]
            if slot == "sort":
                return menu["short"]["sort_elements"][0]["sort_calculation"]
            if slot == "column":
                return menu["short"]["columns"][village]["enum"][0]["key"]
            return menu["long"]["tabs"][0]["relevant"]

        def observe(stage):
            with project.released(
                formplayer_runner, driver=editor_driver,
                saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
            ) as release, release.run(f"moments-{slot}-{year}:{stage}"):
                text = stored(release.doc)
                web = apps.web(formplayer_runner, release)
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                response = web.navigate([str(titles.index("Patients"))])
                if screen_kind(response) == "commands":
                    response = web.navigate([*response["selections"], str(len(response["commands"]) - 1)])
                assert screen_kind(response) == "entities", response
                entities = response.get("entities") or []
                order = [entity["id"] for entity in entities]
                shown = None
                if slot == "tab":
                    details = web.navigate([*response["selections"], by_name[0]], route="get_details")
                    shown = [detail.get("title") for detail in details.get("details") or []]
                elif slot == "column":
                    [at] = [i for i, header in enumerate(response.get("headers") or []) if header == COLUMN]
                    shown = sorted({entity["data"][at] or "" for entity in entities})
                evidence(f"moments-{slot}-{year}-{stage}", {
                    "stored": text, "order": order, "shown": shown, "response": response,
                })
                return text, order, shown

        def expect_false(order, shown):
            """What CommCare shows where the comparison is false on every case."""
            if slot == "filter":
                assert order == [], order
                return
            assert sorted(order) == by_name, order
            if slot == "sort":
                assert order == list(reversed(by_name)), order
            elif slot == "column":
                assert shown == [""], shown
            else:
                # No tab's condition holds: the whole detail, as one, under its own title
                # (``EntityScreen.getLongDetailList``).
                assert len(shown) == 1 and shown[0] and shown[0] != TAB, shown

        text, order, shown = observe("source")
        assert text == saved
        expect_false(order, shown)

        with hq_redis.shared(None), project.unit.committing(), also_granted(privileges.API_ACCESS), \
                api_rate_limits(project.unit):
            credential = operations.seed_api_user(project.unit, "moments@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, project.app_id, credential)
            data, media = retain.project_data_reads(author, project.app_id, credential)
        reading = retain.reading_input(answers, data, media, base(document.id), claims="full")
        [result] = retain.run_bundle([{
            "id": f"republish-moments-{slot}-{year}", "mode": "first-read", "input": reading,
            "emitApplication": {"appId": project.app_id, "domain": project.unit.domain},
        }])
        assert result["kind"] == "read", result.get("findings")
        application = result["application"]
        uploaded = operations.apply_upload(
            project.unit, nova_shaped_upload(application, application["name"], app_id=project.app_id),
        )
        assert uploaded.status == 200 and uploaded.response["success"], uploaded

        text, order, shown = observe("published")
        # Nova's print: the two moments in microseconds, no longer HQ's text.
        assert text != saved and "now()" in text and "substr(" in text, text
        if not holds:
            expect_false(order, shown)
        elif slot == "filter":
            assert sorted(order) == by_name, order
        elif slot == "sort":
            assert order == by_name, order
        elif slot == "column":
            assert sorted(order) == by_name and shown == [LATE], shown
        else:
            assert sorted(order) == by_name and shown == [TAB], shown
