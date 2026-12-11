"""An HQ list whose effective calculated sort has an override in the Translation workbook."""

from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.bases import _pages
from proof.matrix.bases.case_lists import _column, save_list
from proof.matrix.bases.search import one_question_source
from proof.matrix.registry import Base


def build(authoring) -> str:
    from lxml import etree

    from corehq.apps.app_manager.xform_builder import XFormBuilder
    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    def registration(title):
        form = XFormBuilder(title)
        form.new_question("patient_name", "Patient name", "string")
        form.new_question("visits", "Visit count", "int")
        return form.tostring(xml_declaration=True).decode()

    app_id = _pages.new_app(authoring)
    _pages.rename_app(authoring, app_id, "Visit priority wording")
    _pages.new_case_module(authoring, app_id, name="Patients", case_type="patient")
    ops.upload_form_source(authoring, app_id, 0, 0, registration, "register a patient with a visit count")
    _pages.save_case_actions(
        authoring, app_id, 0, 0, name_path="/data/patient_name", updates={"visits": "/data/visits"},
    )
    ops.upload_form_source(authoring, app_id, 0, 1, one_question_source("note", "Visit note"), "follow-up")
    calculated_sort = {
        "field": "", "type": "int", "direction": "ascending", "blanks": "last",
        "sort_calculation": "visits + 1", "display": "Visit score",
    }
    save_list(
        authoring, app_id, 0, columns=[_column("name", "Name")], sort_elements=[
            {**calculated_sort, "display": "Earlier name"}, calculated_sort,
        ],
    )
    key, wording = "m0.case_short.case__3.header", "Visit priority"
    with authoring.step("build:upload-calculated-sort-wording"):
        ops.upload_commcare_translation(authoring.state, app_id, key, wording)
    with authoring.step("native-calculated-sort-wording"):
        app = operations.held_app(authoring.state, app_id)
        assert len(app.get_module(0).case_details.short.sort_elements) == 2
        assert parse_app_strings(app.create_app_strings("en"))[key] == wording
        suite = etree.fromstring(app.create_suite())
        assert suite.xpath(
            "//detail[@id='m0_case_short']/field/header/text/locale[@id=$key]", key=key,
        ), key
    return app_id


BASE = Base(
    id="hq-calculated-sort-wording",
    build=build,
    configuration=Configuration(flags=frozenset({"SORT_CALCULATION_IN_CASE_LIST"})),
    exhibits=("application-and-settings/translations-generated-wording",),
    vellum=((0, 0), (0, 1)),
)
