"""An HQ registration uses a Project table, restored services, and a case write."""

from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.bases import _pages, lookups
from proof.matrix.registry import Base

SITES = {"tag": "visit_sites", "fields": ["code", "name"],
         "rows": [["north", "North clinic"], ["south", "South clinic"]]}
SERVICE_ROWS = "instance('casedb')/casedb/case[work_site = /data/site]"


def form_source(name):
    from corehq.apps.app_manager.xform_builder import XFormBuilder

    form = XFormBuilder(name)
    form.new_question("visit_name", "Visit name", "string")
    lookups.lookup_select(form, "site", "Clinic", SITES["tag"], value_field="code")
    lookups.lookup_select(form, "service", "Service", SITES["tag"], value_field="code")
    lookups.declare_instance(form, "casedb", "jr://instance/casedb")
    lookups.declare_instance(form, "item-list:visit_sites", "jr://fixture/item-list:visit_sites")
    return form.tostring(xml_declaration=True).decode("utf-8")


def build(authoring):
    app_id = _pages.new_app(authoring)
    _pages.rename_app(authoring, app_id, "Service visits")
    _pages.turn_web_apps_on(authoring, app_id)
    lookups.make_tables(authoring, [SITES])
    _pages.new_case_module(authoring, app_id, name="Visits", case_type="visit")
    _pages.delete_form(authoring, app_id, 0, 1)
    ops.upload_form_source(authoring, app_id, 0, 0, form_source, "service-visit-source")
    with authoring.step("build:advanced-case-choices"):
        body, content_type = ops.form_body([("advanced_itemsets", "on")])
        ops.post(authoring, "edit_add_ons", [app_id], body, content_type, "the advanced itemset add-on")
    for edit in [
        {"way": "itemset-query", "value": SERVICE_ROWS},
        {"way": "itemset-property", "property": "labelRef", "value": "case_name"},
        {"way": "itemset-property", "property": "valueRef", "value": "service_code"},
        {"way": "itemset-property", "property": "sortRef", "value": "service_code"},
    ]:
        ops.builder_save(authoring, app_id, 0, 0, edit={**edit, "path": "/data/service"})
    reopened = ops.builder_save(authoring, app_id, 0, 0)
    assert not reopened.question_errors(), reopened.question_errors()
    _pages.save_case_actions(authoring, app_id, 0, 0, name_path="/data/visit_name",
                             updates={"work_site": "/data/site", "service_code": "/data/service"})
    return app_id


BASE = Base(
    id="hq-service-visits",
    build=build,
    configuration=Configuration(privileges=frozenset({"CLOUDCARE", "LOOKUP_TABLES"})),
    exhibits=("questions/queried-worker-choice-rows", "questions/itemset-label-value-refs-to-lookup-fields",
              "forms-and-case-writes/open-case-name-update-question-path"),
    vellum=((0, 0),),
)
