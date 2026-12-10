"""The rule ``search-check-grouping`` is sound: every reader of a Search field's check reads it alike with or without
the parentheses the rule leaves out.

Contract: the rule leaves out the parentheses around a Search field's whole check, and around a conjunct of its
``and`` chain that holds no ``or`` at its top, in the app document and in the suite's ``prompt/validation@test``,
and leaves every other text. The readers of the check are HQ's build, which writes the stored test into the suite,
and Core's ``QueryPrompt.isInvalidInput``, which Formplayer runs on each answer a worker types, the Web Apps
client showing what Formplayer hands it. The plausible failures: HQ's build writing the two spellings otherwise
than as the test alone; Formplayer accepting or refusing an answer in one spelling it treats otherwise in the
other, or showing another message; the rule leaving out a parenthesis that holds an ``or`` (``(a or b) and c`` is
not ``a or b and c``), or one Core reads as a function's or a path's, or gluing two tokens into one; the rule
leaving a grouped ``true()`` ahead of the guard that ``search-check-true-before-guard`` then cannot read; and the
rule reading a check that is not a Search field's.

``case-list-local``'s menu searches by one field, ``code``. Its stored app is written with a check on that field,
Nova's quote guard beside a second clause, with and without parentheses: HQ builds every spelling whole, the
builds and the stored apps differ at that check alone, which the rule erases, and an ``or`` grouped ahead of the
guard stays apart. ``hq-search``'s Clients search, as Nova's republish leaves it, carries Nova's own guard on its
name field; released with no message as Nova spells it, grouped, grouped after ``true()``, and with a second
clause that refuses a capital first letter, without and with parentheses, Formplayer and the Web Apps client accept
and refuse the same answers with Core's own message, and run the search alike.
"""

from __future__ import annotations

import copy
import io
import zipfile
from pathlib import Path

import pytest
from lxml import etree

from proof.rules.conftest import build_differences, edited, published, shown, stored_differences
from proof.rules.search_check_grouping import RULE, normalize, without_grouping
from proof.rules.search_check_true_before_guard import RULE as TRUE_RULE

DOCUMENT = "case-list-local"
SEARCH_DOCUMENT = "hq-search"
ANSWER = "instance('search-input:results')/input/field[@name = '{}']"


def _guard(name):
    """Nova's guard of a field whose answer a search writes between quote marks."""
    answer = ANSWER.format(name)
    return f"not(count({answer}) and contains({answer}, \"'\") and contains({answer}, '\"'))"


def _capital(name):
    """A clause refusing an answer that starts with a capital A."""
    return f"not(starts-with({ANSWER.format(name)}, 'A'))"


GUARD = _guard("n")
OTHER = _capital("n")


# The rule over texts alone --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "left"),
    [
        (f"({GUARD})", GUARD),
        (f"(({GUARD}))", GUARD),
        (f"( {GUARD} )", GUARD),
        (f"({GUARD}) and ({OTHER})", f"{GUARD} and {OTHER}"),
        (f"({GUARD} and {OTHER})", f"{GUARD} and {OTHER}"),
        (f"{GUARD} and ({OTHER})", f"{GUARD} and {OTHER}"),
        (f"(({GUARD}) and ({OTHER}))", f"{GUARD} and {OTHER}"),
        (f"true() and ({GUARD})", f"true() and {GUARD}"),
        (f"(true() and {GUARD})", f"true() and {GUARD}"),
        (f"(true()) and ({GUARD})", f"true() and {GUARD}"),
        (f"(true() and ({GUARD}))", f"true() and {GUARD}"),
        ("(a or b)", "a or b"),
        ("((a or b)) and c", "(a or b) and c"),
        ("(a and b) and c", "a and b and c"),
        ("x and(y)", "x and y"),
        ("(x)and y", "x and y"),
        ("(a)/b and (c)", "(a)/b and c"),
        ("f(a) and (b)", "f(a) and b"),
        ("x and ('é')", "x and 'é'"),
        ("('é' = \"ü\") and (y)", "'é' = \"ü\" and y"),
    ],
)
def test_parentheses_core_reads_as_no_difference_are_left_out(text, left):
    assert without_grouping(text) == left


@pytest.mark.parametrize(
    "text",
    [
        GUARD,
        f"{GUARD} and {OTHER}",
        "(a or b) and c",
        "a and (b or c)",
        "a or (b) and (c)",
        "(a)[1] and b",
        "(a) = b",
        "-(a) and b",
        "f((a))",
        "x and (é)",
        "(x) and é = 'é'",
    ],
)
def test_every_other_text_is_left_as_it_stands(text):
    assert without_grouping(text) == text


