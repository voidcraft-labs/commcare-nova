"""A detail tab whose display condition or row filter is blank never reaches Nova: HQ serves no such key.

HQ's own Case Detail page, saving tabs it loaded with no condition, stores no ``relevant`` at all. A blank
``relevant`` or ``nodeset_filter`` stored on a tab is not served either: both are
``StringProperty(exclude_if_none=True)`` of ``DetailTab`` (``models/case_list.py``), and HQ's source read
(``views/apps.py::app_source``, ``export_json``) serves what the stored app wraps to. The walk saves the
``hq-case-lists`` Patients detail with two tabs through the page in Chromium, then stores ``""`` in both keys of
both tabs, and checks HQ's source read, which is what Nova reads, holds neither. Both tabs show in Web Apps on every
case before and after Nova reads the app and publishes it back, as HQ's build writes no condition for them
(``suite_xml/sections/details.py``: ``if tab.relevant``).

The plausible failures: a blank key HQ serves after all, which the reader does not claim (it would stop at
``schema:DetailTab.relevant`` or ``schema:DetailTab.nodeset_filter``), or a publish that changes which tabs a
worker sees.
"""

import json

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

TABS = ["Patient", "More"]


def test_hq_serves_no_blank_tab_condition_and_web_apps_shows_both_tabs_before_and_after_nova_publishes(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    from corehq import privileges

    document = formplayer_documents["hq-case-lists"]
    database = casedata.document_case_database(document)
    [patient, *_] = [case for case in database.cases if case.case_type == "patient"]
    with webapps_hq.authored_project(document, "A") as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        ops.set_json(author, project.app_id, "/modules/0/case_details/long/tabs", [
            # As the page's own earlier save left them: it loads a tab as one only with ``isTab``.
            {"doc_type": "DetailTab", "header": {"en": TABS[0]}, "isTab": True, "starting_index": 0,
             "has_nodeset": False},
            {"doc_type": "DetailTab", "header": {"en": TABS[1]}, "isTab": True, "starting_index": 3,
             "has_nodeset": False},
        ])
        saved = pages.fresh_section_save(
            editor_driver, project.unit, pages.CASE_DETAIL, project.app_id, project.module_id(0), unit=project.unit,
        )
        assert saved.save is not None and saved.save.status == 200 and not saved.refused, saved.alerts
        stored = operations.held_app(project.unit, project.app_id).get_module(0).case_details.long.tabs
        evidence("stored-tabs", [tab.to_json() for tab in stored])
        assert [tab.header["en"] for tab in stored] == TABS
        # The page's own save of tabs with no condition stores none.
        assert [tab.relevant for tab in stored] == [None, None], [tab.to_json() for tab in stored]
        for index in range(len(TABS)):
            for key in ("relevant", "nodeset_filter"):
                ops.set_json(author, project.app_id, f"/modules/0/case_details/long/tabs/{index}/{key}", "")

        def observe(stage):
            with project.released(formplayer_runner, database=database) as release, \
                    release.run(f"blank-tab-conditions:{stage}"):
                web = apps.web(formplayer_runner, release)
                top = web.navigate()
                titles = [command["displayText"] for command in top["commands"]]
                response = web.navigate([str(titles.index("Patients"))])
                if screen_kind(response) == "commands":
                    response = web.navigate([*response["selections"], str(len(response["commands"]) - 1)])
                assert screen_kind(response) == "entities", response
                details = web.navigate([*response["selections"], patient.case_id], route="get_details")
                shown = [detail.get("title") for detail in details.get("details") or []]
                tabs = release.doc["modules"][0]["case_details"]["long"]["tabs"]
                evidence(f"details-{stage}", {"shown": shown, "tabs": tabs})
                return shown

        assert observe("source") == TABS

        with hq_redis.shared(None), project.unit.committing(), also_granted(privileges.API_ACCESS), \
                api_rate_limits(project.unit):
            credential = operations.seed_api_user(project.unit, "blank-tabs@example.invalid", edit_locations=True)
            answers = retain.app_reads(author, project.app_id, credential)
            data, media = retain.project_data_reads(author, project.app_id, credential)
        # What Nova reads: HQ's source read of the app (``views/apps.py::app_source``) serves neither blank key.
        served = json.loads(answers["source"].body)["modules"][0]["case_details"]["long"]["tabs"]
        evidence("served-tabs", served)
        assert [tab["header"]["en"] for tab in served] == TABS, served
        assert not any(key in tab for tab in served for key in ("relevant", "nodeset_filter")), served
        reading = retain.reading_input(answers, data, media, base(document.id), claims="full")
        [result] = retain.run_bundle([{
            "id": "republish-blank-tab-conditions", "mode": "first-read", "input": reading,
            "emitApplication": {"appId": project.app_id, "domain": project.unit.domain},
        }])
        assert result["kind"] == "read", result.get("findings")
        application = result["application"]
        uploaded = operations.apply_upload(
            project.unit, nova_shaped_upload(application, application["name"], app_id=project.app_id),
        )
        assert uploaded.status == 200 and uploaded.response["success"], uploaded

        assert observe("published") == TABS
