"""The rule ``search-check-true-before-guard`` is sound: every reader of a Search field's check reads ``true() and
X`` as ``X`` where ``X`` is a Boolean.

Contract: the rule leaves out the ``true()`` conjuncts, bare or in parentheses, at the start of a
Search field's check in the app document and in the suite's ``prompt/validation@test``, where what is left is a
Boolean whatever it reads, and leaves every other text. The readers of the check are HQ's build, which writes the
stored test into the suite, and Core's ``QueryPrompt.isInvalidInput``, which Formplayer runs on each answer a
worker types, the Web Apps client showing what Formplayer hands it. The plausible failures: HQ's build writing
the two spellings otherwise than as the test alone; Formplayer accepting or refusing an answer in one spelling
it treats otherwise in the other, or showing another message; the rule erasing a ``true()`` whose rest is no
Boolean (``true() and <a path>``, whose value Core casts differs), a ``false()``, a ``true()`` after the rest,
or an ``or``; and the rule reading a check that is not a Search field's.

``case-list-local``'s menu searches by one field, ``code``. Its stored app is written with a check on that field
that refuses an answer holding both quote marks, as Nova spells it and with ``true()`` and ``(true())`` ahead of
it: HQ builds all three whole, the builds and the stored apps differ at that check alone, which the rule erases,
and a third spelling, ``false()`` ahead of it, stays apart. ``hq-search``'s Clients search, as Nova's republish
leaves it, carries Nova's own guard on its name field; released in each spelling with no message, Formplayer
and the Web Apps client accept a plain name, refuse one with both quote marks with Core's own message, and run
the search alike, and refuse even a plain name under ``false()``.
"""

from __future__ import annotations

import copy
import io
import zipfile
from pathlib import Path

import pytest
from lxml import etree

from proof.rules.conftest import build_differences, edited, published, shown, stored_differences
from proof.rules.search_check_true_before_guard import RULE, normalize, without_leading_true

DOCUMENT = "case-list-local"
SEARCH_DOCUMENT = "hq-search"
ANSWER = "instance('search-input:results')/input/field[@name = '{}']"


def _guard(name):
    """Nova's guard of a field whose answer a search writes between quote marks."""
    answer = ANSWER.format(name)
    return f"not(count({answer}) and contains({answer}, \"'\") and contains({answer}, '\"'))"


GUARD = _guard("n")


# The rule over texts alone --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "left"),
    [
        (f"true() and {GUARD}", GUARD),
        (f"(true()) and {GUARD}", GUARD),
        (f"true() and (true()) and {GUARD}", GUARD),
        (f"true()  and\n{GUARD}", GUARD),
        (f"((true())) and {GUARD}", GUARD),
        ("true() and a = 'b'", "a = 'b'"),
        ("true() and x and y", "x and y"),
        ("true() and x or y", "x or y"),
        ("true() and boolean(x)", "boolean(x)"),
        (f"true() and ({GUARD})", f"({GUARD})"),
        ("true() and (a = b)", "(a = b)"),
    ],
)
def test_a_leading_true_before_a_boolean_is_left_out(text, left):
    assert without_leading_true(text) == left


@pytest.mark.parametrize(
    "text",
    [
        GUARD,
        "true()",
        "true() and instance('casedb')/casedb/case[1]/@case_id",
        "true() and concat('a', 'b')",
        "true() and not(x) + 1",
        "true() and (a)",
        "true() and a[b = c]",
        f"false() and {GUARD}",
        f"{GUARD} and true()",
        f"true() or {GUARD}",
        f"(true() and x) and {GUARD}",
        "true() and x = 'é' and é",
    ],
)
def test_every_other_text_is_left_as_it_stands(text):
    assert without_leading_true(text) == text