@pytest.mark.parametrize(
    "text",
    [f"true() and ({GUARD})", f"(true() and {GUARD})", f"(true()) and (({GUARD}))", f"(true() and ({GUARD}))"],
)
def test_a_true_ahead_of_a_grouped_guard_is_read_once_the_group_is(text):
    assert TRUE_RULE.normalize({"modules": [_search(text)]}) != {"modules": [_search(GUARD)]}
    app = {"modules": [_search(text)]}
    for rule in (RULE, TRUE_RULE):
        app = rule.normalize(app)
    assert app == {"modules": [_search(GUARD)]}


def _search(test):
    return {"search_config": {"properties": [{"name": "n", "validations": [{"test": test, "text": {}}]}]}}


def test_only_a_search_fields_check_is_read():
    grouped = f"({GUARD})"
    app = {
        "modules": [
            {
                "search_config": {
                    "properties": [
                        {
                            "name": "n",
                            "required": {"test": grouped},
                            "validations": [{"test": grouped, "text": {}}],
                        }
                    ],
                    "search_button_display_condition": grouped,
                },
                "case_details": {"short": {"filter": grouped}},
            }
        ]
    }
    normalize(app)
    module = app["modules"][0]
    assert module["search_config"]["properties"][0]["validations"][0]["test"] == GUARD
    assert module["search_config"]["properties"][0]["required"]["test"] == grouped
    assert module["search_config"]["search_button_display_condition"] == grouped
    assert module["case_details"]["short"]["filter"] == grouped

    attribute = grouped.replace('"', "&quot;")
    suite = etree.fromstring(
        "<suite><remote-request><session><query>"
        f'<prompt key="n"><validation test="{attribute}"/><required test="{attribute}"/></prompt>'
        "</query></session></remote-request>"
        f'<entry><assertions><assert test="{attribute}"/></assertions></entry>'
        "</suite>"
    )
    normalize(suite)
    assert suite.find(".//prompt/validation").get("test") == GUARD
    assert suite.find(".//prompt/required").get("test") == grouped
    assert suite.find(".//assert").get("test") == grouped
    assert RULE.applies_to("app.json") and RULE.applies_to("suite.xml") and RULE.applies_to("profile-1/suite.xml")
    assert not RULE.applies_to("form:0.0")


# HQ's build ------------------------------------------------------------------------------------------------------


def _prompt(doc, name):
    found = [
        prompt
        for prompt in ((doc["modules"][0].get("search_config") or {}).get("properties") or [])
        if prompt.get("name") == name
    ]
    if len(found) != 1:
        pytest.fail(f"{DOCUMENT}'s first menu has no one Search field named {name}, which the test writes a check on.")
    return found[0]


def _checked(test):
    def change(doc):
        _prompt(doc, "code")["validations"] = [{"doc_type": "Assertion", "test": test, "text": {}}]

    return change


def _check_differences(differences):
    return [one for one in shown(differences) if "validation" in one[1] or "validations" in one[1]]


def test_hq_builds_each_spelling_with_the_check_alone_apart(rule_documents, hq, core_runner):
    guard, other = _guard("code"), _capital("code")
    with published(rule_documents[DOCUMENT], core_runner) as app:
        alone = app.spell(doc=edited(_checked(guard)))
        both = app.spell(doc=edited(_checked(f"{guard} and {other}")))
        spelled = {
            "(G)": (alone, app.spell(doc=edited(_checked(f"(({guard}))")))),
            "(G) and (X)": (both, app.spell(doc=edited(_checked(f"({guard}) and ({other})")))),
            "(G and X)": (both, app.spell(doc=edited(_checked(f"({guard} and {other})")))),
        }
        # ``(false() or true()) and G`` and ``false() or true() and G`` are two expressions to Core; the rule
        # leaves the group that holds an ``or``.
        either = app.spell(doc=edited(_checked(f"false() or true() and {guard}")))
        grouped_either = app.spell(doc=edited(_checked(f"(false() or true()) and {guard}")))

    for each in (alone, both, either, grouped_either, *(one for _, one in spelled.values())):
        assert each.build.files is not None and not each.build.raised, each.build.raised
    for name, (plain, grouped) in spelled.items():
        built = shown(build_differences(plain.build, grouped.build))
        assert built, f"the spelling {name} built the same suite, so the test shows nothing"
        assert all("/validation" in path and path.endswith("@test") for _, path, _ in built), built
        assert build_differences(plain.build, grouped.build, rules=(RULE,)) == []
        stored = shown(stored_differences(plain.stored, grouped.stored))
        assert stored and all("/validations/" in path for _, path, _ in stored), stored
        assert stored_differences(plain.stored, grouped.stored, rules=(RULE,)) == []
    assert _check_differences(build_differences(either.build, grouped_either.build, rules=(RULE,))), (
        "the rule erased a group that holds an or"
    )
    assert _check_differences(stored_differences(either.stored, grouped_either.stored, rules=(RULE,)))


