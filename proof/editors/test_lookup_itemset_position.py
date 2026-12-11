"""Fixture row ordinals and invalid scalar position arguments in Vellum and Formplayer."""

import pytest
from lxml import etree

from proof.editors import vellum
from proof.editors.conftest import corpus_document, write_evidence
from proof.formplayer import apps, hq as formplayer
from proof.formplayer.test_lookup_tags import _opened, _questions
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.observe import publish


def _itemset(source):
    root = etree.fromstring(source.encode())
    itemset, = root.xpath("//*[local-name()='select1' and @ref='/data/village']/*[local-name()='itemset']")
    return root, itemset


def _state(source):
    root, itemset = _itemset(source)
    data, = root.xpath("//*[local-name()='model']/*[local-name()='instance' and not(@src)]/*[1]")
    return {
        "namespace": etree.QName(data).namespace,
        "nodeset": itemset.get("nodeset"),
        "value": itemset.xpath("./*[local-name()='value']/@ref"),
        "label": itemset.xpath("./*[local-name()='label']/@ref"),
    }


def _replace_village_filter(authoring, app_id, filter_text, label):
    def change(root, _form):
        itemset, = root.xpath("//*[local-name()='select1' and @ref='/data/village']/*[local-name()='itemset']")
        for key, text in itemset.attrib.items():
            if key == "nodeset" or key.endswith("}nodeset"):
                itemset.set(key, text.partition("[")[0] + filter_text)

    ops.set_form_source(authoring, app_id, 0, 0, change, what=label)


def _worker(unit, app_id, runner, document, label):
    with formplayer.serve(unit, document, app_id, runner=runner, label=label) as served, served.run(label):
        return _opened(apps.web(runner, served))


def _village_choices(unit, app_id, runner, document, label, *, submit=False, earlier=None, answer_leaf="farmer_name", roster_size=None):
    with formplayer.serve(unit, document, app_id, runner=runner, label=label) as served, served.run(label):
        web = apps.web(runner, served)
        screen = _opened(web)
        assert screen_kind(screen) == "form", (label, screen)
        if roster_size is not None:
            count, = (q for q in _questions(screen["tree"]) if q.get("binding") == "/data/roster_size")
            refreshed = web.answer(screen["session_id"], count["ix"], str(roster_size))
            assert refreshed["status"] == "accepted", refreshed
            screen = {**screen, "tree": refreshed["tree"]}
        if earlier is not None:
            question, = [q for q in _questions(screen["tree"]) if (q.get("binding") or "").split("/")[-1] == answer_leaf]
            refreshed = web.answer(screen["session_id"], question["ix"], earlier)
            assert refreshed["status"] == "accepted", refreshed
            screen = {**screen, "tree": refreshed["tree"]}
        village, = [q for q in _questions(screen["tree"]) if q.get("binding") == "/data/village"]
        result = {"choices": village.get("choices") or []}
        if submit:
            assert len(result["choices"]) == 1, (label, screen)
            start = len(served.hq.submissions)
            reply = web.submit(screen["session_id"], {village["ix"]: "1"})
            assert reply.get("status") == "success", (label, reply)
            submission, = served.hq.submissions[start:]
            result["submitted"] = etree.fromstring(submission.instance).findtext("{*}village")
        return result


def _submit_second_row(unit, app_id, runner, document):
    observed = _village_choices(unit, app_id, runner, document, "second-fixture-row", submit=True)
    assert observed == {"choices": ["Mbeya"], "submitted": "v2"}
    return observed


