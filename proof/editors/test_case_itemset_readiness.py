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


def _worker(unit, app_id, document, runner, label, *, select=None):
    with formplayer.serve(unit, document, app_id, runner=runner, label=label,
                          database=_database()) as served, served.run(label):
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


def test_cross_type_choices_display_and_sort_independent_case_properties(hq, editor_driver, formplayer_runner):
    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("case-itemset:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        named_change("cross_type_case_choice_columns")(authoring, app_id)
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert not reopened.question_errors(), reopened.question_errors()
        itemset, = etree.fromstring(reopened.stored_source.encode()).xpath(
            "//*[local-name()='select1' and @ref='/data/district']/*[local-name()='itemset']"
        )
        assert itemset.get("nodeset") == QUERY
        assert [(etree.QName(child).localname, child.get("ref")) for child in itemset] == [
            ("label", "survey_phase"), ("value", "@case_id"), ("sort", "case_name"),
        ]
        observed = _worker(unit, app_id, document, formplayer_runner, "cross-type-label-sort", select="pending")
        assert observed == {"choices": ["done", "pending"], "submitted": "ready-clinic"}
        write_evidence("cross-type-case-choice-order", observed)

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
