"""Core's implicit numeric ordering and explicit number() in one hidden calculation."""

from collections import Counter, defaultdict
import re

from proof.rules import SpellingRule
from proof.rules._xforms import XFORMS, body, model, tag


# Values of a parsed literal in the form reader's existing clock/instant classes.
_TIME = re.compile(r"[0-9]{1,2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?")
_DATETIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?(?:Z|[+-][0-9]{2}(?::?[0-9]{2})?)?")


def _unwrapped(node):
    if node[:2] == ("call", "number") and len(node[2]) == 1:
        return node[2][0], True
    return node, False


def _quoted(value):
    return f'"{value}"' if "'" in value else f"'{value}'"


def _ordered(text):
    # Imports lazily since the lexer lives inside the rule registry.
    from proof.checks.xpath_tree import tree

    call = tree(text)
    if call is None or call[:2] != ("call", "if") or len(call[2]) != 3:
        return None
    condition, early, late = call[2]
    if condition[0] != "LT" or early[0] != "str" or late[0] != "str":
        return None
    left, left_explicit = _unwrapped(condition[1])
    right, right_explicit = _unwrapped(condition[2])
    if left_explicit != right_explicit or right[0] != "str":
        return None
    if not right[1] or _TIME.fullmatch(right[1]) or _DATETIME.fullmatch(right[1]):
        return None
    def root_path(operand):
        if operand[:3] != ("path", "SLASH", None):
            return None
        steps = operand[3]
        if len(steps) != 2 or any(step[:2] != ("step", "child") or step[3] for step in steps):
            return None
        return "/" + "/".join(step[2] for step in steps)

    if left[:2] == ("call", "concat") and len(left[2]) >= 2:
        inputs, parts = [], []
        for operand in left[2]:
            if operand[0] == "str":
                parts.append(_quoted(operand[1]))
            elif (path := root_path(operand)) is not None:
                inputs.append(path)
                parts.append(path)
            else:
                return None
        if not inputs:
            return None
        text = f"concat({', '.join(parts)})"
    else:
        if (text := root_path(left)) is None:
            return None
        inputs = (text,)
    return inputs, f"if(number({text}) < number({_quoted(right[1])}), {_quoted(early[1])}, {_quoted(late[1])})"


def rewritten(root):
    """Yield exact root hidden binds and their numeric spelling, with their independent text input evidence."""
    form_model, form_body = model(root), body(root)
    if form_model is None or form_body is None:
        return
    data = form_model.find(f"{tag(XFORMS, 'instance')}/*")
    if data is None:
        return
    data_name = data.tag.rsplit("}", 1)[-1]
    children = Counter(f"/{data_name}/{child.tag.rsplit('}', 1)[-1]}" for child in data if isinstance(child.tag, str))
    binds = defaultdict(list)
    for bind in form_model.findall(tag(XFORMS, "bind")):
        binds[bind.get("nodeset")].append(bind)
    controls = defaultdict(list)
    for control in form_body.iter():
        if ref := control.get("ref") or control.get("nodeset"):
            controls[ref].append(control.tag)
    for target, nodes in binds.items():
        if len(nodes) != 1 or children[target] != 1 or target in controls:
            continue
        bind, = nodes
        if not (text := bind.get("calculate")) or not (candidate := _ordered(text)):
            continue
        sources, explicit = candidate
        if any(children[source] != 1 or len(inputs := binds.get(source, ())) != 1
               or inputs[0].get("type") not in ("xsd:string", "string")
               or controls[source] != [tag(XFORMS, "input")] for source in sources):
            continue
        yield target, bind, explicit


def normalize(root):
    for _, bind, explicit in rewritten(root):
        bind.set("calculate", explicit)
    return root


RULE = SpellingRule(
    "hidden-text-number-order",
    ("form:*", "*/form:*"),
    "A root hidden calculation ordering one root text input or a flat concatenation of text parts against a literal performs the same two numeric"
    " conversions with explicit number() (XPathCmpExpr and XPathNumberFunc).",
    normalize,
)