# Formplayer and the Web Apps client ------------------------------------------------------------------------------


QUOTES = "a'\""
CORE_MESSAGE = "Sorry, this response is invalid!"


def _searches(search):
    """A released search configuration as the two rules read it."""
    app = {"modules": [{"search_config": copy.deepcopy(search)}]}
    for rule in (RULE, TRUE_RULE):
        app = rule.normalize(app)
    return app["modules"][0]["search_config"]


@pytest.mark.reader("webapps")  # beside Formplayer, which its fixture starts: it reads the client's screens too
def test_formplayer_and_the_client_check_a_search_answer_alike_grouped_or_not(
    rule_documents, hq, formplayer_runner, editor_driver
):
    from proof.observe import casedata
    from proof.webapps import hq as webapps_hq
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = rule_documents[SEARCH_DOCUMENT]
    restore = (Path(__file__).resolve().parents[1] / "webapps" / "fixtures" / "restore-search-filter.xml").read_bytes()
    database = casedata.database_of_restore(restore.replace(b"Matching client", b"amina"))
    # ``{g}`` is the field's guard as Nova's republish leaves it, ``{x}`` a clause refusing a capital first letter.
    spellings = {
        "G": "{g}",
        "(G)": "({g})",
        "true() and (G)": "true() and ({g})",
        "(true() and G)": "(true() and {g})",
        "G and X": "{g} and {x}",
        "(G) and (X)": "({g}) and ({x})",
    }
    seen, suites, searches = {}, {}, {}
    with webapps_hq.authored_project(document, "B") as project:
        for label, template in spellings.items():

            def apply(app, template=template):
                app["cloudcare_enabled"] = True
                field = app["modules"][0]["search_config"]["properties"][0]
                [guard] = field["validations"]
                test = template.format(g=guard["test"], x=_capital(field["name"]))
                field["validations"] = [{"test": test, "text": {}, "doc_type": "Assertion"}]

            with project.released(formplayer_runner, change=apply, database=database, label=label) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Client search"),
                    *steps.choose("Clients"),
                    *steps.choose("Followup Form"),
                    *steps.arrive(any_screen=True),
                    steps.SCREEN,
                    *steps.type_prompt(0, "Amina"),
                    steps.SCREEN,
                    *steps.type_prompt(0, QUOTES),
                    steps.SCREEN,
                    *steps.type_prompt(0, "amina"),
                    steps.SCREEN,
                    *steps.run_search(),
                    *steps.arrive(any_screen=True),
                    steps.SCREEN,
                ])
                with zipfile.ZipFile(io.BytesIO(release.archive())) as archive:
                    suites[label] = archive.read("suite.xml")
                searches[label] = release.doc["modules"][0]["search_config"]
                assert run.page_errors == [] and run.dialogs == [], (label, run.page_errors, run.dialogs)
                assert not any(outcome.get("missed") for outcome in run.outcomes), (label, run.outcomes)
                seen[label] = {
                    "errors": [screen["query"]["prompts"][0]["error"] for screen in run.screens[:4]],
                    "requests": [search.values("_xpath_query") for search in release.hq.searches],
                    "rows": [row["id"] for row in (run.screens[-1].get("list") or {}).get("rows") or []],
                }

    guard = seen["G"]
    assert not guard["errors"][0] and not guard["errors"][1] and not guard["errors"][3], guard
    assert guard["errors"][2] == CORE_MESSAGE, guard
    assert guard["rows"] == ["row-client-both"], guard
    both = seen["G and X"]
    assert both["errors"][1] == CORE_MESSAGE and both["errors"][2] == CORE_MESSAGE, both
    assert not both["errors"][3] and both["rows"] == guard["rows"], both
    for label, plain in (("(G)", "G"), ("true() and (G)", "G"), ("(true() and G)", "G"), ("(G) and (X)", "G and X")):
        assert seen[label] == seen[plain], (label, seen[label], seen[plain])
        assert _searches(searches[label]) == _searches(searches[plain]), label

    from proof.checks.compare.xml_tree import compare_xml

    def checks(label, plain, rules=()):
        return [
            difference
            for difference in compare_xml(
                suites[plain], suites[label], check="proof4", document="-", artifact="suite.xml", normalize=rules
            )
            if "/validation" in difference.path
        ]

    for label, plain in (("(G)", "G"), ("true() and (G)", "G"), ("(true() and G)", "G"), ("(G) and (X)", "G and X")):
        assert checks(label, plain), f"the release in the spelling {label} built the same check"
        assert checks(label, plain, (RULE.normalize, TRUE_RULE.normalize)) == []
    assert checks("true() and (G)", "G", (RULE.normalize,)), "the grouping rule alone erased the leading true()"
