"""A cross-type case itemset authored in Vellum filters the worker's restored records."""

import pytest
from lxml import etree

from proof.editors.conftest import corpus_document, write_evidence
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_lookup_tags import _opened, _questions
from proof.formplayer.walk import screen_kind
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.observe import casedata, publish

QUERY = "instance('casedb')/casedb/case[survey_ready = 'yes']"


def _case(case_id, case_type, label, ready, *, phase="pending", owner_id=casedata.USER_ID):
    stamp = "2025-12-01T08:00:00.000Z"
    return casedata.CaseRecord(
        case_id, case_type, label, owner_id, stamp, stamp, None, (("survey_ready", ready), ("survey_phase", phase), ("service_code", f"code-{case_id}")),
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
        if projection.startswith(("explicit-child-", "relative-", "current-", "grouped-current-")):
            from dataclasses import replace

            from proof.editors.test_first_advanced_parent_write import republish_linked_form
            from proof.matrix.registry import base

            later_review = republish_linked_form(
                authoring, replace(base(document.id), configuration=document.exports["minimum"].configuration.hq()),
                app_id, 0, 0, "/data/district", f"cross-type-choice-{projection}",
                capture_source=lambda source: write_evidence(f"{projection}-reader-source", source),
            )
            assert _worker(
                unit, app_id, document, formplayer_runner, f"cross-type-{projection}-reopened",
                select=selected, database=database,
            ) == observed
            later_review()

def _reopen_queried_choice(unit, app_id, document, editor_driver, multiple):
    from proof.matrix.registry import named_change

    authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
    named_change("choices_for_answer_across_case_types")(authoring, app_id)
    if multiple:
        changed = ops.builder_save(authoring, app_id, 0, 0, edit={
            "way": "question-type", "path": "/data/district", "value": "MSelectDynamic",
        })
        assert not changed.question_errors(), changed.question_errors()
    reopened = ops.builder_save(authoring, app_id, 0, 0)
    assert not reopened.question_errors(), reopened.question_errors()
    itemset, = etree.fromstring(reopened.stored_source.encode()).xpath(
        "//*[local-name()=$tag and @ref='/data/district']/*[local-name()='itemset']",
        tag="select" if multiple else "select1",
    )
    assert itemset.get("nodeset") == "instance('casedb')/casedb/case[survey_ready = /data/farmer_name]"
    assert [(etree.QName(child).localname, child.get("ref")) for child in itemset] == [
        ("label", "case_name"), ("value", "service_code"), ("sort", "survey_phase")
    ]


@pytest.mark.parametrize("multiple", [False, True], ids=["single", "multiple"])
def test_vellum_queried_choices_follow_an_answer_and_submit_the_service_code(hq, editor_driver, formplayer_runner, multiple):

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("case-itemset:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        _reopen_queried_choice(unit, app_id, document, editor_driver, multiple)
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner,
                              label="queried-choices", database=_database()) as served, served.run("queried-choices"):
            web = apps.web(formplayer_runner, served)
            screen = _opened(web)
            session = screen["session_id"]
            answer, = (q for q in _questions(screen["tree"]) if q.get("binding") == "/data/farmer_name")
            observed = {}
            for turn, text in enumerate(("yes", "no") if multiple else ("yes", "no", "yes")):
                reply = web.answer(session, answer["ix"], text)
                assert reply["status"] == "accepted", reply
                # The answer response refreshes the whole form. The current endpoint returns only its current question.
                districts = [q for q in _questions(reply["tree"]) if q.get("binding") == "/data/district"]
                assert len(districts) == 1, reply
                district, = districts
                observed[text] = district["choices"]
                assert observed[text] == (["Hill outpost", "North clinic"] if text == "yes" else ["Riverside clinic"])
                if multiple and turn == 0:
                    first = web.answer(session, district["ix"], "1 2")
                    assert first["status"] == "accepted", first
            at = len(served.hq.submissions)
            reply = web.submit(session, {answer["ix"]: text, district["ix"]: "1" if multiple else 2})
            assert reply.get("status") == "success", reply
            submitted, = served.hq.submissions[at:]
            saved = etree.fromstring(submitted.instance).findtext("{*}district")
            assert saved == ("code-waiting-clinic" if multiple else "code-ready-clinic")
            write_evidence("queried-checkbox-replacement" if multiple else "queried-choice-service-code", {"choices": observed, "submitted": saved})


@pytest.mark.parametrize("prop", ["labelRef", "valueRef", "sortRef"])
def test_restored_case_choice_cannot_read_a_custom_property_as_an_attribute(hq, editor_driver, formplayer_runner, prop):
    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("case-attribute:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("itemset_filters_available_cases_by_survey_readiness")(authoring, app_id)
        saved = ops.builder_save(authoring, app_id, 0, 0, edit={
            "way": "itemset-property", "path": "/data/district", "property": prop, "value": "@survey_phase",
        })
        assert not saved.question_errors(), saved.question_errors()
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert 'ref="@survey_phase"' in reopened.stored_source
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner,
                              label=f"custom-attribute-{prop}", database=_database()) as served, served.run(prop):
            screen = _opened(apps.web(formplayer_runner, served))
            assert screen_kind(screen) != "form" and "survey_phase" in str(screen), screen
            write_evidence(f"unavailable-choice-attribute-{prop}", screen)

def test_unmatched_case_lifecycle_keeps_an_empty_choice_list(hq, editor_driver, formplayer_runner):
    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("case-status:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("itemset_unknown_available_case_status")(authoring, app_id)
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert "pending" in reopened.stored_source
        observed = _worker(unit, app_id, document, formplayer_runner, "unmatched-status")
        assert observed == {"choices": []}
        write_evidence("unmatched-status-choices", observed)


def test_identical_service_codes_keep_the_worker_selections_in_the_submission(hq, editor_driver, formplayer_runner):
    from dataclasses import replace

    document = corpus_document("hq-lookups")
    source = _database()
    cases = tuple(replace(row, properties=tuple(
        (key, "shared" if key == "service_code" else val) for key, val in row.properties
    )) for row in source.cases)
    observations = {}
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("identical-services:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        _reopen_queried_choice(unit, app_id, document, editor_driver, True)
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner, database=replace(source, cases=cases)) as served:
            for last in ("1", "2", "1 2"):
                with served.run("equal-codes-" + last):
                    web = apps.web(formplayer_runner, served)
                    opened = _opened(web)
                    session = opened["session_id"]
                    questions = {q.get("binding"): q for q in _questions(opened["tree"])}
                    name, district = (questions["/data/" + key]["ix"] for key in ("farmer_name", "district"))
                    reply = web.answer(session, name, "yes")
                    selected, = (q for q in _questions(reply["tree"]) if q.get("binding") == "/data/district")
                    assert selected["choices"] == ["Hill outpost", "North clinic"]
                    refreshed = []
                    for chosen in ("2", "1 2", last):
                        result = web.answer(session, district, chosen)
                        assert result["status"] == "accepted", result
                        shown, = (q for q in _questions(result["tree"]) if q.get("binding") == "/data/district")
                        refreshed.append(shown.get("answer"))
                        assert shown.get("answer") == [1] * len(chosen.split()), shown
                    start = len(served.hq.submissions)
                    reply = web.submit(session, {name: "yes", district: last})
                    assert reply.get("status") == "success", reply
                    submission, = served.hq.submissions[start:]
                    saved = etree.fromstring(submission.instance).findtext("{*}district")
                    assert saved == " ".join("shared" for _ in last.split())
                    observations[last] = {"afterRefresh": refreshed, "submitted": saved}
    write_evidence("same-code-checkboxes", observations)


@pytest.mark.parametrize(("variant", "steps", "label", "value", "sort", "expected"), [
    ("named-link", "[@case_id = 'waiting-clinic']/index/parent",
     "@case_type", ".", "@relationship", [("clinic", "ready-clinic")]),
    ("all-links", "[@case_id = 'waiting-clinic']/index/*",
     "@case_type", ".", "@relationship", [("clinic", "ready-clinic"), ("outpost", "ready-outpost")]),
    ("first-link", "[@case_id = 'waiting-clinic']/index/*[1]",
     "@case_type", ".", "@relationship", [("outpost", "ready-outpost")]),
    ("second-link", "[@case_id = 'waiting-clinic']/index/*[position() = 2]",
     "@case_type", ".", "@relationship", [("clinic", "ready-clinic")]),
    ("filtered-link", "[@case_id = 'waiting-clinic']/index/*[@relationship = 'extension'][1]",
     "@case_type", ".", "@relationship", [("outpost", "ready-outpost")]),
    ("group-details", "", ".", "@key", "@key", [("Monday", "day"), ("East", "region")]),
    ("one-group-detail", "[@key = 'region']", ".", "@key", "@key", [("East", "region")]),
    ("filtered-leaf", "[@case_id = 'ready-clinic']",
     "case_name[1]", "service_code[position() = 1]", "case_name[1]", [("North clinic", "code-ready-clinic")]),
    ("sort-above-binding", "[@case_id = 'ready-clinic']",
     "case_name[1]", "service_code[position() = 1]", "../case[1]/case_name", None),
    ("case-before-links", "[@case_id = 'waiting-clinic']",
     "case_name", "@case_id", "case_name", [("Riverside clinic", "waiting-clinic")]),
    ("typed-calculation", "[@case_type = 'clinic'][upper-case(survey_ready) = 'YES']",
     "case_name", "@case_id", "case_name", [("North clinic", "ready-clinic")]),
    ("metadata-status", "[@case_id = 'ready-clinic']", "status", "@status", "case_name",
     [("triaged", "open")]),
    ("metadata-name", "[@case_id = 'ready-clinic']", "name", "case_name", "case_name",
     [("", "referral")]),
    ("empty-projection", "[false()]", "@survey_phase", "@case_id", "case_name", []),
])
def test_vellum_and_core_project_from_the_node_selected_by_the_choice_query(
    hq, editor_driver, formplayer_runner, variant, steps, label, value, sort, expected,
):
    from dataclasses import replace
    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    data = _database()
    # HQ receives each target before the case that references it.
    # HQ stores update/name in its case-name column. The next restore
    # emits case_name and no literal name property. update/status is independent.
    added = {"metadata-name": (("name", "referral"),), "metadata-status": (("status", "triaged"),)}.get(variant, ())
    cases = tuple(replace(row, properties=row.properties + added)
                  if row.case_id == "ready-clinic" else row for row in data.cases)
    ordered = sorted(cases, key=lambda row: row.case_id == "waiting-clinic")
    database = replace(data, cases=tuple(replace(row, indices=(
        ("parent", "clinic", "ready-clinic", "child"),
        ("host", "outpost", "ready-outpost", "extension"),
    )) if row.case_id == "waiting-clinic" else row for row in ordered))
    nodeset = "instance('casedb')/casedb/case" + steps
    groups = variant in {"group-details", "one-group-detail"}
    if groups:
        nodeset = "instance('groups')/groups/group/group_data/data" + steps
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("selected-choice-node:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("itemset_filters_available_cases_by_survey_readiness")(authoring, app_id)
        if groups:
            from corehq.apps.groups.models import Group
            from proof.matrix.variants.expressions_and_data import _declare
            ops.set_form_source(authoring, app_id, 0, 0, lambda root, _: _declare(
                root, "groups", "jr://fixture/user-groups"), what="declare-worker-groups")
            group = Group(domain=unit.domain, name="Team", users=[database.user_id], case_sharing=True,
                          metadata={"day": "Monday", "region": "East"}).to_json()
            unit.couch.seed({**group, "_id": "choice-worker-group"})
        path = "/data/district"
        edits = [{"way": "itemset-query", "path": path, "value": nodeset}]
        edits.extend({"way": "itemset-property", "path": path, "property": prop, "value": text}
                     for prop, text in (("labelRef", label), ("valueRef", value), ("sortRef", sort)))
        for edit in edits:
            changed = ops.builder_save(authoring, app_id, 0, 0, edit=edit)
            assert not changed.question_errors(), (edit, changed.question_errors())
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        itemset, = etree.fromstring(reopened.stored_source.encode()).xpath(
            "//*[local-name()='select1' and @ref='/data/district']/*[local-name()='itemset']")
        assert itemset.get("nodeset") == nodeset
        assert [child.get("ref") for child in itemset] == [label, value, sort]
        if variant == "sort-above-binding":
            from proof.webapps.hq import ReleaseRefused
            with pytest.raises(ReleaseRefused, match="not allowed with parent binding") as refused:
                with formplayer.serve(unit, document, app_id, runner=formplayer_runner, database=database):
                    pytest.fail("HQ released a sort above the itemset binding")
            write_evidence("choice-sort-above-binding", {"nodeset": nodeset, "sort": sort, "build": str(refused.value)})
            return
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner, database=database) as served:
            observed = []
            for index in range(max(1, len(expected))):
                with served.run(f"{variant}-{index}"):
                    web = apps.web(formplayer_runner, served)
                    opened = _opened(web)
                    assert screen_kind(opened) == "form", opened
                    field, = (q for q in _questions(opened["tree"]) if q.get("binding") == path)
                    assert (field.get("choices") or []) == [name for name, _ in expected], (
                        field, [etree.tostring(case, encoding="unicode") for restore in served.hq.restores[:1]
                                for case in etree.fromstring(restore).xpath("//*[local-name()='case']")])
                    if expected:
                        start = len(served.hq.submissions)
                        result = web.submit(opened["session_id"], {field["ix"]: index + 1})
                        assert result.get("status") == "success", result
                        submitted, = served.hq.submissions[start:]
                        observed.append((field["choices"][index], etree.fromstring(submitted.instance).findtext("{*}district")))
            assert observed == expected
            write_evidence("selected-choice-node-" + variant, {"nodeset": nodeset, "refs": [label, value, sort], "submitted": observed})

@pytest.mark.parametrize("position", [1, 2, 3])
def test_followup_choices_take_the_requested_position_from_the_workers_selected_cases(
    hq, editor_driver, formplayer_runner, position,
):
    from dataclasses import replace
    from proof.formplayer.test_several_case_close import _opened as open_multiple
    from proof.matrix.registry import named_change

    document = corpus_document("hq-case-lists")
    configuration = document.exports["minimum"].configuration.hq()
    # The added select reads an instance. Vellum checks the Lookup Tables privilege on this control.
    with hq_check(replace(configuration, privileges=configuration.privileges | {"LOOKUP_TABLES"})) as (unit, _):
        with unit.operation("selected-ids:source", b"hq-case-lists"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("visit_note_reads_the_chosen_cases")(authoring, app_id)
        query = f"instance('selected_cases')/results/value[{position}]"

        def select_from_chosen(root, _):
            [control] = root.xpath("//*[local-name()='input' and @ref='/data/visit_note']")
            ns = etree.QName(control).namespace
            control.tag = f"{{{ns}}}select1"
            itemset = etree.SubElement(control, f"{{{ns}}}itemset", nodeset=query)
            for role in ("label", "value"):
                etree.SubElement(itemset, f"{{{ns}}}{role}", ref=".")

        with authoring.step("enable-advanced-itemsets"):
            body, content_type = ops.form_body([("advanced_itemsets", "on")])
            ops.post(authoring, "edit_add_ons", [app_id], body, content_type, "the advanced itemset add-on")
        ops.set_form_source(authoring, app_id, 0, 1, select_from_chosen, what="selected-id-choice")
        reopened = ops.builder_save(authoring, app_id, 0, 1)
        assert not reopened.question_errors(), reopened.question_errors()
        [itemset] = etree.fromstring(reopened.stored_source.encode()).xpath("//*[local-name()='itemset']")
        assert itemset.get("nodeset") == query
        rows = tuple(replace(_case(f"patient-{n}", "patient", f"Patient {n}", "yes"),
                             properties=(("dob", "2010-01-01"),)) for n in range(3))
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner, database=replace(_database(), cases=rows)) as served, served.run():
            web = apps.web(formplayer_runner, served)
            screen, chosen, offered = open_multiple(web, "Followup Form", menu="Patients")
            [field] = [q for q in _questions(screen["tree"]) if q.get("binding") == "/data/visit_note"]
            assert len(chosen) == 2 and len(offered) == 3
            assert (field.get("choices") or []) == chosen[position-1:position]
            start = len(served.hq.submissions)
            result = web.submit(screen["session_id"], {field["ix"]: 1} if position <= len(chosen) else {})
            assert result.get("status") == "success", result
            [submitted] = served.hq.submissions[start:]
            saved = etree.fromstring(submitted.instance).findtext("{*}visit_note")
            assert saved == (chosen[position-1] if position <= len(chosen) else "")
            write_evidence(f"selected-worker-case-position-{position}", {"position": position, "chosen": chosen, "offered": offered,
                                                            "choices": field.get("choices"), "submitted": saved})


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


@pytest.mark.parametrize(("metadata", "fallback"), [("category", "patient_type"), ("state", "current_status")])
@pytest.mark.parametrize("projection", ["labelRef", "sortRef", "valueRef"])
def test_case_choice_metadata_reads_the_device_fallback(hq, editor_driver, formplayer_runner, metadata, fallback, projection):
    from dataclasses import replace

    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix.registry import base, named_change

    document = corpus_document("hq-lookups")
    configuration = document.exports["minimum"].configuration.hq()
    database = _database()
    database = replace(database, cases=tuple(
        replace(case, properties=(*case.properties, *{
            "ready-clinic": ((fallback, "Blue"),),
            "ready-outpost": ((metadata, "Zebra"), (fallback, "Other")),
        }.get(case.case_id, ())))
        for case in database.cases
    ))
    journey = f"case-choice-metadata-{metadata}-{projection}"
    selected = "Blue" if projection == "labelRef" else "pending"
    expected = {
        "labelRef": {"choices": ["Zebra", "Blue"], "submitted": "ready-clinic"},
        "sortRef": {"choices": ["pending", "done"], "submitted": "ready-clinic"},
        "valueRef": {"choices": ["done", "pending"], "submitted": "Blue"},
    }[projection]
    with hq_check(configuration) as (unit, _):
        with unit.operation("case-itemset:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("cross_type_case_choice_columns")(authoring, app_id)
        edited = ops.builder_save(authoring, app_id, 0, 0, edit={
            "way": "itemset-property", "path": "/data/district",
            "property": projection, "value": f"@{metadata}",
        })
        assert not edited.question_errors(), edited.question_errors()
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert not reopened.question_errors(), reopened.question_errors()
        carrier = projection.removesuffix("Ref")
        assert etree.fromstring(reopened.stored_source.encode()).xpath(
            "//*[local-name()='select1' and @ref='/data/district']"
            f"/*[local-name()='itemset']/*[local-name()='{carrier}']/@ref"
        ) == [f"@{metadata}"]
        def observe(stage):
            actual = _worker(
                unit, app_id, document, formplayer_runner, f"{journey}-{stage}",
                select=selected, database=database,
            )
            write_evidence(f"{journey}-{stage}", actual)
            assert actual == expected

        observe("hq-source")
        later_review = republish_linked_form(
            authoring, replace(base(document.id), configuration=configuration), app_id, 0, 0,
            "/data/district", journey,
            capture_source=lambda source: write_evidence(f"{journey}-reader-source", source),
        )
        observe("reopened")
        later_review()
