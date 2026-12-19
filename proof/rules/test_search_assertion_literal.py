"""The worker must compare the exact escaped text, with its instance declarations unchanged."""

from pathlib import Path

import pytest
from lxml import etree

from proof.rules.conftest import build_differences, edited, published, shown, stored_differences
from proof.rules.search_assertion_literal import RULE, normalize, protect

VALUE = "instance(&apos;search-input:results&apos;)"
SOURCE = f"'{VALUE}'"
SPLIT = "concat('instance(&', 'apos;search-input:results&', 'apos;)')"
DIFFERENT = SPLIT.replace("results", "result")


def _test(literal):
    return f"string-length({literal}) = {len(VALUE)}"


def test_only_protects_the_original_literal_in_the_two_assertions():
    assert protect(_test(SOURCE)) == _test(SPLIT)
    assert protect(_test(SPLIT)) == _test(SPLIT)
    assert protect(f"concat(., {SOURCE})") == SPLIT.replace("concat(", "concat(., ")
    assert protect(_test(SOURCE.replace("&apos;", "&amp;apos;"))) != _test(SPLIT)
    assert protect(_test(DIFFERENT)) != _test(SPLIT)
    numeric = "'instan&#99;e(&#x27;item-list:t&#x27;)'"
    assert protect(numeric) == "concat('instan&', '#99;e(&', '#x27;item-list:t&', '#x27;)')"
    assert protect("'a&b'") == "'a&b'"
    root = etree.fromstring("<suite><prompt><validation/><required/></prompt><assert/></suite>")
    for item in root.xpath(".//prompt/*|.//assert"):
        item.set("test", _test(SOURCE))
    normalize(root)
    assert root.xpath(".//prompt/*/@test") == [_test(SPLIT)] * 2
    assert root.xpath(".//assert/@test") == [_test(SOURCE)]


def _checked(literal):
    def apply(doc):
        [field] = [item for item in doc["modules"][0]["search_config"]["properties"] if item["name"] == "code"]
        # Both spellings have a real use of this instance. The rule never hides a changed declaration.
        test = f"count(instance('search-input:results')/input/field) >= 0 and {_test(literal)}"
        field["required"] = {"doc_type": "Assertion", "test": test, "text": {"en": "Enter a code."}}
        field["validations"] = [{"doc_type": "Assertion", "test": test, "text": {"en": "Check the code."}}]

    return apply


def test_hq_keeps_the_same_declarations_and_only_the_check_text_differs(rule_documents, hq, core_runner):
    with published(rule_documents["case-list-local"], core_runner) as app:
        source, split, changed = [app.spell(doc=edited(_checked(test))) for test in (SOURCE, SPLIT, DIFFERENT)]
    for each in (source, split, changed):
        assert each.build.files is not None and not each.build.raised, each.build.raised
    for compare, key in ((stored_differences, "stored"), (build_differences, "build")):
        before, after, other = [getattr(item, key) for item in (source, split, changed)]
        differences = shown(compare(before, after))
        assert differences and all("/required" in path or "/validation" in path for _, path, _ in differences)
        assert compare(before, after, rules=(RULE,)) == []
        assert compare(before, other, rules=(RULE,))


@pytest.mark.reader("webapps")
def test_the_client_checks_the_original_text_in_either_spelling(
    rule_documents, hq, formplayer_runner, editor_driver,
):
    from proof.observe import casedata
    from proof.webapps import hq as webapps_hq
    from proof.webapps import steps
    from proof.webapps.session import Session

    restore = (Path(__file__).resolve().parents[1] / "webapps" / "fixtures" / "restore-search-filter.xml").read_bytes()
    database = casedata.database_of_restore(restore.replace(b"Matching client", b"amina"))
    with webapps_hq.authored_project(rule_documents["hq-search"], "B") as project:
        for label, literal in (("original", SOURCE), ("protected", SPLIT), ("changed", DIFFERENT)):
            def apply(app, literal=literal):
                app["cloudcare_enabled"] = True
                field = app["modules"][0]["search_config"]["properties"][0]
                [guard] = field["validations"]
                guard["test"] = f"({_test(literal)}) and ({guard['test']})"
                guard["text"] = {}

            with project.released(formplayer_runner, change=apply, database=database, label=label) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    *steps.arrive(any_screen=True), *steps.type_prompt(0, "amina"), steps.SCREEN,
                ])
                assert not run.page_errors and not run.dialogs, (label, run.page_errors, run.dialogs)
                assert not any(row.get("missed") for row in run.outcomes), (label, run.outcomes)
                error = run.screens[-1]["query"]["prompts"][0]["error"]
                assert bool(error) == (label == "changed"), (label, error)
