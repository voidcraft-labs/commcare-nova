"""Detail tabs whose stored display condition is blank, read by Nova and published back, in Web Apps.

HQ's build writes a tab's condition only for a text that is not blank (``suite_xml/sections/details.py``:
``if tab.relevant``), so a tab whose ``relevant`` is ``""`` shows on every case. HQ's own Case Detail page, saving
tabs it loaded with no condition, stores no ``relevant`` at all: the walk saves the ``hq-case-lists`` Patients detail
through the page in Chromium and checks that first. A blank ``relevant`` is still a value HQ keeps and serves
(``DetailTab.relevant`` is a ``StringProperty``, and ``views/apps.py::app_source`` serves ``to_json``), so the walk
then stores ``""`` on both tabs, checks HQ's source read serves it, and reads Details in Web Apps before and after
Nova reads the app and publishes it back.

The plausible failures: a reading that stops on the blank key (``unrecognized`` at ``schema:DetailTab.relevant``,
as it did before the reader claimed it), or a publish that changes which tabs a worker sees.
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


def test_web_apps_shows_both_tabs_saved_with_blank_conditions_before_and_after_nova_publishes(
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
            ops.set_json(author, project.app_id, f"/modules/0/case_details/long/tabs/{index}/relevant", "")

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
        # What Nova reads: HQ's source read of the app (``views/apps.py::app_source``) serves the blank key.
        served = json.loads(answers["source"].body)["modules"][0]["case_details"]["long"]["tabs"]
        evidence("served-tabs", served)
        assert [tab.get("relevant") for tab in served] == ["", ""], served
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
