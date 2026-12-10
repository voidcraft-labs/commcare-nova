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


MOMENT = "now() > '2020-01-01T00:00:00.000Z'"
TAB = "Since 2020"
# What HQ stores in each slot.
SAVED = {"filter": MOMENT, "sort": f"if({MOMENT}, name, phone)", "tab": MOMENT}


def _sorting(config):
    return replace(config, flags=config.flags | {"SORT_CALCULATION_IN_CASE_LIST"})


def _save_tab(author, app_id, menu, columns):
    """The case detail saved as the Case Detail tab saves it, with one tab over every column whose display condition
    is ``MOMENT`` (``screen.js::serialize``, ``column.js``: a tab's ``header``, ``isTab``, ``starting_index``,
    ``relevant`` and ``has_nodeset``)."""
    tabs = [{"header": {"en": TAB}, "isTab": True, "starting_index": 0, "relevant": MOMENT, "has_nodeset": False}]
    pairs = [("type", json.dumps("case")), ("long", json.dumps(columns)), ("tabs", json.dumps(tabs))]
    with author.step(f"build:case-detail-tab:{menu}", json.dumps(pairs).encode()):
        module = operations.held_app(author.state, app_id).get_module(menu)
        body, content_type = ops.form_body(pairs)
        ops.post(author, "edit_module_detail_screens", [app_id, module.unique_id], body, content_type,
                 f"the case detail of menu {menu}")


@pytest.mark.parametrize("slot", ["filter", "sort", "tab"])
def test_web_apps_runs_nova_s_comparison_of_moments_in_each_list_slot(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, slot,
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
    with webapps_hq.authored_project(document, "A", configure=_sorting) as project:
        app = operations.held_app(project.unit, project.app_id)
        module = app.get_module(0)
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        columns = [column.to_json() for column in module.case_details.short.columns]
        if slot == "filter":
            save_list(author, project.app_id, 0, columns=columns, sort_elements=[], filter=MOMENT)
        elif slot == "sort":
            save_list(author, project.app_id, 0, columns=columns, sort_elements=[{
                "field": "", "type": "plain", "direction": "ascending", "blanks": "first",
                "display": "Moment order", "sort_calculation": SAVED["sort"],
            }])
        else:
            _save_tab(author, project.app_id, 0, [column.to_json() for column in module.case_details.long.columns])

        def stored(doc):
            menu = doc["modules"][0]["case_details"]
            if slot == "filter":
                return menu["short"]["filter"]
            if slot == "sort":
                return menu["short"]["sort_elements"][0]["sort_calculation"]
            return menu["long"]["tabs"][0]["relevant"]

        def observe(stage):
            with project.released(
                formplayer_runner, driver=editor_driver,
                saves=((pages.CASE_LIST, project.module_id(0)),), database=database,
            ) as release, release.run(f"moments-{slot}:{stage}"):
                text = stored(release.doc)
                web = apps.web(formplayer_runner, release)
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                response = web.navigate([str(titles.index("Patients"))])
                if screen_kind(response) == "commands":
                    response = web.navigate([*response["selections"], str(len(response["commands"]) - 1)])
                assert screen_kind(response) == "entities", response
                order = [entity["id"] for entity in response.get("entities") or []]
                shown = None
                if slot == "tab":
                    details = web.navigate([*response["selections"], by_name[0]], route="get_details")
                    shown = [detail.get("title") for detail in details.get("details") or []]
                evidence(f"moments-{slot}-{stage}", {"stored": text, "order": order, "details": shown})
                return text, order, shown

        text, order, shown = observe("source")
        assert text == SAVED[slot]
        if slot == "filter":
            assert order == []
        elif slot == "sort":
            assert order == list(reversed(by_name)), order
        else:
            assert sorted(order) == by_name and TAB not in shown, shown

        with hq_redis.shared(None), project.unit.committing(), also_granted(privileges.API_ACCESS), \
                api_rate_limits(project.unit):
            credential = operations.seed_api_user(project.unit, "moments@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, project.app_id, credential)
            data, media = retain.project_data_reads(author, project.app_id, credential)
        reading = retain.reading_input(answers, data, media, base(document.id), claims="full")
        [result] = retain.run_bundle([{
            "id": f"republish-moments-{slot}", "mode": "first-read", "input": reading,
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
        assert text != SAVED[slot] and "now()" in text and "substr(" in text, text
        if slot == "filter":
            assert sorted(order) == by_name, order
        elif slot == "sort":
            assert order == by_name, order
        else:
            assert sorted(order) == by_name and shown == [TAB], shown
