"""A cross-type case itemset authored in Vellum filters the worker's restored records."""

import pytest
from lxml import etree

from proof.editors.conftest import corpus_document, write_evidence
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_lookup_tags import _opened, _questions
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish

QUERY = "instance('casedb')/casedb/case[survey_ready = 'yes']"


def _case(case_id, case_type, label, ready, *, phase="pending", owner_id=casedata.USER_ID):
    stamp = "2025-12-01T08:00:00.000Z"
    return casedata.CaseRecord(
        case_id, case_type, label, owner_id, stamp, stamp, None, (("survey_ready", ready), ("survey_phase", phase)),
    )


def _database():
    return casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        _case("ready-clinic", "clinic", "North clinic", "yes"),
        _case("waiting-clinic", "clinic", "Riverside clinic", "no"),
        _case("pending-clinic", "clinic", "Review clinic", "pending"),
        _case("ready-outpost", "outpost", "Hill outpost", "yes", phase="done"),
        _case("private-outpost", "outpost", "Private outpost", "yes", owner_id="another-worker"),
    ))


def _worker(unit, app_id, document, runner, label, *, select=None, database=None, prepare_cases=None):
    with formplayer.serve(unit, document, app_id, runner=runner, label=label,
                          database=database or _database()) as served, served.run(label):
        if prepare_cases is not None:
            with unit.committing():
                prepare_cases(served.domain)
        web = apps.web(runner, served)
        screen = _opened(web)
        assert screen_kind(screen) == "form", screen
        district, = [q for q in _questions(screen["tree"]) if q.get("binding") == "/data/district"]
        result = {"choices": district["choices"]}
        if select is not None:
            index = district["choices"].index(select) + 1
            start = len(served.hq.submissions)
            reply = web.submit(screen["session_id"], {district["ix"]: index})
            assert reply.get("status") == "success", reply
            submission, = served.hq.submissions[start:]
            result["submitted"] = etree.fromstring(submission.instance).findtext("{*}district")
        return result


