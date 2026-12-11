"""A Search field's check whose whole test, or a conjunct of its ``and`` chain, is written in parentheses Core reads
as no difference.

A check CommCare HQ holds on a Search field (``search_config.properties[].validations[].test`` in the app
document, built into the suite as the prompt's ``validation@test`` verbatim but for hashtags,
``suite_xml/post_process/remote_requests.py::RemoteRequestFactory.build_query_prompts`` and
``interpolate_xpath``) is evaluated by Core alone: ``session/RemoteQuerySessionManager.java::validateUserAnswers``
asks ``suite/model/QueryPrompt.java::isInvalidInput``, which casts the test's value to a Boolean. Formplayer reads
the outcome (``beans/menus/QueryResponseBean.java``, ``services/MenuSessionRunnerService.java``) and the Web Apps
client shows the message Formplayer hands it. Core's parser builds a parenthesized expression as the expression it
holds and nothing more (``xpath/parser/Parser.java::parseParens``, whose node ``ASTNodeAbstractExpr.build`` gives
its one child's expression), and evaluates ``a and b`` as the Boolean of ``a``, then, where that is true, the
Boolean of ``b`` (``xpath/expr/XPathBoolExpr.java::evalRaw``), so a chain of ``and`` gives the same value with its
conjuncts evaluated in the same order however they are grouped. Nova's reader holds a check of Nova's own guard
grouped so, with no message, as that guard (``lib/commcare/reader/search/settings.ts::searchDifference``), and
Nova's publish prints the guard without the parentheses (``lib/commcare/suite/case-search/searchPrompts.ts``).

The rule leaves out the parentheses around the whole test, and the parentheses around a conjunct of the test's
``and`` chain (or of a conjunct it opened so) where what they hold has no ``or`` outside every parenthesis and
bracket, which ``and`` would otherwise bind first, each with the whitespace inside it; where a left-out
parenthesis stood between two tokens with no whitespace on either side, one space stands. A test whose top holds
an ``or`` is read no further than its whole parentheses, and a parenthesis Core reads as a function's or a path's
is never one the rule reads. It reads the tokens through the port of Core's lexer
(``proof/rules/_xpath.py::spans``) and leaves a text the port does not read: a stored test holding HQ's hashtags
(``#user``, ``#session/``, which HQ's build replaces, ``app_manager/xpath.py::interpolate_xpath``) is one, and
Nova's reader holds no Search check that holds a hashtag
(``lib/commcare/reader/search/__tests__/promptRefusals.test.ts``), so no publish drops parentheses this rule
leaves. It applies before ``search-check-true-before-guard``, so a ``true()`` ahead of a grouped guard is read once
the group is.

Its test builds both spellings in HQ and serves them to Formplayer and the Web Apps client, which check typed
answers in each alike. CommCare Android is no reader of the rule, for the reason
``search_check_true_before_guard`` gives: nothing in CommCare Android reads a Search check's outcome.
"""

from __future__ import annotations

from proof.rules import SpellingRule
from proof.rules._app import modules
from proof.rules._xpath import spans

_WHITESPACE = " \n\t\f\r"


def _closes_at(kinds, start, end):
    """The index of the parenthesis that closes the one at ``start``, before ``end``, or None."""
    depth = 0
    for index in range(start, end):
        depth += kinds[index] == "LPAREN"
        depth -= kinds[index] == "RPAREN"
        if depth == 0:
            return index
    return None


def _top(kinds, start, end, operator):
    """The indices of ``operator`` outside every parenthesis and bracket in ``kinds[start:end]``."""
    depth, found = 0, []
    for index in range(start, end):
        kind = kinds[index]
        if kind in ("LPAREN", "LBRACK"):
            depth += 1
        elif kind in ("RPAREN", "RBRACK"):
            depth -= 1
        elif depth == 0 and kind == operator:
            found.append(index)
    return found


def _whole_group(kinds, start, end):
    return end - start >= 3 and kinds[start] == "LPAREN" and _closes_at(kinds, start, end) == end - 1


def _conjuncts(kinds, start, end, removed):
    """Each conjunct of the ``and`` chain ``kinds[start:end]``, its own parentheses left out while they hold no
    ``or`` at their top."""
    if _top(kinds, start, end, "OR"):
        return
    cuts = [start - 1, *_top(kinds, start, end, "AND"), end]
    if len(cuts) == 2:
        return
    for left, right in zip(cuts, cuts[1:], strict=False):
        _conjunct(kinds, left + 1, right, removed)


def _conjunct(kinds, start, end, removed):
    while _whole_group(kinds, start, end) and not _top(kinds, start + 1, end - 1, "OR"):
        removed.update((start, end - 1))
        start, end = start + 1, end - 1
    _conjuncts(kinds, start, end, removed)


def without_grouping(text):
    """``text`` with the parentheses Core reads as no difference left out; ``text`` where there are none."""
    found = spans(text)
    if not found:
        return text
    kinds = [token.kind for token, _ in found]
    removed = set()
    start, end = 0, len(kinds)
    while _whole_group(kinds, start, end):
        removed.update((start, end - 1))
        start, end = start + 1, end - 1
    _conjuncts(kinds, start, end, removed)
    if not removed:
        return text
    # Each run of left-out parentheses, with the whitespace inside them, as one cut of the text.
    cuts = []
    for index in sorted(removed):
        token, at = found[index]
        if kinds[index] == "LPAREN":
            stop = found[index + 1][1] if index + 1 < len(found) else len(text)
            cut = (at, stop)
        else:
            begin = found[index - 1][1] + len(found[index - 1][0].text) if index > 0 else 0
            cut = (begin, at + len(token.text))
        if cuts and cut[0] <= cuts[-1][1]:
            cuts[-1] = (cuts[-1][0], max(cuts[-1][1], cut[1]))
        else:
            cuts.append(cut)
    out, at = [], 0
    for begin, stop in cuts:
        out.append(text[at:begin])
        between = 0 < begin and stop < len(text)
        if between and text[begin - 1] not in _WHITESPACE and text[stop] not in _WHITESPACE:
            out.append(" ")
        at = stop
    out.append(text[at:])
    return "".join(out)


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
                    check["test"] = without_grouping(check["test"])
    return app


def _suite(root):
    for element in root.iter():
        if not isinstance(element.tag, str) or element.tag.rpartition("}")[2] != "validation":
            continue
        parent = element.getparent()
        test = element.get("test")
        if parent is not None and parent.tag.rpartition("}")[2] == "prompt" and test is not None:
            element.set("test", without_grouping(test))
    return root


def normalize(parsed):
    return _app(parsed) if isinstance(parsed, dict) else _suite(parsed)


RULE = SpellingRule(
    "search-check-grouping",
    ("app.json", "suite.xml", "*/suite.xml"),
    "A Search field's check with its whole test, or a conjunct of its and chain, in parentheses Core builds as"
    " no expression of their own (Parser.parseParens, XPathBoolExpr.evalRaw, QueryPrompt.isInvalidInput).",
    normalize,
    readers=(
        ("formplayer", "test_formplayer_and_the_client_check_a_search_answer_alike_grouped_or_not"),
        ("webapps", "test_formplayer_and_the_client_check_a_search_answer_alike_grouped_or_not"),
    ),
)
