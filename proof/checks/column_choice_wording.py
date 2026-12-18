"""Certify the same choice under two spellings of a calculated column in HQ's stored apps."""

from proof.checks import changes, xpath_tree
from proof.checks.differences import pointer_token
from proof.rules import _xpath


def _targets(module):
    """HQ's Module.get_details also writes Search locales for a separate results screen."""
    yield "case"
    search = module.get("search_config") or {}
    short = (module.get("case_details") or {}).get("short") or {}
    if ((search.get("properties") or search.get("default_properties")) and not short.get("custom_xml")
            and not (search.get("inline_search") and search.get("auto_launch"))):
        yield "search"


def _choices(column):
    """The ordered label variables in a calculated Translatable Text projection."""
    if (not isinstance(column, dict) or column.get("model") != "case"
            or column.get("format") != "translatable-enum" or column.get("useXpathExpression") is not True
            or not isinstance(column.get("field"), str) or not isinstance(column.get("enum"), list)):
        return None
    labels = {}
    for index, item in enumerate(column["enum"]):
        key = f"nova_text_{index:010d}"
        if not isinstance(item, dict) or item.get("key") != key or not isinstance(item.get("value"), dict):
            return None
        labels[key] = item["value"]
    return labels


def _pairs(before, after):
    """HQ's detail_column_enum_variable uses the stored expression and one-based physical column."""
    for menu, (a, b) in enumerate(zip(before.get("modules") or [], after.get("modules") or [])):
        if (not isinstance(a, dict) or not isinstance(b, dict)
                or a.get("unique_id") != b.get("unique_id") or a.get("case_type") != b.get("case_type")):
            continue
        for screen in ("short", "long"):
            columns = (((m.get("case_details") or {}).get(screen) or {}).get("columns") or [] for m in (a, b))
            for index, (left, right) in enumerate(zip(*columns)):
                labels = _choices(left)
                if not labels or labels != _choices(right):
                    continue
                original, published = left["field"], right["field"]
                old, new = (field.replace("#", "").replace("=", "") for field in (original, published))
                if old == new or not xpath_tree.same(original, published):
                    continue
                variables = {token.text[1:] for token in _xpath.tokens(original) if token.kind == "VAR"}
                if variables != labels.keys():
                    continue
                owner = f"/{menu}/case_details/{screen}/columns/{index}/field"
                for target in set(_targets(a)) & set(_targets(b)):
                    prefix = f"m{menu}.{target}_{screen}.case_"
                    for key in labels:
                        suffix = f"_{index + 1}.enum.k{key}"
                        yield owner, original, published, prefix + old + suffix, prefix + new + suffix


def move_sites(before, after):
    """Keep each unchanged override and any displaced inactive value for this exact choice."""
    original, published = (app.get("translations") or {} for app in (before, after))
    languages = set(before.get("langs") or []) & set(after.get("langs") or [])
    found = {}
    for owner, a, b, old, new in _pairs(before, after):
        for language in languages:
            source, target = original.get(language) or {}, published.get(language) or {}
            if old in target:
                continue
            value, shadow = source.get(old), source.get(new)
            if isinstance(value, str) and value.strip() and target.get(new) == value:
                found[owner, old, new, language] = (a, b, value, shadow)
            elif value in (None, "") and isinstance(shadow, str) and new not in target:
                found[owner, old, new, language] = (a, b, None, shadow)
    return changes.Sites(column_choice_wording=found)


def source_sites(document, records, configuration):
    from proof.checks import observations

    if changes.COLUMN_CHOICE_WORDING not in changes._applying(document):
        return changes.NO_SITES
    source = "authored" if getattr(document, "hq_authored", False) else "saved"
    apps = []
    for side, stage in (("a", source), ("b", "published")):
        read = observations.api_reads(records, configuration, side, stage)
        if not read or read["source"].get("status") != 200:
            return changes.NO_SITES
        app = observations.answer_json(read["source"])
        if not isinstance(app, dict):
            return changes.NO_SITES
        apps.append(app)
    return move_sites(*apps)


def holds(difference, places, sites):
    """A dormant-only removal needs a certified move of this option in another language."""
    if difference.check != "source" or difference.artifact != "app.json":
        return False
    disclosed = set(places)
    row = (difference.at, difference.kind, difference.before, difference.after)
    records = sites.column_choice_wording
    for (owner, old, new, language), pair in records.items():
        if not pair or pair[2] is None or f"/menu{owner}" not in disclosed:
            continue
        a, b, value, shadow = pair
        removed, destination = (f"/translations/{pointer_token(language)}/{pointer_token(k)}" for k in (old, new))
        if f"/app{removed}" not in disclosed or f"/app{destination}" not in disclosed:
            continue
        if row == (f"/modules{owner}", "changed", a, b) or row == (removed, "removed", value, None):
            return True
        if shadow != value and row == (destination, "added" if shadow is None else "changed", shadow, value):
            return True
        path = changes.unescaped(difference.at)
        if (len(path) == 3 and path[0] == "translations" and path[2] == new
                and f"/app{difference.at}" in disclosed):
            dormant = records.get((owner, old, new, path[1]))
            if dormant == (a, b, None, difference.before) and difference.kind == "removed" and difference.after is None:
                return True
    return False
