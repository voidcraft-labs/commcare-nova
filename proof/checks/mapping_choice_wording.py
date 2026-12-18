"""Match ordinary and first-match ID mappings in HQ's saved columns and built fields."""

from proof.checks import column_choice_wording as wording, xpath_tree
from proof.rules import suite_cond_as_if, suite_xpath_lexemes


def _instance(module, screen, target):
    """ModuleDetailsMixin.search_detail copies the saved detail with its own instance."""
    if target == "search":
        return "results"
    detail = module["case_details"][screen]
    name = detail.get("instance_name", "casedb")
    search = module.get("search_config") or {}
    if name != "casedb" or not (search.get("properties") or search.get("default_properties")):
        return name
    if search.get("inline_search") and search.get("auto_launch"):
        return "results:" + (search.get("instance_name") or "inline")
    # A workflow alone is inert. A named load also needs project support,
    # so only the exact results path on both builds can establish that load.
    if search.get("data_registry") and search.get("data_registry_workflow") == "load_case":
        return "results"
    return "casedb"


def _property(field, instance):
    """PropertyXpathGenerator uses just the last step after user, even with more indices between."""
    indices = field.split("/")
    leaf = indices.pop()
    names = {
        "external-id": "external_id", "date-opened": "date_opened", "status": "@status",
        "name": "case_name", "owner_id": "@owner_id",
    }
    session = "instance('commcaresession')/session/context"
    path = "current()" if indices or leaf == "#owner_name" else ""
    if indices and indices[0] == "user":
        path = f"instance('casedb')/casedb/case[@case_type='commcare-user'][hq_user_id={session}/userid]"
    else:
        # CaseSelectionXPath.get_instance_root only rewrites the default inline id.
        root = "results" if instance == "results:inline" else instance
        for index in indices:
            path = f"instance('{instance}')/{root}/case[@case_id={path}/index/{index}]"
    if leaf == "#owner_name":
        owner = f"{path}/@owner_id"
        group = f"instance('groups')/groups/group[@id={owner}]"
        return f"if(count({group}) != 0, {group}/name, if({session}/userid = {owner}, {session}/username, ''))"
    return (path + "/" if path else "") + names.get(leaf, leaf)


def _condition(key, field):
    """MappingItem.key_as_condition and xpath.dot_interpolate, including dots inside strings."""
    if not any(c in key for c in "{}()[]=<>.\"'/"):
        return f"{field} = '{key}'"
    pieces, quote, escaped = [], None, False
    for i, c in enumerate(key):
        if escaped:
            escaped = False
        elif c == "\\":
            escaped = True
        elif quote:
            if c == quote:
                quote = None
        elif c in "\"'":
            quote = c
        elif c == "." and not key[max(0, i - 1):i].isdecimal() and not key[i + 1:i + 2].isdecimal():
            c = field
        pieces.append(c)
    return "".join(pieces)


def _options(before, after, left, right, instances):
    """Enum uses selected() on each literal. ConditionalEnum tests ordered expressions and stops at the first."""
    kind = left.get("format")
    if kind not in ("enum", "conditional-enum") or kind != right.get("format"):
        return None
    for column in (left, right):
        if (column.get("model") != "case" or column.get("useXpathExpression", False) is not False
                or not isinstance(column.get("field"), str) or not column["field"] or ":" in column["field"]
                or not isinstance(column.get("enum"), list) or not column["enum"]):
            return None
    a, b = left["field"], right["field"]
    if a != b and not (a.startswith("user/") and b == "user/" + a.split("/")[-1]):
        return None
    if len(left["enum"]) != len(right["enum"]):
        return None
    keys = []
    for x, y in zip(left["enum"], right["enum"], strict=True):
        if any(not isinstance(row, dict) or not isinstance(row.get("key"), str)
               or not isinstance(row.get("value"), dict) for row in (x, y)):
            return None
        if not wording._same_labels(before, after, x["value"], y["value"]):
            return None
        old, new = x["key"], y["key"]
        if kind == "enum":
            if old != new or "'" in old:
                return None
        elif any(not xpath_tree.same(_condition(old, _property(a, name)), _condition(new, _property(b, name)))
                 for name in set(instances)):
            return None
        keys.append((old, new))
    # Core stores one binding per variable name. A duplicate or hash collision loses a choice.
    if any(len({wording._variable(key) for key in side}) != len(keys) for side in zip(*keys, strict=True)):
        return None
    return keys


def pairs(before, after):
    """Check the same rule on every copy of this column, including Search's separate results."""
    for menu, a, b, screen, index, position, left, right, tab in wording._columns(before, after):
        if left.get("format") not in ("enum", "conditional-enum"):
            continue
        prior_instances, current_instances = (
            {target: _instance(module, screen, target) for target in wording._targets(module)} for module in (a, b)
        )
        if prior_instances != current_instances or not all(prior_instances.values()):
            continue
        keys = _options(before, after, left, right, prior_instances.values())
        if not keys:
            continue
        old, new = (c["field"] for c in (left, right))
        root = f"/{menu}/case_details/{screen}/columns/{index}"
        variables = {wording._variable(x): wording._variable(y) for x, y in keys}
        reminted = {f"/modules{root}/enum/{i}/key": [x, y]
                    for i, (x, y) in enumerate(keys) if x != y and index == position}
        for target, instance in prior_instances.items():
            prefix = f"m{menu}.{target}_{screen}.case_"
            prior, current = (
                f"{prefix}{field.replace('#', '').replace('=', '')}_{i + 1}.enum."
                for field, i in ((old, index), (new, position))
            )
            if prior != current or any(x != y for x, y in variables.items()):
                metadata = {
                    "kind": "mapping", "format": left["format"], "position": position, "tab": tab, "instance": instance,
                }
                yield root + "/field", old, new, prior, current, variables, reminted, keys, metadata


def _projections(field, metadata, saved, keys, stem, sortable):
    """XPathEnum.build emits a joined display and numeric rank, or two copies of the same first-match test."""
    prop = _property(saved, metadata["instance"])
    names = [wording._variable(key) for key in keys]
    if metadata["format"] == "enum":
        tests = [f"selected({prop}, '{key}')" for key in keys]
        labels = ", ".join(f"if({test}, ${name}, '')" for test, name in zip(tests, names, strict=True))
        expression = f"replace(join(' ', {labels}), '\\s+', ' ')"
        comparison = "".join(f"if({test}, {i}, " for i, test in enumerate(tests)) + "''" + ")" * len(keys)
        sort_names = []
    else:
        expression = "".join(f"if({_condition(key, prop)}, ${name}, " for key, name in zip(keys, names, strict=True))
        expression += "''" + ")" * len(keys)
        comparison, sort_names = expression, names
    projections = {"template": sorted(names)}
    if not wording._variables(field, "template", expression, projections["template"], stem):
        return None
    sort = field.find("sort")
    if sort is not None:
        if not sortable or not wording._variables(field, "sort", comparison, sort_names, stem):
            return None
        if sort_names:
            projections["sort"] = sort_names
    written = suite_xpath_lexemes.written(suite_cond_as_if.as_if(expression))
    return projections, written, dict(sort.attrib) if sort is not None else None
