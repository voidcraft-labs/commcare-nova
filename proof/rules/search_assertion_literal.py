"""A Search assertion's escaped instance hint, protected by splitting a string at its ampersands.

HQ's suite_xml/post_process/instances.py scans html.unescape(xpath) for declarations. The query
builder in remote_requests.py passes the original test through interpolate_xpath, without decoding
the worker's string. XPathConcatFunc.evalBody calls XPathJoinFunc.join with an empty separator.
Joining exactly these string pieces therefore yields the original value in QueryPrompt.

Only the assertion is normalized. The suite's actual instance declarations and the lookup
choices that need them still compare separately. A change there can never be erased here.
As with search_check_grouping, Android doesn't enforce the assertion. Formplayer runs Core's
check and sends the result to the Web Apps client.
"""

import html
import re

from proof.rules import SpellingRule
from proof.rules._app import modules
from proof.rules._xpath import spans


def protect(test):
    """Reproduce just the ampersand cuts. Leave quotes, escapes and interpolation to their own readers."""
    if not isinstance(test, str) or "&" not in test:
        return test
    result = []
    previous = 0
    tokens = spans(test) or ()
    calls = []
    for index, (token, offset) in enumerate(tokens):
        if token.kind == "LPAREN":
            calls.append(tokens[index - 1][0].text if index else "")
        if token.kind == "RPAREN" and calls:
            calls.pop()
        if token.kind != "STR" or "&" not in token.text:
            continue
        value = token.text[1:-1]
        if re.search(r"""['"\\]|#(?:user|session/|case|parent|host)""", value):
            continue
        if not re.search(r"""instance\(\s*['"]""", html.unescape(value)):
            continue
        pieces = value.split("&")
        args = [f"'{part}&'" for part in pieces[:-1]] + [f"'{pieces[-1]}'"]
        direct = (calls and calls[-1] == "concat"
                  and tokens[index - 1][0].kind in {"LPAREN", "COMMA"} and index + 1 < len(tokens)
                  and tokens[index + 1][0].kind in {"RPAREN", "COMMA"})
        joined = ", ".join(args)
        result.extend((test[previous:offset], joined if direct else f"concat({joined})"))
        previous = offset + len(token.text)
    return "".join([*result, test[previous:]])


def normalize(parsed):
    if isinstance(parsed, dict):
        for module in modules(parsed):
            search = module.get("search_config")
            if not isinstance(search, dict):
                continue
            for field in search.get("properties") or ():
                if not isinstance(field, dict):
                    continue
                for assertion in (field.get("required"), *(field.get("validations") or ())):
                    if isinstance(assertion, dict) and "test" in assertion:
                        assertion["test"] = protect(assertion["test"])
    else:
        for child in parsed.iter():
            parent = child.getparent()
            if (isinstance(child.tag, str) and child.tag.rpartition("}")[2] in {"validation", "required"}
                    and parent is not None and parent.tag.rpartition("}")[2] == "prompt"
                    and child.get("test") is not None):
                child.set("test", protect(child.get("test")))
    return parsed


RULE = SpellingRule(
    "search-assertion-literal",
    ("app.json", "suite.xml", "*/suite.xml"),
    "A Search check or requirement with a literal split at ampersands to protect an escaped instance hint.",
    normalize,
    readers=(
        ("formplayer", "test_the_client_checks_the_original_text_in_either_spelling"),
        ("webapps", "test_the_client_checks_the_original_text_in_either_spelling"),
    ),
)