def test_vellum_preserves_the_invalid_scalar_position_and_formplayer_refuses_it(
    hq, core_runner, editor_driver, formplayer_runner,
):
    from proof.matrix.registry import named_change

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("itemset-position:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, operation=unit.operation)
        named_change("itemset_filter_position_of_scalar")(authoring, app_id)
        form = operations.held_app(unit, app_id).modules[0].forms[0]
        before = _state(form.source)
        assert "villages[position(3) < 3]" in before["nodeset"]
        assert before["value"] == ["id"] and before["label"] == ["name"]

        bad_before = _worker(unit, app_id, formplayer_runner, document, "scalar-before-save")
        run = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert run.loaded and run.saved, (run.load_error, run.save_refusal)
        after = _state(run.stored_source)
        assert after == before
        bad_after = _worker(unit, app_id, formplayer_runner, document, "scalar-after-save")

        named_change("itemset_filter_numeric_row_index")(authoring, app_id)
        form = operations.held_app(unit, app_id).modules[0].forms[0]
        literal = _state(form.source)
        assert literal == {**before, "nodeset": before["nodeset"].replace("[position(3) < 3]", "[2]")}
        run = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
        assert run.loaded and run.saved, (run.load_error, run.save_refusal)
        assert _state(run.stored_source) == literal
        accepted = _submit_second_row(unit, app_id, formplayer_runner, document)

    write_evidence("lookup-itemset-scalar-position", {
        "sourceBefore": before, "sourceAfter": after, "literalSource": literal,
        "runtimeBefore": bad_before, "runtimeAfter": bad_after, "literalSecond": accepted,
    })
    assert screen_kind(bad_before) != "form", bad_before
    assert screen_kind(bad_after) != "form", bad_after



def test_positive_fixture_row_ordinal_and_predicate_position_offer_the_same_choices(
    hq, core_runner, editor_driver, formplayer_runner,
):
    document = corpus_document("hq-lookups")
    # Test each filter's local candidate list. With the district test first,
    # the third original row becomes the first candidate. With the tests
    # reversed, selecting the first original row before district yields none.
    controls = (
        ("second", "", 2, "", {"choices": ["Mbeya"], "submitted": "v2"}),
        ("out-of-range", "", 4, "", {"choices": []}),
        ("empty-candidates", "[district = 'missing']", 1, "", {"choices": []}),
        ("filter-then-ordinal", "[district = 'd2']", 1, "", {"choices": ["Rusumo"], "submitted": "v3"}),
        ("ordinal-then-filter", "", 1, "[district = 'd2']", {"choices": []}),
    )
    observed = {}
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("fixture-ordinal:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, operation=unit.operation)
        for label, prefix, ordinal, suffix, expected in controls:
            for spelling, predicate in (("literal", str(ordinal)), ("position", f"position() = {ordinal}")):
                filter_text = f"{prefix}[{predicate}]{suffix}"
                arm = f"{label}-{spelling}"

                _replace_village_filter(authoring, app_id, filter_text, arm)
                form = operations.held_app(unit, app_id).modules[0].forms[0]
                nodeset = _state(form.source)["nodeset"]
                assert nodeset.endswith("villages" + filter_text), (arm, nodeset)
                if label == "second":
                    run = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
                    assert run.loaded and run.saved, (arm, run.load_error, run.save_refusal)
                    assert _state(run.stored_source)["nodeset"] == nodeset
                actual = _village_choices(
                    unit, app_id, formplayer_runner, document, arm, submit="submitted" in expected,
                )
                assert actual == expected, (arm, actual)
                observed[arm] = {"nodeset": nodeset, **actual}

    write_evidence("lookup-itemset-ordinal-predicate-position", observed)


def test_fractional_fixture_row_index_truncates_after_vellum_reopens(
    hq, core_runner, editor_driver, formplayer_runner,
):
    document = corpus_document("hq-lookups")
    second = {"choices": ["Mbeya"], "submitted": "v2"}
    samples = (
        ("fractional", "2.5", second),
        ("integer", "2", second),
        ("grouped", "(2)", second),
        ("nested-fractional", "((2.5))", second),
        ("decimal-spelling", "2.0", second),
        ("explicit-position", "position() = 2", second),
        ("empty-fractional-position", "position() = 2.5", {"choices": []}),
        ("zero", "0", {"choices": []}),
        ("fractional-truncated-to-zero", "0.5", {"choices": []}),
        ("explicit-zero-position", "position() = 0", {"choices": []}),
        ("overflow", "2147483648", {"choices": []}),
        ("non-wrapping-overflow", "4294967297", {"choices": []}),
        ("saturated-position", "position() = 2147483647", {"choices": []}),
    )
    observed = {}
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("fixture-fraction:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, operation=unit.operation)
        for kind, predicate, expected in samples:
            _replace_village_filter(authoring, app_id, f"[{predicate}]", f"fractional-ordinal-{kind}")
            form = operations.held_app(unit, app_id).get_module(0).get_form(0)
            before = _state(form.source)
            assert before["nodeset"].endswith(f"villages[{predicate}]")
            assert before["value"] == ["id"] and before["label"] == ["name"]
            label = f"Updated farmer question {kind}"
            changed = vellum.open_and_save(editor_driver, unit, app_id, form.unique_id, edit={
                "path": "/data/farmer_name", "label": label, "way": "builder-model",
            })
            reopened = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
            for save in (changed, reopened):
                assert save.loaded and save.saved and save.stored_source, (kind, save.load_error, save.save_refusal)
                assert label in save.stored_source
                assert _state(save.stored_source) == before
            actual = _village_choices(unit, app_id, formplayer_runner, document, kind, submit="submitted" in expected)
            assert actual == expected, (kind, actual)
            observed[kind] = {"nodeset": before["nodeset"], **actual}
    write_evidence("lookup-itemset-fractional-row-index", observed)


def test_lookup_fixture_converts_decimal_text_into_an_ordinal(
    hq, core_runner, editor_driver, formplayer_runner,
):
    document = corpus_document("hq-lookups")
    expected = {"choices": ["Mbeya"], "submitted": "v2"}
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("fixture-number-ordinal:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, operation=unit.operation)
        for label, value in (("number-integer", "2"), ("number-fraction", "2.5")):
            predicate = f"[number('{value}')]"
            _replace_village_filter(authoring, app_id, predicate, label)
            form = operations.held_app(unit, app_id).get_module(0).get_form(0)
            saved = vellum.fresh_open_and_save(editor_driver, unit, app_id, form.unique_id)
            assert saved.loaded and saved.saved and saved.stored_source, (saved.load_error, saved.save_refusal)
            assert _state(saved.stored_source)["nodeset"].endswith("villages" + predicate)
            assert _village_choices(unit, app_id, formplayer_runner, document, label, submit=True) == expected

def test_calculated_lookup_predicates_select_by_their_runtime_value(hq, editor_driver, formplayer_runner):
    document = corpus_document("hq-lookups")
    second = {"choices": ["Mbeya"], "submitted": "v2"}
    samples = (
        ("negative", "-1", None, {"choices": []}),
        ("grouped-negative", "(-2)", None, {"choices": []}),
        ("nan", "number('not a number')", None, {"choices": []}),
        ("division", "4 div 2", None, second),
        ("form-answer", "number(/data/farmer_name)", "2.75", second),
    )
    observed = {}
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("fixture-calculation:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, driver=editor_driver, operation=unit.operation)
        for label, predicate, earlier, expected in samples:
            _replace_village_filter(authoring, app_id, f"[{predicate}]", label)
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert _state(saved.stored_source)["nodeset"].endswith(f"[{predicate}]")
            result = _village_choices(unit, app_id, formplayer_runner, document, label,
                                      submit="submitted" in expected, earlier=earlier)
            assert result == expected, (label, result)
            observed[label] = result

        _replace_village_filter(authoring, app_id, "[last() - 1]", "unavailable-last")
        saved = ops.builder_save(authoring, app_id, 0, 0)
        assert _state(saved.stored_source)["nodeset"].endswith("[last() - 1]")
        result = _worker(unit, app_id, formplayer_runner, document, "unavailable-last")
        assert screen_kind(result) != "form", result
        observed["unavailable-last"] = result
    write_evidence("calculated-fixture-predicates", observed)


def _signed_lookup_restore(unit):
    from proof.observe import casedata
    worker = casedata.CaseDatabase(casedata.USER_ID, "journey-editor",
                                   (("commcare_project", unit.domain), ("commcare_user_type", "web")), ())
    return casedata.restore(worker, unit.domain, casedata.served_fixtures(unit)).decode("utf-8")


def _district_source(unit, document, editor_driver):
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow

    with unit.operation("filtered-lookup-codes:source", b"hq-lookups"):
        app_id, refusal, _ = publish.create_authored(unit, document)
        assert refusal is None
    authoring = Authoring(unit, {}, base=document.id, operation=unit.operation, driver=editor_driver)
    with authoring.step("table:common-local-code"):
        table = LookupTable.objects.get(domain=unit.domain, tag="villages")
        for row in LookupTableRow.objects.filter(domain=unit.domain, table=table):
            if row.fields["id"][0].value in ("v2", "v3"):
                row.fields["id"][0].value = "shared"
                row.save()
    _replace_village_filter(authoring, app_id, "[district = /data/farmer_name][id = 'shared']", "filter-by-district")
    reopened = ops.builder_save(authoring, app_id, 0, 0)
    assert not reopened.question_errors(), reopened.question_errors()
    return app_id, authoring


def test_a_worker_can_choose_between_filtered_rows_that_reuse_a_code_in_another_district(
    hq, editor_driver, formplayer_runner,
):
    from proof.editors.test_service_visit_journey import _reads
    from proof.matrix.bases import _pages
    from proof.hq.seams import also_granted
    from corehq import privileges

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, authoring = _district_source(unit, document, editor_driver)
        observed = {}
        for district, name in (("d1", "Mbeya"), ("d2", "Rusumo")):
            result = _village_choices(unit, app_id, formplayer_runner, document, district, earlier=district, submit=True)
            assert result == {"choices": [name], "submitted": "shared"}, result
            observed[district] = result
        write_evidence("filtered-villages-hq-source", _reads(unit, app_id))
        write_evidence("filtered-villages-restore", {"xml": _signed_lookup_restore(unit)})
        write_evidence("filtered-lookup-duplicate-code", observed)
        with also_granted(privileges.CLOUDCARE):
            _pages.turn_web_apps_on(authoring, app_id)
            web_reads = _reads(unit, app_id)
            assert operations.held_app(unit, app_id).cloudcare_enabled
            write_evidence("filtered-villages-web-hq-source", web_reads)


        # One text expression is evaluated for the entire choice list. Each
        # district can still reuse its own village code after transforming the
        # preceding answer. Keep the actual Vellum save and submission.
        for label, expression, answers in (
            ("prefix", "concat('d', /data/farmer_name)", ("1", "2")),
            ("case", "lower-case(/data/farmer_name)", ("D1", "D2")),
        ):
            predicate = f"[district = {expression}][id = 'shared']"
            _replace_village_filter(authoring, app_id, predicate, f"transform-{label}")
            reopened = ops.builder_save(authoring, app_id, 0, 0)
            assert not reopened.question_errors(), reopened.question_errors()
            assert _state(reopened.stored_source)["nodeset"].endswith(predicate)
            for answer, village in zip(answers, ("Mbeya", "Rusumo"), strict=True):
                result = _village_choices(unit, app_id, formplayer_runner, document,
                                          f"{label}-{answer}", earlier=answer, submit=True)
                assert result == {"choices": [village], "submitted": "shared"}, result
                write_evidence(f"filtered-villages-{label}-{answer}", result)

        with unit.fork():
            predicate = "[district = /data/farmer_name][string-length(/data/farmer_name) >= 2][id = 'shared']"
            _replace_village_filter(authoring, app_id, predicate, "district-with-answer-guard")
            reopened = ops.builder_save(authoring, app_id, 0, 0)
            assert not reopened.question_errors(), reopened.question_errors()
            assert _state(reopened.stored_source)["nodeset"].endswith(predicate)
            for answer, village in (("d", None), ("d1", "Mbeya"), ("d2", "Rusumo")):
                result = _village_choices(unit, app_id, formplayer_runner, document, "guarded-" + answer,
                                          earlier=answer, submit=village is not None)
                assert result == ({"choices": [village], "submitted": "shared"} if village else {"choices": []}), result
                write_evidence("filtered-villages-length-" + answer, result)

        # The inventory preserves padding. Core parses element text before
        # evaluating the itemset predicate and choosing the saved code.
        from corehq.apps.fixtures.models import LookupTable, LookupTableRow
        with authoring.step("table:pad-element-code"):
            table = LookupTable.objects.get(domain=unit.domain, tag="villages")
            for row in LookupTableRow.objects.filter(domain=unit.domain, table=table):
                if row.fields["id"][0].value == "shared":
                    row.fields["id"][0].value = "  shared  "
                    row.save()
        result = _village_choices(unit, app_id, formplayer_runner, document, "padded-code", earlier="D2", submit=True)
        assert result == {"choices": ["Rusumo"], "submitted": "shared"}
        write_evidence("filtered-villages-padded-code", result)


@pytest.mark.parametrize("expression", ["starts-with", "substr", "contains", "ends-with"])
def test_worker_text_can_select_one_prefix_or_two_overlapping_prefixes(hq, editor_driver, formplayer_runner, expression):
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, authoring = _district_source(unit, document, editor_driver)
        prefix = ("substr(/data/farmer_name, 0, string-length(district)) = district" if expression == "substr"
                  else f"{expression}(/data/farmer_name, district)")
        predicate = f"[{prefix}][id = 'shared']"
        _replace_village_filter(authoring, app_id, predicate, "district-prefix")
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert not reopened.question_errors() and _state(reopened.stored_source)["nodeset"].endswith(predicate)
        observed = {}
        answers = (("d1 north", ["Mbeya"]), ("d2 north", ["Rusumo"]), ("d", []))
        if expression == "ends-with":
            answers = (("north d1", ["Mbeya"]), ("north d2", ["Rusumo"]), ("d", []))
        for answer, choices in answers:
            result = _village_choices(unit, app_id, formplayer_runner, document, answer.replace(" ", "-"),
                                      earlier=answer, submit=bool(choices))
            assert result == ({"choices": choices, "submitted": "shared"} if choices else {"choices": []})
            observed[answer] = result
        if expression == "contains":
            joint = _village_choices(unit, app_id, formplayer_runner, document, "both-districts", earlier="d1 and d2")
            assert sorted(joint["choices"]) == ["Mbeya", "Rusumo"]
            observed["d1 and d2"] = joint
        with authoring.step("table:nested-prefix"):
            table = LookupTable.objects.get(domain=unit.domain, tag="villages")
            for row in LookupTableRow.objects.filter(domain=unit.domain, table=table):
                if row.fields["id"][0].value == "shared" and row.fields["district"][0].value == "d1":
                    row.fields["district"][0].value = "2" if expression == "ends-with" else "d"
                    row.save()
        overlap = _village_choices(unit, app_id, formplayer_runner, document, "overlap", earlier="north d2" if expression == "ends-with" else "d2 north")
        assert sorted(overlap["choices"]) == ["Mbeya", "Rusumo"], overlap
        write_evidence(f"lookup-choice-{'prefix' if expression == 'starts-with' else expression}-overlap", {"disjoint": observed, "overlap": overlap})


@pytest.mark.reader("android")
@pytest.mark.parametrize("source", ["district", "indexed", "answer-dependent"])
def test_edited_district_survey_runs_on_its_original_android_app(hq, editor_driver, formplayer_runner, source):
    import json
    from pathlib import Path
    from proof.editors.test_service_visit_journey import _identity, _reads
    from proof.hq.conftest import nova_shaped_upload
    from proof.android import observe
    from proof.android.test_form_reads import FORM, _app, _completed_walk

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        if source == "indexed":
            app_id, authoring = _repeated_village_source(unit, document, editor_driver, {"alias"})
            _replace_village_filter(authoring, app_id, "[2]", "second-village")
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert _state(saved.stored_source)["nodeset"].endswith("[2]")
            capture_name, update_name = "indexed-villages-hq-source", "indexed-villages-update"
            visits = (("d1", "Rusumo", "v3"),)
        elif source == "answer-dependent":
            app_id, authoring = _answer_dependent_village_source(unit, document, editor_driver)
            capture_name, update_name = "answer-dependent-villages-hq-source", "answer-dependent-villages-update"
            visits = (("en", "south", "v3"), ("fr", "east", "v3"))
        else:
            app_id, authoring = _district_source(unit, document, editor_driver)
            capture_name, update_name = "filtered-villages", "filtered-villages-update"
            visits = (("d1", "Mbeya", "shared"), ("d2", "Rusumo", "shared"))
        observed = {}
        directory = Path(__file__).resolve().parents[1] / "hq-reads" / "worker-choice-journeys"
        captured = json.loads((directory / f"{capture_name}.json").read_text())
        original = _identity(unit, app_id)
        assert original[0] == json.loads(captured["application"]["body"])["id"]
        edited = json.loads((directory / f"{update_name}.json").read_text())
        with unit.operation("filtered-villages:update", app_id.encode()):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(edited, edited["name"], app_id))
            assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
        for _ in range(2):
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert not saved.question_errors() and "Which village did you visit?" in saved.stored_source
        assert _identity(unit, app_id) == original
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner, label="edited-villages") as served:
            archive = observe.release_archive(served)
            for district, name, code in visits:
                answer, submissions = _app(
                    served, archive, "village-" + district, commands=[FORM], controls=True, delivered=True,
                    questions={"/data/farmer_name": [district], "/data/village": ["1"]},
                )
                form = _completed_walk(answer, FORM)
                village, = (q for screen in form["screens"] for q in screen["questions"]
                            if q["reference"] == "/data/village[1]")
                assert [(c["label"], c["value"]) for c in village["control"]["choices"]] == [(name, code)]
                observed[district] = village["control"]["choices"]
                instance, = submissions
                xml = etree.fromstring(instance)
                assert (xml.findtext("{*}farmer_name"), xml.findtext("{*}village")) == (district, code)
        write_evidence(f"{capture_name}-published", {"identities": original, "districts": observed})
        if source == "answer-dependent":
            for language, expected, code in visits:
                actual = _village_choices(unit, app_id, formplayer_runner, document, language, earlier=language, submit=True)
                assert actual == {"choices": [expected], "submitted": code}, actual
        if source in ("indexed", "answer-dependent"):
            label = "Farmer name recorded in HQ"
            save = ops.builder_save(authoring, app_id, 0, 0, edit={
                "way": "builder-model", "path": "/data/farmer_name", "label": label,
            })
            assert not save.question_errors() and label in save.stored_source
            assert _identity(unit, app_id) == original
            later = _reads(unit, app_id, zero_occurrence_tables=("villages",))
            write_evidence(f"{source}-villages-later", {
                key: later[key] for key in ("application", "source", "currentVersion")
            })

            if source == "answer-dependent":
                return

            # The seasons table was available in HQ but the published form did
            # not read it. Point the crop question at it through the form editor.
            def choose_season(root, _form):
                declaration, = root.xpath("//*[local-name()='instance' and @id='crop-types']")
                declaration.set("id", "seasons")
                declaration.set("src", "jr://fixture/item-list:seasons")
                itemset, = root.xpath("//*[local-name()='select1' and @ref='/data/crop']/*[local-name()='itemset']")
                itemset.set("nodeset", "instance('seasons')/seasons_list/seasons")

            ops.set_form_source(authoring, app_id, 0, 0, choose_season, what="first-season-reference")
            reopened = ops.builder_save(authoring, app_id, 0, 0)
            assert not reopened.question_errors() and "seasons_list/seasons" in reopened.stored_source
            assert _identity(unit, app_id) == original
            changed = _reads(unit, app_id, zero_occurrence_tables=("villages",))
            write_evidence("indexed-villages-new-table", {
                key: changed[key] for key in ("application", "source", "currentVersion")
            })

            from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField
            with authoring.step("add-season-label"):
                table = LookupTable.objects.get(domain=unit.domain, tag="seasons")
                table.fields.append(TypeField("local_name"))
                table.save()
                for row in LookupTableRow.objects.filter(domain=unit.domain, table=table):
                    row.fields["local_name"] = [Field(value="Season " + row.fields["id"][0].value)]
                    row.save()
            reopened = ops.builder_save(authoring, app_id, 0, 0, edit={
                "way": "itemset-property", "path": "/data/crop", "property": "labelRef", "value": "local_name",
            })
            assert not reopened.question_errors() and 'ref="local_name"' in reopened.stored_source
            assert _identity(unit, app_id) == original
            changed = _reads(unit, app_id, zero_occurrence_tables=("villages",))
            write_evidence("indexed-villages-season-label", changed)
            write_evidence("indexed-villages-season-restore", {"xml": _signed_lookup_restore(unit)})
            with formplayer.serve(unit, document, app_id, runner=formplayer_runner, label="later-season") as served:
                archive = observe.release_archive(served)
                answer, submissions = _app(
                    served, archive, "selected-season", commands=[FORM], controls=True, delivered=True,
                    questions={"/data/farmer_name": ["d2"], "/data/crop": ["2"], "/data/village": ["1"]},
                )
                form = _completed_walk(answer, FORM)
                crop, = (q for screen in form["screens"] for q in screen["questions"]
                         if q["reference"] == "/data/crop[1]")
                assert [(c["label"], c["value"]) for c in crop["control"]["choices"]] == [
                    ("Season long", "long"), ("Season short", "short")]
                instance, = submissions
                xml = etree.fromstring(instance)
                assert xml.findtext("{*}crop") == "short" and xml.findtext("{*}village") == "v3"
                write_evidence("indexed-villages-season-submission", {
                    "app": original, "crop": xml.findtext("{*}crop"), "village": xml.findtext("{*}village"),
                })
            # The app stays byte-identical while HQ changes only the table it reads.
            for stage in ("replacement", "sparse", "removed", "recovered"):
                with authoring.step("season-inventory-" + stage):
                    table = LookupTable.objects.get(domain=unit.domain, tag="seasons")
                    rows = list(LookupTableRow.objects.filter(domain=unit.domain, table=table).order_by("sort_key", "id"))
                    if stage == "replacement":
                        from uuid import uuid4
                        row = rows[0]
                        row.delete()
                        row.id = uuid4()
                        row.save(force_insert=True)
                    else:
                        if stage == "removed":
                            table.fields = [field for field in table.fields if field.field_name != "name"]
                            table.fields.append(TypeField("alternate"))
                            table.save()
                        for row in rows:
                            if stage == "sparse":
                                row.fields["name"] = []
                                row.fields["local_name"] = [Field(value="Current " + row.fields["id"][0].value)]
                            elif stage == "removed":
                                del row.fields["name"]
                                row.fields["alternate"] = []
                            else:
                                row.fields["alternate"] = [Field(value="Recovered")]
                            row.save()
                sparse = stage in ("sparse", "removed")
                changed = _reads(unit, app_id, zero_occurrence_tables=("villages", "seasons") if sparse else ("villages",))
                write_evidence("season-" + stage, {key: changed[key] for key in (
                    "fixtureRows", "lookupDefinitions", "lookupTables", "fixtureListErrors")})
                if sparse:
                    write_evidence("season-" + stage + "-restore", {"xml": _signed_lookup_restore(unit)})
                assert _identity(unit, app_id) == original





@pytest.mark.parametrize("indexed", [False, True], ids=["plain", "indexed"])
def test_fixture_filters_compare_scalar_nodes_and_attributes(hq, editor_driver, formplayer_runner, indexed):
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("lookup-filter-comparison:source", b"hq-lookups"):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, operation=unit.operation, driver=editor_driver)
        with authoring.step("table:filter-members"):
            table = LookupTable.objects.get(domain=unit.domain, tag="villages")
            table.item_attributes = ["area"]
            table.fields.append(TypeField("alias", properties=["lang"]))
            for column in table.fields:
                column.is_indexed = indexed and column.field_name == "id"
            assert table.is_indexed == indexed
            table.save()
            for row in LookupTableRow.objects.filter(domain=unit.domain, table=table):
                key = row.fields["id"][0].value
                row.item_attributes = {"area": {"v1": "01", "v2": "1", "v3": "3"}[key]}
                aliases = {"v1": [], "v2": ["north"], "v3": ["south", "east"]}[key]
                row.fields["alias"] = [Field(value=s, properties={"lang": "en"}) for s in aliases]
                row.save()
        controls = (
            ("direct-attr", "[@area = '1']", ["Mbeya"] if indexed else ["Kalama", "Mbeya"]),
            ("compound-attr", "[@area = '1' and true()]", ["Mbeya"]),
            ("empty-element", "[id != 'v3'][alias = '']", None if indexed else ["Kalama"]),
            ("scalar-prefix", "[id != 'v3'][starts-with(alias, 'nor')]", None if indexed else ["Mbeya"]),
            ("several-elements", "[alias = 'east']", None),
        )
        observed = {}
        differences = []
        for label, predicate, expected in controls:
            _replace_village_filter(authoring, app_id, predicate, label)
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert _state(saved.stored_source)["nodeset"].endswith(predicate)
            screen = _worker(unit, app_id, formplayer_runner, document, label)
            if screen_kind(screen) == "form":
                q, = (q for q in _questions(screen["tree"]) if q.get("binding") == "/data/village")
                observed[label] = q.get("choices") or []
                if observed[label] != expected:
                    differences.append((label, expected, observed[label]))
            else:
                observed[label] = screen
                refusal = screen.get("exception", "").lower()
                if indexed and label in {"empty-element", "scalar-prefix", "several-elements"}:
                    if "alias which is not a valid question or value" not in refusal:
                        differences.append((label, "missing template path", screen))
                elif expected is not None or "multiple" not in refusal:
                    differences.append((label, expected, screen))
        # A required, prefilled district answer changes membership; evaluating
        # the alias path still needs a template on the delivered fixture.
        predicate = "[id != 'v3'][starts-with(alias, /data/farmer_name)]"
        _replace_village_filter(authoring, app_id, predicate, "required-prefix")
        def required_prefix(root, _):
            [bind] = root.xpath("//*[local-name()='bind' and @nodeset='/data/farmer_name']")
            bind.set("required", "true()")
            [node] = root.xpath("//*[local-name()='instance' and not(@src)]/*[1]/*[local-name()='farmer_name']")
            node.text = "nor"
        ops.set_form_source(authoring, app_id, 0, 0, required_prefix, what="defaulted-required-text")
        saved = ops.builder_save(authoring, app_id, 0, 0)
        assert _state(saved.stored_source)["nodeset"].endswith(predicate)
        screen = _worker(unit, app_id, formplayer_runner, document, "defaulted-prefix")
        if indexed:
            assert "alias which is not a valid question or value" in screen.get("exception", "").lower(), screen
            observed["required-prefix"] = screen
        else:
            [q] = [q for q in _questions(screen["tree"]) if q.get("binding") == "/data/village"]
            assert q["choices"] == ["Mbeya"], q
            observed["required-prefix"] = q["choices"]
        write_evidence("fixture-filter-comparisons-" + ("indexed" if indexed else "plain"), observed)
        assert not differences, differences


def _repeated_village_source(unit, document, editor_driver, fields):
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField

    with unit.operation("repeated-lookup-filter:source", b"hq-lookups"):
        app_id, refusal, _ = publish.create_authored(unit, document)
        assert refusal is None
    authoring = Authoring(unit, {}, base=document.id, operation=unit.operation, driver=editor_driver)
    with authoring.step("table:repeated"):
        table = LookupTable.objects.get(domain=unit.domain, tag="villages")
        table.fields.append(TypeField("alias", properties=["lang"]))
        for column in table.fields:
            column.is_indexed = column.field_name in fields
        table.save()
        for row in LookupTableRow.objects.filter(domain=unit.domain, table=table):
            aliases = {"v1": ["west"], "v2": [], "v3": ["south", "east"]}[row.fields["id"][0].value]
            row.fields["alias"] = [Field(value=s, properties={"lang": "en"}) for s in aliases]
            row.save()
    from proof.observe import casedata
    worker = casedata.CaseDatabase(casedata.USER_ID, "village-proof-worker", (), ())
    restore = etree.fromstring(casedata.restore(worker, unit.domain, casedata.served_fixtures(unit)))
    restored = restore.xpath(".//*[local-name()='villages']/*[local-name()='id']/text()")
    assert restored == ["v1", "v2", "v3"], restored
    return app_id, authoring


def _answer_dependent_village_source(unit, document, editor_driver):
    app_id, authoring = _repeated_village_source(unit, document, editor_driver, set())
    _replace_village_filter(authoring, app_id, "[id = 'v3']", "one-repeated-row")
    expression = "alias[if(/data/farmer_name = 'fr', 2, 1)]"
    edited = ops.builder_save(authoring, app_id, 0, 0, edit={
        "way": "itemset-property", "path": "/data/village", "property": "labelRef", "value": expression,
    })
    assert edited.saved, (edited.save_refusal, edited.question_errors())
    reopened = ops.builder_save(authoring, app_id, 0, 0)
    state = _state(reopened.stored_source)
    write_evidence("dynamic-choice-label-designer", {"reopened": state, "findings": reopened.question_errors()})
    assert reopened.saved and not reopened.question_errors() and state["label"] == [expression], (state, reopened.question_errors())
    return app_id, authoring


def test_a_workers_answer_selects_the_displayed_occurrence_of_a_repeated_lookup_field(
    hq, editor_driver, formplayer_runner,
):
    from proof.editors.test_service_visit_journey import _reads

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, _ = _answer_dependent_village_source(unit, document, editor_driver)
        write_evidence("answer-dependent-villages-hq-source", _reads(unit, app_id, zero_occurrence_tables={"villages"}))
        write_evidence("answer-dependent-villages-restore", {"xml": _signed_lookup_restore(unit)})
        for language, expected in (("en", "south"), ("fr", "east")):
            answer = _village_choices(unit, app_id, formplayer_runner, document, language, earlier=language, submit=True)
            write_evidence("dynamic-choice-label-" + language, answer)
            assert answer == {"choices": [expected], "submitted": "v3"}, answer


@pytest.mark.parametrize("index", ["none", "id", "alias", "id+alias"])
def test_filter_on_a_repeated_lookup_field_uses_the_workers_delivery_index(
    hq, editor_driver, formplayer_runner, index,
):
    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        indexed = set(index.split("+"))
        app_id, authoring = _repeated_village_source(unit, document, editor_driver, indexed)
        order = ["Mbeya", "Rusumo", "Kalama"] if "alias" in indexed else ["Kalama", "Mbeya", "Rusumo"]
        controls = (
            ("natural", "[true()]", order),
            ("first-position", "[1]", order[:1]),
            ("second-position", "[2]", order[1:2]),
            ("first", "[alias = 'south']", ["Rusumo"] if "alias" in indexed else "multiple"),
            ("second", "[alias = 'east']", [] if "alias" in indexed else "multiple"),
            ("compound", "[alias = 'east' and true()]", "multiple"),
            ("missing", "[id != 'v3'][alias = '']", ["Mbeya"]),
            ("ordinal", "[alias[2] = 'east']", ["Rusumo"]),
            ("after-index", "[alias != 'south'][2]", ["Mbeya"] if "alias" in indexed else "multiple"),
            ("after-index-first", "[alias != 'south'][1]", ["Kalama"] if "alias" in indexed else "multiple"),
            ("number", "[id = 1]", "cast" if "id" in indexed else []),
            ("boolean", "[id = true()]", "cast" if "id" in indexed else order),
            ("string-number", "[id = string(1)]", []),
            ("selected", "[selected('south east', alias)]", "multiple"),
            ("relative-right", "[id = id]", "valid question" if "id" in indexed else order),
        )
        observed = {}
        for label, predicate, _ in controls:
            _replace_village_filter(authoring, app_id, predicate, label)
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert _state(saved.stored_source)["nodeset"].endswith(predicate)
            screen = _worker(unit, app_id, formplayer_runner, document, label)
            if screen_kind(screen) == "form":
                q, = (q for q in _questions(screen["tree"]) if q.get("binding") == "/data/village")
                observed[label] = q.get("choices") or []
            else:
                observed[label] = screen.get("exception", screen)
        if index == "alias":
            from proof.editors.test_service_visit_journey import _reads
            _replace_village_filter(authoring, app_id, "[2]", "second-village")
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert _state(saved.stored_source)["nodeset"].endswith("[2]")
            write_evidence("indexed-villages-hq-source", _reads(unit, app_id, zero_occurrence_tables={"villages"}))
            write_evidence("indexed-villages-restore", {"xml": _signed_lookup_restore(unit)})
        write_evidence("repeated-lookup-index-" + index, observed)
        for label, _, expected in controls:
            if isinstance(expected, str):
                assert isinstance(observed[label], str) and expected in observed[label].lower(), observed
            else:
                assert observed[label] == expected, observed



@pytest.mark.reader("android")
def test_android_opens_and_submits_the_second_row_of_an_indexed_lookup(hq, editor_driver, formplayer_runner):
    from proof.android import observe
    from proof.android.test_form_reads import FORM, _app, _completed_walk

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, authoring = _repeated_village_source(unit, document, editor_driver, {"alias"})
        for tag, predicate, expected in (
            ("natural", "[true()]", [("Mbeya", "v2"), ("Rusumo", "v3"), ("Kalama", "v1")]),
            ("ordinal", "[2]", [("Rusumo", "v3")]),
            ("indexed", "[alias = 'south']", [("Rusumo", "v3")]),
            ("after-index", "[alias != 'south'][2]", [("Kalama", "v1")]),
        ):
            _replace_village_filter(authoring, app_id, predicate, tag)
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert _state(saved.stored_source)["nodeset"].endswith(predicate)
            with formplayer.serve(unit, document, app_id, runner=formplayer_runner, label="indexed-" + tag) as served:
                archive = observe.release_archive(served)
                selected = 2 if tag == "natural" else 1
                answer, submissions = _app(
                    served, archive, tag, commands=[FORM], controls=True, delivered=True,
                    questions={"/data/village": [str(selected)]},
                )
                form = _completed_walk(answer, FORM)
                village, = (q for screen in form["screens"] for q in screen["questions"]
                            if q["reference"] == "/data/village[1]")
                write_evidence("android-indexed-lookup-" + tag, village["control"]["choices"])
                assert [(c["label"], c["value"]) for c in village["control"]["choices"]] == expected
                instance, = submissions
                assert etree.fromstring(instance).findtext("{*}village") == expected[selected - 1][1]

@pytest.mark.reader("android")
@pytest.mark.parametrize("count", [1000, 1001])
def test_android_lookup_iteration_at_the_dense_storage_boundary(hq, editor_driver, formplayer_runner, count):
    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow
    from proof.android import observe
    from proof.android.test_form_reads import FORM, _app, _completed_walk

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, authoring = _repeated_village_source(unit, document, editor_driver, {"alias"})
        with authoring.step("table:fill"):
            table = LookupTable.objects.get(domain=unit.domain, tag="villages")
            LookupTableRow.objects.bulk_create([
                LookupTableRow(domain=unit.domain, table=table, sort_key=100 + i, fields={
                    "id": [Field(value=f"extra_{i}")], "name": [Field(value=f"Village {i}")],
                    "alias": [Field(value="zzz", properties={"lang": "en"})],
                }) for i in range(count - 3)
            ])
            table.save()
        _replace_village_filter(authoring, app_id, "[2]", "second")
        saved = ops.builder_save(authoring, app_id, 0, 0)
        assert _state(saved.stored_source)["nodeset"].endswith("[2]")
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner, label="large-index") as served:
            archive = observe.release_archive(served)
            answer, submissions = _app(served, archive, "second", commands=[FORM], controls=True, delivered=True,
                                       questions={"/data/village": ["1"]})
            form = _completed_walk(answer, FORM)
            village, = (q for screen in form["screens"] for q in screen["questions"]
                        if q["reference"] == "/data/village[1]")
            submitted, = submissions
            code = etree.fromstring(submitted).findtext("{*}village")
            write_evidence(f"android-indexed-boundary-{count}", {"choices": village["control"]["choices"], "code": code})
            expected = ("Rusumo", "v3") if count == 1000 else ("Mbeya", "v2")
            assert [(c["label"], c["value"]) for c in village["control"]["choices"]] == [expected]
            assert code == expected[1]


@pytest.mark.parametrize("source", ["named-question", "named-group", "form-root", "hidden", "first-child", "repeat-rows", "designer-roster"])
def test_itemset_over_a_prior_answer_in_the_main_instance(hq, editor_driver, formplayer_runner, source):
    """Vellum's advanced source and the worker both read a value in the open form."""
    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, authoring = _district_source(unit, document, editor_driver)
        with authoring.step("enable-advanced-source"):
            body, content_type = ops.form_body([("advanced_itemsets", "on")])
            ops.post(authoring, "edit_add_ons", [app_id], body, content_type, "the advanced itemset add-on")
        path = "/data/village"
        nodeset, projection = {
            "named-question": ("/data/farmer_name[. != '']", "."),
            "first-child": ("/data/*[1][. != '']", "."),
            "named-group": ("/data/roster", "member"),
            "form-root": ("/data", "farmer_name"),
            "hidden": ("/data/helper", "."),
            "repeat-rows": ("/data/roster", "member"),
            "designer-roster": ("/data/roster", "member"),
        }[source]
        if source in {"named-group", "hidden"}:
            questions = [
                {"type": "Group", "id": "roster", "label": "Roster"},
                {"type": "Text", "id": "member", "label": "Member", "parent": "#form/roster"},
            ] if source == "named-group" else [
                {"type": "DataBindOnly", "id": "helper", "properties": {"calculateAttr": "'visit_23'"}},
            ]
            saved = ops.builder_save(authoring, app_id, 0, 0, edit={"way": "add-questions", "questions": questions})
            assert saved.saved and not saved.question_errors(), (saved.save_refusal, saved.question_errors())
        if source == "repeat-rows":
            def add_roster(root, _form):
                model, = root.xpath("//*[local-name()='model']")
                data, = model.xpath("./*[local-name()='instance' and not(@src)]/*[1]")
                xf = etree.QName(model).namespace
                jr = "http://openrosa.org/javarosa"
                etree.SubElement(data, "roster_size").text = "1"
                etree.SubElement(model, f"{{{xf}}}bind", {"nodeset": "/data/roster_size", "type": "xsd:int"})
                roster = etree.SubElement(data, "roster", {f"{{{jr}}}template": ""})
                etree.SubElement(roster, "member").text = "visit_23"
                form_body, = root.xpath("//*[local-name()='body']")
                group = etree.Element(f"{{{xf}}}group")
                etree.SubElement(group, f"{{{xf}}}label").text = "Roster"
                repeat = etree.SubElement(group, f"{{{xf}}}repeat", {"nodeset": "/data/roster", f"{{{jr}}}count": "/data/roster_size"})
                member = etree.SubElement(repeat, f"{{{xf}}}input", {"ref": "/data/roster/member"})
                etree.SubElement(member, f"{{{xf}}}label").text = "Member"
                form_body.insert(0, group)
                etree.SubElement(model, f"{{{xf}}}bind", {"nodeset": "/data/roster/member", "type":"xsd:string"})
            ops.set_form_source(authoring, app_id, 0, 0, add_roster, what="roster-choice-source")
        if source == "designer-roster":
            added = ops.builder_save(authoring, app_id, 0, 0, edit={"way": "add-questions", "questions": [
                {"type": "Int", "id": "roster_size", "label": "Number of members", "properties": {"defaultValue": "1"}},
                {"type": "Repeat", "id": "roster", "label": "Roster", "properties": {"repeat_count": "#form/roster_size"}},
                {"type": "Text", "id": "member", "label": "Member", "parent": "#form/roster",
                 "properties": {"defaultValue": "'visit_23'"}},
            ]})
            assert added.saved and not added.question_errors(), (added.save_refusal, added.question_errors())
        saved = ops.builder_save(authoring, app_id, 0, 0, edit={
            "way": "itemset-query", "path": path, "value": nodeset,
        })
        assert saved.saved, saved.save_refusal
        for prop in ("labelRef", "valueRef"):
            saved = ops.builder_save(authoring, app_id, 0, 0, edit={
                "way": "itemset-property", "path": path, "property": prop, "value": projection,
            })
            assert saved.saved, saved.save_refusal
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert not reopened.question_errors(), reopened.question_errors()
        held = _state(reopened.stored_source)
        assert held["nodeset"] == nodeset and held["label"] == [projection] and held["value"] == [projection], held
        if source in {"named-question", "named-group", "form-root"}:
            from proof.webapps.hq import ReleaseRefused
            reason = "Cannot bind repeat" if source == "form-root" else "not its closest containing"
            with pytest.raises(ReleaseRefused, match=reason) as refusal:
                with formplayer.serve(unit, document, app_id, runner=formplayer_runner):
                    pytest.fail("HQ built a form control inside an undeclared repeat")
            write_evidence("main-instance-bound-" + source.removeprefix("named-"), {"editor": held, "build": str(refusal.value)})
            return
        if source == "hidden":
            result = _village_choices(unit, app_id, formplayer_runner, document, "hidden-source", submit=True)
            assert result == {"choices": ["visit_23"], "submitted": "visit_23"}, result
            write_evidence("main-instance-hidden-source", {"editor": held, "worker": result})
            return
        if source == "first-child":
            # Vellum keeps the wildcard, HQ builds it, and this re-answer
            # produces an empty list in the open Formplayer session.
            result = _village_choices(unit, app_id, formplayer_runner, document, "prior-answer-wildcard", earlier="visit_23")
            assert result == {"choices": []}, result
            write_evidence("main-instance-wildcard-choice", {"editor": held, "worker": result})
            return
        from proof.editors.test_service_visit_journey import _reads
        write_evidence("roster-hq-source" if source == "repeat-rows" else "designer-roster-hq-source",
                       _reads(unit, app_id))
        if source == "repeat-rows":
            result = _village_choices(unit, app_id, formplayer_runner, document, "roster-choice", submit=True)
            assert result == {"choices": ["visit_23"], "submitted": "visit_23"}, result
        else:
            result = _village_choices(unit, app_id, formplayer_runner, document, "designer-roster-opening")
            assert result == {"choices": []}, result
        edited = _village_choices(unit, app_id, formplayer_runner, document, "edited-roster-choice", submit=True,
                                  earlier="second_visit", answer_leaf="member",
                                  roster_size=1 if source == "designer-roster" else None)
        assert edited == {"choices": ["second_visit"], "submitted": "second_visit"}, edited
        write_evidence("main-instance-choice" if source == "repeat-rows" else "main-instance-choice-designer-roster",
                       {"editor": held, "worker": result, "editedWorkerAnswer": edited})


@pytest.mark.parametrize("source", ["missing_name", "item-list:meeting.1", "unserved_fixture"])
def test_editor_choice_source_without_a_delivered_instance(hq, editor_driver, formplayer_runner, source):
    from proof.webapps.hq import ReleaseRefused

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, authoring = _district_source(unit, document, editor_driver)
        from proof.matrix.variants.questions import _choice_instance_source
        nodeset = _choice_instance_source(authoring, app_id, source)
        reopened = ops.builder_save(authoring, app_id, 0, 0)
        assert reopened.saved, (reopened.save_refusal, reopened.question_errors())
        root, _item = _itemset(reopened.stored_source)
        editor = _state(reopened.stored_source)
        declarations = [(el.get("id"), el.get("src")) for el in root.xpath("//*[local-name()='instance' and @id]")]
        observed = {"editor": editor, "declarations": declarations, "errors": reopened.question_errors()}
        try:
            screen = _worker(unit, app_id, formplayer_runner, document, "missing-choice-source")
        except ReleaseRefused as failure:
            observed["build"] = str(failure)
        else:
            observed["worker"] = screen
        write_evidence("unserved-choice-" + source.replace(":", "-"), observed)
        assert editor["nodeset"] == nodeset, observed
        if source == "missing_name":
            assert "missing some instance declarations" in observed.get("build", ""), observed
        else:
            expected = ("Instance item-list:meeting.1 not found" if source == "item-list:meeting.1"
                        else "Unable to find lookup table: jr://fixture/unserved_fixture")
            assert observed["worker"]["exception"] == expected, observed


def _lookup_reading_input(reads, subject, restore=None, platform="web-apps"):
    project_data = {
        **{key: reads[key] for key in ("lookupTables", "lookupDefinitions", "fixtureRows", "fixtureDetails")},
        "media": [],
    }
    if restore is not None:
        project_data["workerRestore"] = {
            "username": "journey-editor",
            "answer": {"status": 200, "headers": {"Content-Type": "text/xml"}, "body": restore},
        }
    return {
        "appId": subject,
        "identity": "mint",
        "claims": "full",
        "declaration": {"runsOnlyOn": platform, "splitDatetime": False},
        **{key: reads[key] for key in ("source", "application", "currentVersion")},
        "projectData": project_data,
    }


def _detached_village_details_source(unit, document, editor_driver):
    from corehq.apps.fixtures.models import LookupTable, LookupTableRow

    with unit.operation("detached-village-details:source", b"hq-lookups"):
        app_id, refusal, _ = publish.create_authored(unit, document)
        assert refusal is None
    authoring = Authoring(unit, {}, base=document.id, operation=unit.operation, driver=editor_driver)
    with authoring.step("table:retained-value-detail"):
        table = LookupTable.objects.get(domain=unit.domain, tag="villages")
        column = next(field for field in table.fields if field.name == "name")
        assert "zone" not in column.properties
        assert any(field.is_indexed for field in table.fields)
        for row in LookupTableRow.objects.filter(domain=unit.domain, table=table):
            code = row.fields["id"][0].value
            if code in ("v2", "v3"):
                row.fields["name"][0].properties = {"zone": {"v2": "valley", "v3": "shore"}[code]}
                row.save()

    predicate = "[name/@zone = /data/farmer_name]"
    _replace_village_filter(authoring, app_id, predicate, "worker-chooses-current-zone")
    for edit in (None, {"way": "builder-model", "path": "/data/farmer_name", "label": "Which zone do you work in?"}):
        saved = ops.builder_save(authoring, app_id, 0, 0, **({"edit": edit} if edit else {}))
        assert not saved.question_errors(), saved.question_errors()
        assert _state(saved.stored_source)["nodeset"].endswith(predicate)
    return app_id, authoring


@pytest.mark.reader("android")
def test_android_can_use_a_detail_absent_from_the_first_indexed_lookup_row(hq, editor_driver, formplayer_runner):
    from proof.android import observe
    from proof.android.test_form_reads import FORM, _app, _completed_walk

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, _ = _detached_village_details_source(unit, document, editor_driver)
        observed = {}
        with formplayer.serve(unit, document, app_id, runner=formplayer_runner, label="detached-indexed-details") as served:
            archive = observe.release_archive(served)
            for zone, label, code in (("valley", "Mbeya", "v2"), ("shore", "Rusumo", "v3")):
                answer, submissions = _app(
                    served, archive, f"zone-{zone}", commands=[FORM], controls=True, delivered=True,
                    questions={"/data/farmer_name": [zone], "/data/village": ["1"]},
                )
                form = _completed_walk(answer, FORM)
                village, = (q for screen in form["screens"] for q in screen["questions"]
                            if q["reference"] == "/data/village[1]")
                choices = [(c["label"], c["value"]) for c in village["control"]["choices"]]
                assert choices == [(label, code)], (zone, choices)
                instance, = submissions
                assert etree.fromstring(instance).findtext("{*}village") == code
                observed[zone] = {"choices": choices, "submitted": code}
        write_evidence("android-detached-village-details", observed)


def test_vellum_filter_reads_a_detail_removed_from_the_table_definition(hq, editor_driver, formplayer_runner):
    from proof.editors.test_service_visit_journey import _identity, _reads
    from proof.hq.conftest import nova_shaped_upload
    from proof.matrix import retain

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        app_id, authoring = _detached_village_details_source(unit, document, editor_driver)
        cases = (
            ("valley", {"choices": ["Mbeya"], "submitted": "v2"}),
            ("shore", {"choices": ["Rusumo"], "submitted": "v3"}),
            ("unknown", {"choices": []}),
        )
        workers = {}
        for answer, expected in cases:
            result = _village_choices(unit, app_id, formplayer_runner, document,
                                      f"detached-zone-{answer}", earlier=answer, submit="submitted" in expected)
            assert result == expected, (answer, result)
            workers[answer] = result
        opening = _reads(unit, app_id, detailed_tables=("villages",))
        restore = _signed_lookup_restore(unit)
        original = _identity(unit, app_id)
        request = {"id": "detached-village-details", "mode": "first-read",
                   "input": _lookup_reading_input(opening, "detached-village-details", restore, "android"),
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [read] = retain.run_bundle([request])
        assert read["kind"] == "read", read.get("findings") or read.get("offered")
        doc = read["held"][0]["found"]
        form = doc["formOrder"][doc["moduleOrder"][0]][0]
        question, = (field for field in doc["fields"].values() if field["id"] == "village"
                     and doc["fieldParent"][field["uuid"]] == form)
        label = "Village within your zone"
        [edited] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": question["kind"],
                "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
            }],
        }}])
        assert edited["kind"] == "read", edited.get("findings")
        application = edited["application"]
        with authoring.step("publish:retained-value-detail"):
            published = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert published.status == 200 and published.response["app_id"] == app_id, published
        for _ in range(2):
            reopened = ops.builder_save(authoring, app_id, 0, 0)
            assert not reopened.question_errors() and label in reopened.stored_source
        assert _identity(unit, app_id) == original
        for answer, expected in cases:
            assert _village_choices(unit, app_id, formplayer_runner, document, f"published-{answer}",
                                    earlier=answer, submit="submitted" in expected) == expected

        reopened = _reads(unit, app_id, detailed_tables=("villages",))
        assert reopened["lookupDefinitions"] == opening["lookupDefinitions"]
        assert reopened["fixtureDetails"] == opening["fixtureDetails"]
        [read_published] = retain.run_bundle([{**request, "input": _lookup_reading_input(
            reopened, "detached-village-details", _signed_lookup_restore(unit), "android",
        )}])
        assert read_published["kind"] == "read", read_published.get("findings")
        baseline = {key: value for key, value in read_published["held"][0]["found"].items()
                    if key not in {"fieldParent", "refIndex"}}
        later_label = "Pick a village in your zone"
        later = ops.builder_save(authoring, app_id, 0, 0, edit={
            "way": "builder-model", "path": "/data/village", "label": later_label,
        })
        assert not later.question_errors() and later_label in later.stored_source
        assert _identity(unit, app_id) == original
        later_reads = _reads(unit, app_id, detailed_tables=("villages",))
        [review] = retain.run_bundle([{**request, "input": _lookup_reading_input(
            later_reads, "detached-village-details", _signed_lookup_restore(unit), "android",
        ), "expected": baseline, "reviewChanges": True}])
        assert review["kind"] == "read" and review["review"]["kind"] == "changes", review
        assert review["review"]["target"]["fields"][question["uuid"]]["label"] == {
            "parts": [{"kind": "text", "text": later_label}],
        }
        write_evidence("detached-village-details-workers", workers)
        write_evidence("detached-village-details-hq-source", opening)
        write_evidence("detached-village-details-restore", {"xml": restore})
        write_evidence("detached-village-details-update", application)
        write_evidence("detached-village-details-later", later_reads)
        write_evidence("detached-village-details-review", {"identity": original, "review": review["review"]})