def test_only_a_search_fields_check_is_read():
    app = {
        "modules": [
            {
                "search_config": {
                    "properties": [
                        {
                            "name": "n",
                            "required": {"test": f"true() and {GUARD}"},
                            "validations": [{"test": f"true() and {GUARD}", "text": {}}],
                        }
                    ],
                    "search_button_display_condition": f"true() and {GUARD}",
                },
                "case_details": {"short": {"filter": f"true() and {GUARD}"}},
            }
        ]
    }
    normalize(app)
    module = app["modules"][0]
    assert module["search_config"]["properties"][0]["validations"][0]["test"] == GUARD
    assert module["search_config"]["properties"][0]["required"]["test"] == f"true() and {GUARD}"
    assert module["search_config"]["search_button_display_condition"] == f"true() and {GUARD}"
    assert module["case_details"]["short"]["filter"] == f"true() and {GUARD}"

    suite = etree.fromstring(
        "<suite><remote-request><session><query>"
        f'<prompt key="n"><validation test="true() and {GUARD.replace(chr(34), "&quot;")}"/>'
        f'<required test="true() and {GUARD.replace(chr(34), "&quot;")}"/></prompt>'
        "</query></session></remote-request>"
        f'<entry><assertions><assert test="true() and {GUARD.replace(chr(34), "&quot;")}"/></assertions></entry>'
        "</suite>"
    )
    normalize(suite)
    assert suite.find(".//prompt/validation").get("test") == GUARD
    assert suite.find(".//prompt/required").get("test") == f"true() and {GUARD}"
    assert suite.find(".//assert").get("test") == f"true() and {GUARD}"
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
    guard = _guard("code")
    with published(rule_documents[DOCUMENT], core_runner) as app:
        nova = app.spell(doc=edited(_checked(guard)))
        spelled = {
            "true()": app.spell(doc=edited(_checked(f"true() and {guard}"))),
            "(true())": app.spell(doc=edited(_checked(f"(true()) and {guard}"))),
        }
        other = app.spell(doc=edited(_checked(f"false() and {guard}")))

    for each in (nova, other, *spelled.values()):
        assert each.build.files is not None and not each.build.raised, each.build.raised
    for name, each in spelled.items():
        built = shown(build_differences(nova.build, each.build))
        assert built, f"the spelling {name} built the same suite, so the test shows nothing"
        assert all("/validation" in path and path.endswith("@test") for _, path, _ in built), built
        assert build_differences(nova.build, each.build, rules=(RULE,)) == []
        stored = shown(stored_differences(nova.stored, each.stored))
        assert stored and all("/validations/" in path for _, path, _ in stored), stored
        assert stored_differences(nova.stored, each.stored, rules=(RULE,)) == []
    assert _check_differences(build_differences(nova.build, other.build, rules=(RULE,))), "the rule erased false()"
    assert _check_differences(stored_differences(nova.stored, other.stored, rules=(RULE,)))


# Formplayer and the Web Apps client ------------------------------------------------------------------------------


QUOTES = "a'\""


def _searches(search):
    """A released search configuration as the rule reads it."""
    return normalize({"modules": [{"search_config": copy.deepcopy(search)}]})["modules"][0]["search_config"]
CORE_MESSAGE = "Sorry, this response is invalid!"


@pytest.mark.reader("webapps")  # beside Formplayer, which its fixture starts: it reads the client's screens too
def test_formplayer_and_the_client_check_a_search_answer_alike_in_each_spelling(
    rule_documents, hq, formplayer_runner, editor_driver
):
    from proof.observe import casedata
    from proof.webapps import hq as webapps_hq
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = rule_documents[SEARCH_DOCUMENT]
    restore = (Path(__file__).resolve().parents[1] / "webapps" / "fixtures" / "restore-search-filter.xml").read_bytes()
    database = casedata.database_of_restore(restore.replace(b"Matching client", b"amina"))
    spellings = {
        "nova": "{}",
        "true()": "true() and {}",
        "(true())": "(true()) and {}",
        "false()": "false() and {}",
    }
    seen, suites, searches = {}, {}, {}
    with webapps_hq.authored_project(document, "B") as project:
        for label, template in spellings.items():

            def apply(app, template=template):
                app["cloudcare_enabled"] = True
                field = app["modules"][0]["search_config"]["properties"][0]
                [guard] = field["validations"]
                field["validations"] = [{"test": template.format(guard["test"]), "text": {}, "doc_type": "Assertion"}]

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

    nova = seen["nova"]
    assert not nova["errors"][0] and not nova["errors"][1] and not nova["errors"][3], nova
    assert nova["errors"][2] == CORE_MESSAGE, nova
    assert nova["rows"] == ["row-client-both"], nova
    for label in ("true()", "(true())"):
        assert seen[label] == nova, (label, seen[label], nova)
        assert _searches(searches[label]) == _searches(searches["nova"]), label
    assert seen["false()"]["errors"][1] == CORE_MESSAGE, seen["false()"]

    from proof.checks.compare.xml_tree import compare_xml

    def checks(label, rules=()):
        return [
            difference
            for difference in compare_xml(
                suites["nova"], suites[label], check="proof4", document="-", artifact="suite.xml", normalize=rules
            )
            if "/validation" in difference.path
        ]

    for label in ("true()", "(true())"):
        assert checks(label), f"the release in the spelling {label} built the same check"
        assert checks(label, (RULE.normalize,)) == []
    assert checks("false()", (RULE.normalize,))
