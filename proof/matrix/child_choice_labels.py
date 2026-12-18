"""One Status column reads a household on Results and a member on the Members tab.

HQ's details.py::_get_detail_tab_nodeset changes the row. TranslatableEnum._make_xpath
binds the same variable name to a different locale on each screen. Editing the shared
header after the first publish must keep both bindings and change both headings.
"""

import json
from dataclasses import replace

from proof.checks import parity
from proof.editors import pages
from proof.hq import operations
from proof.hq.conftest import nova_shaped_upload
from proof.matrix import retain
from proof.matrix.registry import base
from proof.matrix.search_address_publication import saved_receiver_source
from proof.matrix.search_worker_pattern import matched_search_read
from proof.observe import casedata
from proof.webapps import hq as webapps_hq


def _setup(project):
    from corehq.apps.app_manager.models import DetailColumn, DetailTab, MappingItem

    def status(expression, *labels):
        return DetailColumn(
            model="case", field=expression, format="translatable-enum", useXpathExpression=True,
            header={"en": "Status"},
            enum=[MappingItem(key=f"nova_text_{i:010d}", value={"en": label}) for i, label in enumerate(labels)],
        )

    with project.unit.committing():
        app = operations.held_app(project.unit, project.app_id)
        app.cloudcare_enabled = True
        pair = app.get_module(0).case_details
        pair.short.columns = [status(
            "if(condition_level = 'well', $nova_text_0000000000, "
            "if(condition_level = 'sick', $nova_text_0000000001, condition_level))", "Well", "Sick",
        )]
        pair.long.columns = [
            DetailColumn(model="case", field="name", format="plain", header={"en": "Household"}),
            DetailColumn(model="case", field="name", format="plain", header={"en": "Member"}),
            status("if(condition_level = 'well', $nova_text_0000000000, condition_level)", "Complete"),
        ]
        pair.long.tabs = [
            DetailTab.wrap({"starting_index": 0, "isTab": True, "header": {"en": "Household"}}),
            DetailTab.wrap({"starting_index": 1, "isTab": True, "header": {"en": "Members"},
                            "has_nodeset": True, "nodeset_case_type": "member"}),
        ]
        app.save()

    seed = casedata.document_case_database(project.document)
    sample = next(case for case in seed.cases if case.case_type == "household")
    family = replace(sample, case_id="family", name="Cedar", properties=(("condition_level", "well"),))
    member = replace(family, case_id="member", name="Juniper", case_type="member",
                     indices=(("parent", "household", family.case_id, "child"),))
    return replace(seed, cases=(family, member))


def _check_labels(source, reading):
    # Count each physical mapping independently, even after Nova joins the two fields.
    prefix = "/modules/0/case_details/"
    expected = {
        f"{prefix}short/columns/0/enum/0/value": "Well",
        f"{prefix}short/columns/0/enum/1/value": "Sick",
        f"{prefix}long/columns/2/enum/0/value": "Complete",
    }
    found = parity.source_uses(json.loads(source["source"]["body"]))
    assert {use.where: use.at.value["en"] for use in found.uses
            if use.key == "schema:MappingItem.value" and use.where.startswith(prefix)} == expected
    claims = parity.records_of(reading["claims"])
    assert sorted(record.where for record in claims
                  if record.artifact == "app.json" and record.key == "schema:MappingItem.value"
                  and record.entry == "menus-and-case-lists/21-translatable-enum-authored"
                  and record.standing == "held" and record.where.startswith(prefix)) == sorted(expected)
    if "firstPublishPlaces" in reading:
        # No review can explain a changed mapping or header as a first-publish rewrite.
        assert not [
            (change["id"], place) for change in reading["firstPublishPlaces"] for place in change["places"]
            if place.startswith(("/menu/0/case_details/short/columns/0", "/menu/0/case_details/long/columns/2"))
        ], reading["firstPublishPlaces"]


def exercise_child_labels(document, driver, runner, worker):
    original_app = base(document.id)

    def enable_web_apps(config):
        return replace(config, privileges=config.privileges | {"CLOUDCARE"})

    with webapps_hq.authored_project(document, "A", configure=enable_web_apps) as project:
        unit, app_id = project.unit, project.app_id
        database = _setup(project)

        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules]

        original = identities()

        def save():
            for section in (pages.CASE_LIST, pages.CASE_DETAIL):
                saved = pages.fresh_section_save(driver, unit, section, app_id, original[0][0])
                assert saved.save and saved.save.status == 200 and not saved.refused, saved
            assert identities() == original

        save()
        target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
        with saved_receiver_source(project) as (author, credential, source):
            for stage in ("source", "published", "edited"):
                header = "Current status" if stage == "edited" else "Status"
                source["declaration"] = {"runsOnlyOn": None, "splitDatetime": False}
                source["appId"] = f"{document.id}-labels-{stage}"
                [read] = retain.run_bundle([{
                    "id": f"child-labels-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
                }])
                assert read["kind"] == "read", read.get("findings", read)
                assert read["declaration"] == source["declaration"]
                assert [change["id"] for change in read["firstPublishPlaces"]] == read["firstPublish"]
                _check_labels(source, read)
                fresh = read["document"]["doc"]
                assert fresh["appId"] == source["appId"]
                menu = fresh["moduleOrder"][0]
                listing = fresh["modules"][menu]["caseListConfig"]
                [column] = [item for item in listing["columns"] if item.get("field") == "condition_level"]
                assert column["kind"] == "plain" and column["header"] == header, column
                assert listing["detailTabs"][1]["rowSource"] == {"kind": "children", "caseType": "member"}
                if stage == "source":
                    edit = {"kind": "updateColumn", "moduleUuid": menu, "uuid": column["uuid"],
                            "column": {"kind": "plain", "field": "condition_level", "header": "Current status"}}
                else:
                    assert fresh["appId"] != adopted["doc"]["appId"]
                    assert menu != edit["moduleUuid"] and column["uuid"] != edit["uuid"]
                    read = matched_search_read(
                        f"child-labels-{stage}-matched", source, adopted,
                        publish={**target, "mutations": [edit]} if stage == "published" else None,
                    )
                    _check_labels(source, read)
                with project.released(runner, database=database, label=f"child-labels-{stage}") as release:
                    worker(release, stage, header)
                if stage == "edited":
                    break
                adopted, app = read["document"], read["application"]
                with author.step(f"publish-child-labels:{stage}"):
                    result = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id))
                assert result.status == 200 and result.response["success"] and result.response["app_id"] == app_id, result
                save()
                answers = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, data, media, original_app, claims="full")