@pytest.mark.parametrize(("change", "tail", "choices", "selected", "saved_id"), [
    pytest.param("itemset_filters_available_cases_by_survey_readiness", "",
                 ["Hill outpost", "North clinic"], "Hill outpost", "ready-outpost", id="one-value"),
    pytest.param("itemset_filters_available_cases_by_multiple_values", " or survey_ready = 'pending'",
                 ["Hill outpost", "North clinic", "Review clinic"], "Review clinic", "pending-clinic", id="either-value"),
    pytest.param("itemset_requires_multiple_available_case_properties", " and survey_phase = 'pending'",
                 ["North clinic"], "North clinic", "ready-clinic", id="both-properties"),
])
def test_vellum_filters_available_cases_by_survey_readiness(
    hq, editor_driver, formplayer_runner, change, tail, choices, selected, saved_id,
):
    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("case-itemset:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        with unit.fork():
            named_change("itemset_over_cases")(authoring, app_id)
            unfiltered = _worker(unit, app_id, document, formplayer_runner, "unfiltered-survey-cases")

        run = named_change(change)(authoring, app_id)
        root = etree.fromstring(run.stored_source.encode())
        itemset, = root.xpath("//*[local-name()='select1' and @ref='/data/district']/*[local-name()='itemset']")
        source = {
            "nodeset": itemset.get("nodeset"),
            "label": itemset.xpath("./*[local-name()='label']/@ref"),
            "value": itemset.xpath("./*[local-name()='value']/@ref"),
            "instance": root.xpath("//*[local-name()='instance' and @id='casedb']/@src"),
        }
        assert source == {
            "nodeset": QUERY.replace("]", tail + "]"), "label": ["case_name"], "value": ["@case_id"], "instance": ["jr://instance/casedb"],
        }
        filtered = _worker(
            unit, app_id, document, formplayer_runner, "survey-ready-cases", select=selected,
        )

    write_evidence("case-itemset-survey-readiness", {"source": source, "unfiltered": unfiltered, "filtered": filtered})
    assert sorted(unfiltered["choices"]) == ["Hill outpost", "North clinic", "Review clinic", "Riverside clinic"]
    assert sorted(filtered["choices"]) == choices
    assert filtered["submitted"] == saved_id


@pytest.mark.parametrize("projection", ["phase", "restored-owner", "trimmed-phase", "stored-case-id", "padded-case-id", "unassigned-parent",
                                        "explicit-child-label", "explicit-child-sort", "relative-label", "relative-sort",
                                        "current-label", "current-sort", "current-value", "grouped-current-label"])
def test_cross_type_choices_display_and_sort_independent_case_properties(hq, editor_driver, formplayer_runner, projection):
    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("case-itemset:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("cross_type_case_choice_columns")(authoring, app_id)
        label_ref = {"restored-owner": "userid", "unassigned-parent": "userid", "stored-case-id": "case-id", "padded-case-id": "case-id"}.get(projection, "survey_phase")
        if projection == "explicit-child-label":
            label_ref = "child::survey_phase"
        elif projection == "relative-label":
            label_ref = "./survey_phase"
        elif projection == "current-label":
            label_ref = "current()/survey_phase"
        elif projection == "grouped-current-label":
            label_ref = "(current())/survey_phase"
        sort_ref = {
            "trimmed-phase": "survey_phase", "explicit-child-sort": "child::case_name", "relative-sort": "./case_name",
            "current-sort": "current()/case_name",
        }.get(projection, "case_name")
        value_ref = "current()/@case_id" if projection == "current-value" else "@case_id"
        if projection != "phase":
            if projection == "current-value":
                property_ref, edited_ref = "valueRef", value_ref
            elif projection == "trimmed-phase" or projection.endswith("-sort"):
                property_ref, edited_ref = "sortRef", sort_ref
            else:
                property_ref, edited_ref = "labelRef", label_ref
            edited = ops.builder_save(authoring, app_id, 0, 0, edit={
                "way": "itemset-property", "path": "/data/district", "property": property_ref,
                "value": edited_ref,
            })
            assert not edited.question_errors(), edited.question_errors()
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert not reopened.question_errors(), reopened.question_errors()
        itemset, = etree.fromstring(reopened.stored_source.encode()).xpath(
            "//*[local-name()='select1' and @ref='/data/district']/*[local-name()='itemset']"
        )
        assert itemset.get("nodeset") == QUERY
        assert [(etree.QName(child).localname, child.get("ref")) for child in itemset] == [
            ("label", label_ref), ("value", value_ref), ("sort", sort_ref),
        ]
        database = _database()
        if projection == "trimmed-phase":
            from dataclasses import replace
            labels = {"ready-clinic": " Zebra ", "ready-outpost": "Apple"}
            database = replace(database, cases=tuple(
                replace(case, properties=tuple(
                    (key, labels[case.case_id] if key == "survey_phase" else value)
                    for key, value in case.properties
                )) if case.case_id in labels else case for case in database.cases
            ))
        if projection in ("stored-case-id", "padded-case-id"):
            from dataclasses import replace
            database = replace(database, cases=tuple(
                replace(case, properties=(*case.properties, ("case-id", "paper-code")),
                        case_id=" record-7 " if projection == "padded-case-id" else case.case_id)
                if case.case_id == "ready-clinic" else case for case in database.cases
            ))
        prepare_cases = None
        if projection == "unassigned-parent":
            from dataclasses import replace
            from corehq.form_processor.models import CommCareCase
            database = replace(database, cases=tuple(
                replace(case, indices=(("parent", "clinic", "ready-clinic", "child"),))
                if case.case_id == "ready-outpost" else case for case in database.cases
            ))
            def prepare_cases(domain):
                # Seed a historical unassigned parent, then let HQ choose and serialize the worker's restore.
                parent = CommCareCase.objects.get_case("ready-clinic", domain)
                parent.owner_id = ""
                parent.modified_by = "last-editing-worker"
                parent.save(update_fields=["owner_id", "modified_by"])
        choices, selected, submitted = {
            "phase": (["done", "pending"], "pending", "ready-clinic"),
            "restored-owner": ([casedata.USER_ID, casedata.USER_ID], casedata.USER_ID, "ready-outpost"),
            "trimmed-phase": (["Apple", "Zebra"], "Zebra", "ready-clinic"),
            "stored-case-id": (["", "ready-clinic"], "ready-clinic", "ready-clinic"),
            "padded-case-id": (["", " record-7 "], " record-7 ", " record-7 "),
            "unassigned-parent": ([casedata.USER_ID, "last-editing-worker"], "last-editing-worker", "ready-clinic"),
            "explicit-child-label": (["done", "pending"], "pending", "ready-clinic"),
            "explicit-child-sort": (["done", "pending"], "pending", "ready-clinic"),
            "relative-label": (["done", "pending"], "pending", "ready-clinic"),
            "relative-sort": (["done", "pending"], "pending", "ready-clinic"),
            "current-label": (["done", "pending"], "pending", "ready-clinic"),
            "grouped-current-label": (["done", "pending"], "pending", "ready-clinic"),
            "current-sort": (["done", "pending"], "pending", "ready-clinic"),
            "current-value": (["done", "pending"], "pending", "ready-clinic"),
        }[projection]
        observed = _worker(unit, app_id, document, formplayer_runner, f"cross-type-label-sort-{projection}",
                           select=selected, database=database, prepare_cases=prepare_cases)
        assert observed == {"choices": choices, "submitted": submitted}
        write_evidence(f"cross-type-case-choice-order-{projection}", observed)
        if "current-" in projection:
            from dataclasses import replace
            from types import SimpleNamespace

            from proof.editors.test_first_advanced_parent_write import republish_linked_form
            from proof.matrix.registry import base

            original = operations.held_app(unit, app_id).modules[0].forms[0]
            republish_linked_form(
                authoring,
                replace(base(document.id), configuration=document.exports["minimum"].configuration.hq()),
                app_id, 0, 0, SimpleNamespace(id=f"case-choice-{projection}"),
            )
            after = operations.held_app(unit, app_id).modules[0].forms[0]
            assert (after.unique_id, after.xmlns) == (original.unique_id, original.xmlns)
            assert _worker(
                unit, app_id, document, formplayer_runner, f"{projection}-reopened",
                select=selected, database=database, prepare_cases=prepare_cases,
            ) == observed


@pytest.mark.parametrize("projection", ["labelRef", "sortRef"])
def test_external_id_attribute_and_child_give_the_worker_the_same_case_choices(
    hq, editor_driver, formplayer_runner, projection,
):
    from dataclasses import replace

    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    database = _database()
    database = replace(database, cases=tuple(
        replace(case, external_id={"ready-clinic": "Zulu", "ready-outpost": "alpha"}.get(case.case_id))
        for case in database.cases
    ))
    observed = {}
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("case-itemset:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("cross_type_case_choice_columns")(authoring, app_id)
        for name, ref in (("attribute", "@external_id"), ("child", "external_id")):
            edited = ops.builder_save(authoring, app_id, 0, 0, edit={
                "way": "itemset-property", "path": "/data/district", "property": projection, "value": ref,
            })
            assert not edited.question_errors(), edited.question_errors()
            reopened = ops.builder_save(authoring, app_id, 0, 0)
            assert not reopened.question_errors(), reopened.question_errors()
            carrier = "label" if projection == "labelRef" else "sort"
            refs = etree.fromstring(reopened.stored_source.encode()).xpath(
                "//*[local-name()='select1' and @ref='/data/district']"
                f"/*[local-name()='itemset']/*[local-name()='{carrier}']/@ref"
            )
            assert refs == [ref]
            observed[name] = _worker(
                unit, app_id, document, formplayer_runner, f"external-id-{carrier}-{name}",
                select="Zulu" if carrier == "label" else "pending", database=database,
            )
    assert observed["attribute"] == observed["child"]
    assert observed["child"]["submitted"] == "ready-clinic"
    # Case-name order places the outpost first. The external-ID sort uses
    # Core's String.compareTo, so the clinic's Zulu comes before alpha.
    assert observed["child"]["choices"] == (["alpha", "Zulu"] if projection == "labelRef" else ["pending", "done"])
    write_evidence(f"case-choice-external-id-{projection}", observed)
