"""HQ retains legacy wording selected from a related record on the case list.

The current editor offers Translatable Text on calculations. HQ still reads
the older property-backed column through the import API, and generates its
header and wording under keys named for the relationship path.

The list sends a worker detail that no column loads. The first publish adds
one blank field after both authored columns, preserving the related heading.
"""

from proof.hq.configuration import Configuration
from proof.matrix import ops
from proof.matrix.bases import _pages
from proof.matrix.bases.case_lists import _column, save_list
from proof.matrix.bases.search import one_question_source
from proof.matrix.registry import Base


def build(authoring) -> str:
    from lxml import etree

    from corehq.apps.app_manager.models import MappingItem

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    app_id = _pages.new_app(authoring)
    _pages.rename_app(authoring, app_id, "Related case wording")
    _pages.new_case_module(authoring, app_id, name="Patients", case_type="patient")
    _pages.delete_form(authoring, app_id, 0, 0)
    ops.upload_form_source(authoring, app_id, 0, 0, one_question_source("note", "Visit note"), "visit")
    worker = "instance('commcaresession')/session/context/username"
    save_list(
        authoring, app_id, 0, columns=[_column("name", "Name")], sort_elements=[],
        lookup={
            "lookup_enabled": True, "lookup_name": "Find a patient", "lookup_action": "org.example.SCAN",
            "lookup_extras": [{"key": "worker", "value": worker}],
            "lookup_responses": [{"key": "patient_id"}],
        },
    )

    legacy = _column(
        "parent/village", "Parent village", format="translatable-enum",
        enum=[MappingItem(key="north", value={"en": "North village"})],
    )
    ops.set_json(authoring, app_id, "/modules/0/case_details/short/columns/-", legacy)
    with authoring.step("native-legacy-related-wording"):
        app = operations.held_app(authoring.state, app_id)
        strings = parse_app_strings(app.create_app_strings("en"))
        assert strings["m0.case_short.case_parent/village_2.header"] == "Parent village"
        assert strings["m0.case_short.case_parent/village_2.enum.knorth"] == "North village"
        suite = etree.fromstring(app.create_suite())
        assert suite.xpath("./detail[@id='m0_case_short']/lookup/extra[@key='worker']/@value") == [worker]
        assert suite.xpath("./entry/session/datum[@detail-select='m0_case_short']")
        assert not suite.xpath("./entry/instance[@id='commcaresession'] | ./menu/instance[@id='commcaresession']")
    return app_id


BASE = Base(
    id="hq-legacy-related-case-text",
    build=build,
    configuration=Configuration(flags=frozenset({"CASE_LIST_LOOKUP"})),
    exhibits=(
        "menus-and-case-lists/translatable-enum-on-a-column-that-is-not-a-calculated-property-relation-does",
        "menus-and-case-lists/lookup-extra-reads-unloaded-session",
    ),
)