@pytest.mark.parametrize("shape", [
    "row-details-only", "duplicated-field", "empty-definition", "duplicated-indexed-field", "duplicated-details",
])
def test_vellum_reopens_lookup_reads_with_unusual_definitions(hq, editor_driver, formplayer_runner, shape):
    import json

    from corehq.apps.fixtures.models import Field, LookupTable, LookupTableRow, TypeField
    from proof.editors.test_service_visit_journey import _identity, _reads
    from proof.hq.conftest import nova_shaped_upload
    from proof.matrix import retain

    document = corpus_document("hq-lookups")
    with hq_check(document.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("lookup-definition-shape:source", shape.encode()):
            app_id, refusal, _ = publish.create_authored(unit, document)
            assert refusal is None
        authoring = Authoring(unit, {}, base=document.id, operation=unit.operation, driver=editor_driver)
        with authoring.step("table:" + shape):
            source = LookupTable.objects.get(domain=unit.domain, tag="villages")
            tag = "unusual_villages"
            indexed = shape == "duplicated-indexed-field"
            if shape in {"duplicated-field", "duplicated-indexed-field"}:
                fields = [
                    TypeField(name="id"),
                    TypeField(name="name", is_indexed=indexed),
                    TypeField(name="name", is_indexed=indexed),
                ]
                attributes = []
            elif shape == "duplicated-details":
                fields = [TypeField(name="name", properties=["zone", "zone"])]
                attributes = ["id", "id"]
            else:
                fields = []
                attributes = ["id", "name"] if shape == "row-details-only" else []
            table = LookupTable.objects.create(
                domain=unit.domain, tag=tag, is_global=True, fields=fields, item_attributes=attributes,
            )
            for row in LookupTableRow.objects.filter(domain=unit.domain, table=source):
                values = {name: row.fields[name] for name in {field.name for field in fields}}
                if shape == "duplicated-details":
                    values["name"] = [Field(values["name"][0].value, {"zone": "north"})]
                LookupTableRow.objects.create(
                    domain=unit.domain, table=table, sort_key=row.sort_key,
                    item_attributes={name: row.fields[name][0].value for name in attributes},
                    fields=values,
                )

        fixture_id = f"item-list:{tag}"
        row_path = f"instance('{fixture_id}')/{tag}_list/{tag}"
        if shape == "empty-definition":
            formula, expected = f"count({row_path})", "3"
        elif shape == "duplicated-indexed-field":
            formula, expected = f"string({row_path}[id = 'v2']/name[2])", "Mbeya"
        elif shape == "duplicated-details":
            formula, expected = f"concat({row_path}[2]/@id, '-', {row_path}[2]/name/@zone)", "v2-north"
        else:
            leaf = "@name" if shape == "row-details-only" else "name[2]"
            formula, expected = f"string({row_path}[2]/{leaf})", "Mbeya"

        def configure_read(root, _form):
            model, = root.xpath("//*[local-name()='model']")
            data, = model.xpath("./*[local-name()='instance' and not(@src)]/*[1]")
            namespace = etree.QName(data).namespace
            etree.SubElement(data, f"{{{namespace}}}lookup_check")
            declaration = etree.Element("{http://www.w3.org/2002/xforms}instance",
                                        id=fixture_id, src=f"jr://fixture/{fixture_id}")
            model.insert(1, declaration)
            etree.SubElement(model, "{http://www.w3.org/2002/xforms}bind",
                             nodeset="/data/lookup_check", calculate=formula, type="xsd:string")

        ops.set_form_source(authoring, app_id, 0, 0, configure_read, what=shape)
        for _ in range(2):
            saved = ops.builder_save(authoring, app_id, 0, 0)
            assert not saved.question_errors(), saved.question_errors()
            stored = etree.fromstring(saved.stored_source.encode())
            held = stored.xpath("//*[local-name()='bind' and @nodeset='/data/lookup_check']/@calculate")
            assert held == [formula], held
        restore = _signed_lookup_restore(unit)
        items = etree.fromstring(restore.encode()).xpath(
            "//*[local-name()='fixture' and @id=$id]/*/*", id=f"item-list:{tag}",
        )
        assert len(items) == 3
        if shape in {"duplicated-field", "duplicated-indexed-field"}:
            assert items[1].xpath("./*[local-name()='name']/text()") == ["Mbeya", "Mbeya"]
            indices = etree.fromstring(restore.encode()).xpath(
                "//*[local-name()='schema' and @id=$id]/*/*/text()", id=fixture_id,
            )
            assert indices == (["name", "name"] if indexed else []), indices
        elif shape == "duplicated-details":
            assert dict(items[1].attrib) == {"id": "v2"}
            assert items[1].xpath("./*/@zone") == ["north"]
        elif shape == "row-details-only":
            assert [dict(row.attrib) for row in items][1] == {"id": "v2", "name": "Mbeya"}
        else:
            assert all(not row.attrib and not len(row) for row in items)

        def submit(label, farmer_label=None):
            with formplayer.serve(unit, document, app_id, runner=formplayer_runner, label=shape) as served, served.run(label):
                web = apps.web(formplayer_runner, served)
                screen = _opened(web)
                assert screen_kind(screen) == "form", screen
                questions = {q.get("binding"): q for q in _questions(screen["tree"])}
                if farmer_label is not None:
                    assert farmer_label in json.dumps(questions["/data/farmer_name"]), questions
                assert questions["/data/district"]["choices"] == ["Upper valley", "Lower valley"]
                reply = web.submit(screen["session_id"], {})
                assert reply.get("status") == "success", reply
                submission, = served.hq.submissions
                return etree.fromstring(submission.instance).findtext("{*}lookup_check")

        before = submit("before-nova-edit")
        assert before == expected, before
        opened = _reads(unit, app_id, detailed_tables=(tag,))
        original = _identity(unit, app_id)

        def reading_input(reads):
            return _lookup_reading_input(reads, f"native-lookup-{shape}")

        request = {"id": f"native-lookup-{shape}", "mode": "first-read", "input": reading_input(opened),
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [read] = retain.run_bundle([request])
        assert read["kind"] == "read", read.get("findings") or read.get("offered")
        doc = read["held"][0]["found"]
        form = doc["formOrder"][doc["moduleOrder"][0]][0]
        question, = (field for field in doc["fields"].values() if field["id"] == "farmer_name"
                     and doc["fieldParent"][field["uuid"]] == form)
        label = "Farmer name for the lookup visit"
        [edited] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateField", "uuid": question["uuid"], "targetKind": question["kind"],
                "patch": {"label": {"parts": [{"kind": "text", "text": label}]}},
            }],
        }}])
        assert edited["kind"] == "read", edited.get("findings")
        application = edited["application"]
        with authoring.step("publish:" + shape):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
        for _ in range(2):
            reopened = ops.builder_save(authoring, app_id, 0, 0)
            assert not reopened.question_errors() and label in reopened.stored_source
        assert _identity(unit, app_id) == original
        value = submit("after-nova-edit", label)
        assert value == before, value

        published = _reads(unit, app_id, detailed_tables=(tag,))
        assert opened["lookupDefinitions"] == published["lookupDefinitions"]
        assert opened["fixtureDetails"] == published["fixtureDetails"]
        [read_published] = retain.run_bundle([{**request, "input": reading_input(published)}])
        assert read_published["kind"] == "read", read_published.get("findings")
        baseline = {key: value for key, value in read_published["held"][0]["found"].items()
                    if key not in {"fieldParent", "refIndex"}}
        later_label = "Farmer's name as recorded in HQ"
        later = ops.builder_save(authoring, app_id, 0, 0, edit={
            "way": "builder-model", "path": "/data/farmer_name", "label": later_label,
        })
        assert not later.question_errors() and later_label in later.stored_source
        assert _identity(unit, app_id) == original
        [review] = retain.run_bundle([{**request, "input": reading_input(_reads(unit, app_id, detailed_tables=(tag,))),
                                       "expected": baseline, "reviewChanges": True}])
        assert review["kind"] == "read" and review["review"]["kind"] == "changes", review
        target = review["review"]["target"]["fields"][question["uuid"]]
        assert target["label"] == {"parts": [{"kind": "text", "text": later_label}]}, target
        assert submit("after-hq-edit", later_label) == value
        write_evidence(f"{shape}-village-worker", {"formula": formula, "value": value})
        write_evidence(f"{shape}-village-hq-source", opened)
        write_evidence(f"{shape}-village-restore", {"xml": restore})
        write_evidence(f"{shape}-village-review", {"identity": original, "review": review["review"]})
