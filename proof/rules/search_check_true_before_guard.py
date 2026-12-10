"""A Search field's check spelled with ``true()`` ahead of the rest, which Core evaluates as the rest.

A check CommCare HQ holds on a Search field (``search_config.properties[].validations[].test`` in the app
document, built into the suite as the prompt's ``validation@test`` verbatim but for hashtags,
``suite_xml/post_process/remote_requests.py::RemoteRequestFactory.build_query_prompts`` and
``interpolate_xpath``) is evaluated by Core alone: ``session/RemoteQuerySessionManager.java::validateUserAnswers``
asks ``suite/model/QueryPrompt.java::isInvalidInput``, which casts the test's value to a Boolean. Formplayer reads
the outcome (``beans/menus/QueryResponseBean.java``, ``services/MenuSessionRunnerService.java``) and the Web Apps
client shows the message Formplayer hands it. Core evaluates
``true() and X`` by its left side first (``xpath/expr/XPathBoolExpr.java::evalRaw``): ``true()`` decides nothing,
so the value is ``X`` read as a Boolean. Nova's reader holds a check with no message whose only rule ahead of
Nova's own guard is ``true()`` as the rule ``true()``, and Nova's publish of that check prints the guard alone
(``lib/commcare/suite/case-search/searchPrompts.ts::buildValidation``), so a first publish drops the ``true()``.

The rule leaves out each ``true()`` conjunct, bare or in parentheses, at the start of such a test,
where what is left is a Boolean whatever it reads: it holds an ``and`` or an ``or`` or a comparison outside every
parenthesis and bracket, or it is one call of ``not``, ``true``, ``false`` or ``boolean`` with nothing after it,
or either of those in parentheses.
Elsewhere the value Core casts would be the rest's own, which may be no Boolean, so the rule leaves the test as
it stands. It reads the tokens through the port of Core's lexer (``proof/rules/_xpath.py::spans``) and leaves a
text the port does not read.

Its test builds both spellings in HQ and serves them to Formplayer and the Web Apps client, which check typed
answers in each alike. CommCare Android is no reader of the rule: its ``QueryRequestActivity`` builds the
``RemoteQuerySessionManager``, whose constructor computes the checks (``refreshInputDependentState``), but nothing
in CommCare Android reads their outcome (no call to ``getErrors``, ``getRequiredPrompts``, ``isInvalidInput`` or
``getValidationMessage``), so no spelling of a check changes what an Android worker meets.
"""

from __future__ import annotations

from proof.rules import SpellingRule
from proof.rules._app import modules
from proof.rules._xpath import spans

# The operators whose expression Core evaluates to a Boolean (``XPathBoolExpr``, ``XPathEqExpr``,
# ``XPathCmpExpr``), looser than every other binary operator (``Parser.java``).
_BOOLEAN_OPERATORS = frozenset({"AND", "OR", "EQ", "NEQ", "LT", "LTE", "GT", "GTE"})
# The functions whose value Core gives as a Boolean (``XPathNotFunc``, ``XPathTrueFunc``, ``XPathFalseFunc``,
# ``XPathBooleanFunc``).
_BOOLEAN_CALLS = frozenset({"not", "true", "false", "boolean"})


def _leading_true(kinds, texts, at):
    """How many tokens from ``at`` a ``true()`` conjunct, in any number of parentheses, takes with its ``and``,
    or 0."""
    groups = 0
    while at + groups < len(kinds) and kinds[at + groups] == "LPAREN":
        groups += 1
    name = at + groups
    shape = ("QNAME", "LPAREN", "RPAREN", *("RPAREN",) * groups, "AND")
    if tuple(kinds[name : name + len(shape)]) == shape and texts[name] == "true":
        return groups + len(shape)
    return 0


def _closes_at(kinds, start):
    """The index of the parenthesis that closes the one at ``start``, or None."""
    depth = 0
    for index in range(start, len(kinds)):
        depth += kinds[index] == "LPAREN"
        depth -= kinds[index] == "RPAREN"
        if depth == 0:
            return index
    return None


def _boolean(kinds, texts):
    """Whether tokens Core parses as one expression give a Boolean whatever their operands read: a Boolean
    operator outside every parenthesis and bracket, one call of a Boolean function, or either in parentheses."""
    depth = 0
    for kind in kinds:
        if kind in ("LPAREN", "LBRACK"):
            depth += 1
        elif kind in ("RPAREN", "RBRACK"):
            depth -= 1
        elif depth == 0 and kind in _BOOLEAN_OPERATORS:
            return True
    if len(kinds) >= 2 and kinds[0] == "LPAREN" and _closes_at(kinds, 0) == len(kinds) - 1:
        return _boolean(kinds[1:-1], texts[1:-1])
    return (
        len(kinds) >= 3
        and kinds[0] == "QNAME"
        and texts[0] in _BOOLEAN_CALLS
        and kinds[1] == "LPAREN"
        and _closes_at(kinds, 1) == len(kinds) - 1
    )


def without_leading_true(text):
    """``text`` with its leading ``true()`` conjuncts left out where the rest is a Boolean; ``text`` elsewhere."""
    found = spans(text)
    if not found:
        return text
    kinds = [token.kind for token, _ in found]
    texts = [token.text for token, _ in found]
    at = 0
    while (step := _leading_true(kinds, texts, at)) and _boolean(kinds[at + step :], texts[at + step :]):
        at += step
    return text if at == 0 else text[found[at][1] :]


def _app(app):
    for module in modules(app):
        search = module.get("search_config")
        if not isinstance(search, dict):
            continue
        for prompt in search.get("properties") or ():
            if not isinstance(prompt, dict):
                continue
            for check in prompt.get("validations") or ():
                if isinstance(check, dict) and isinstance(check.get("test"), str):
                    check["test"] = without_leading_true(check["test"])
    return app


def _suite(root):
    for element in root.iter():
        if not isinstance(element.tag, str) or element.tag.rpartition("}")[2] != "validation":
            continue
        parent = element.getparent()
        test = element.get("test")
        if parent is not None and parent.tag.rpartition("}")[2] == "prompt" and test is not None:
            element.set("test", without_leading_true(test))
    return root


def normalize(parsed):
    return _app(parsed) if isinstance(parsed, dict) else _suite(parsed)


RULE = SpellingRule(
    "search-check-true-before-guard",
    ("app.json", "suite.xml", "*/suite.xml"),
    "A Search field's check with true() ahead of a Boolean rest, which Core evaluates as the rest"
    " (XPathBoolExpr.evalRaw, QueryPrompt.isInvalidInput).",
    normalize,
    readers=(
        ("formplayer", "test_formplayer_and_the_client_check_a_search_answer_alike_in_each_spelling"),
        ("webapps", "test_formplayer_and_the_client_check_a_search_answer_alike_in_each_spelling"),
    ),
)
