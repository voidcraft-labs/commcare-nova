"""Certify the same choice under two spellings of a calculated column in HQ's stored apps and builds."""

import hashlib
import re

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


def _same_text(saved, written):
    """Compare a move with Core's reading of the original locale line."""
    if not isinstance(saved, str) or not isinstance(written, str):
        return False
    if saved == written:
        return True
    # HQ escapes LF and any unescaped '#'. Core ends at CR, trims the
    # line's tail, then reads '\#' and '\n'. Never drop a second assignment
    # or treat visible leading whitespace as a spelling.
    first, *rest = saved.split("\r")
    if any("=" in line for line in rest) or any(token in written for token in (r"\#", r"\n", "\r")):
        return False
    line = first.replace("\n", r"\n").rstrip(changes.CASE_SCALAR_TRIM)
    return bool(line) and line.replace(r"\#", "#").replace(r"\n", "\n") == written


def _same_labels(before, after, left, right):
    """Check ordinary labels independently of the overrides that may mask them."""
    if left == right:
        return True
    fields = ("langs", "build_langs", "build_profiles", "translation_strategy")
    if any(before.get(k) != after.get(k) for k in fields):
        return False
    langs = before.get("langs") or []
    if (before.get("translation_strategy", "select-known") != "select-known" or not left
            or not left.keys() <= set(langs) or right.keys() != set(langs)
            or not all(isinstance(text, str) and text.strip() for text in left.values())):
        return False
    # clean_trans reads this code, then the build's order, then the least key.
    orders = [langs, before.get("build_langs") or langs]
    orders.extend(p.get("langs") or langs for p in (before.get("build_profiles") or {}).values())
    for order in orders:
        fallback = next((left[code] for code in order if code in left), left[min(left)])
        if any(not _same_text(left.get(code, fallback), right.get(code)) for code in order):
            return False
    return True


PIECE = r"(?:v|v[0-9a-f]{8}_)?case_text_[0-9a-f]{32}"
GENERATED = rf"nova_text_[0-9]{{10}}|{PIECE}"


def _choices(column, *, emitted=False):
    """The ordered label variables in a calculated Translatable Text projection."""
    if (not isinstance(column, dict) or column.get("model") != "case"
            or column.get("format") != "translatable-enum" or column.get("useXpathExpression") is not True
            or not isinstance(column.get("field"), str) or not isinstance(column.get("enum"), list)):
        return None
    labels = {}
    for index, item in enumerate(column["enum"]):
        key = item.get("key") if isinstance(item, dict) else None
        if (not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", key)
                or key in labels or not isinstance(item.get("value"), dict)):
            return None
        if emitted and key != f"nova_text_{index:010d}" and not re.fullmatch(PIECE, key):
            return None
        labels[key] = item["value"]
    return labels


def _variable(key):
    # MappingItem.key_as_variable for the admitted alphabet above.
    if "-" in key:
        return "h" + hashlib.md5(key.encode(), usedforsecurity=False).hexdigest()[:8]
    return "k" + key


def _substituted(field, labels):
    """XPathEnum.build substitutes throughout the field, including literals."""
    names = {_variable(key): f"$choice_{i}" for i, key in enumerate(labels)}
    if len(names) != len(labels):
        return None
    if all(re.fullmatch(GENERATED, key) for key in labels):
        # A 'k' inserted by HQ cannot create another generated key. Locate
        # all of them in one scan, declining overlapping substitutions.
        parts, start = [], 0
        for match in re.finditer(rf"(?=({GENERATED}))", field):
            key = match[1]
            if key not in labels:
                continue
            if match.start() < start:
                return None
            parts.extend((field[start:match.start()], "k" + key))
            start = match.end(1)
        field = "".join(parts) + field[start:]
    else:
        # A hand-authored key can contain another one. Order matters here.
        for name in names:
            field = field.replace(name[1:], name)
    return field, names


def _bound(field, labels):
    """Only actual variables in the resulting expression may change names."""
    substituted = _substituted(field, labels)
    if not substituted:
        return None
    field, names = substituted
    seen, parts, start = set(), [], 0
    for token, at in _xpath.spans(field) or ():
        if token.kind != "VAR":
            continue
        name = token.text[1:]
        if name not in names:
            return None
        seen.add(name)
        parts.extend((field[start:at], names[name]))
        start = at + len(token.text)
    return "".join(parts) + field[start:] if seen == names.keys() else None


def _pairs(before, after):
    """HQ's detail_column_enum_variable uses the stored expression and one-based physical column."""
    for menu, (a, b) in enumerate(zip(before.get("modules") or [], after.get("modules") or [])):
        if (not isinstance(a, dict) or not isinstance(b, dict)
                or a.get("unique_id") != b.get("unique_id") or a.get("case_type") != b.get("case_type")):
            continue
        for screen in ("short", "long"):
            columns = (((m.get("case_details") or {}).get(screen) or {}).get("columns") or [] for m in (a, b))
            for index, (left, right) in enumerate(zip(*columns)):
                labels, emitted = _choices(left), _choices(right, emitted=True)
                if not labels or not emitted or len(labels) != len(emitted):
                    continue
                keys = list(zip(labels, emitted, strict=True))
                if any(not _same_labels(before, after, labels[x], emitted[y]) for x, y in keys):
                    continue
                original, published = left["field"], right["field"]
                old, new = (field.replace("#", "").replace("=", "") for field in (original, published))
                if old == new:
                    continue
                x, y = _bound(original, labels), _bound(published, emitted)
                if not x or not y or not xpath_tree.same(x, y):
                    continue
                root = f"/{menu}/case_details/{screen}/columns/{index}"
                reminted = {f"/modules{root}/enum/{i}/key": [x, y]
                            for i, (x, y) in enumerate(keys) if x != y}
                variables = {_variable(x): _variable(y) for x, y in keys}
                for target in set(_targets(a)) & set(_targets(b)):
                    prefix = f"m{menu}.{target}_{screen}.case_"
                    prior, current = (f"{prefix}{expr}_{index + 1}.enum." for expr in (old, new))
                    yield root + "/field", original, published, prior, current, variables, reminted


def move_sites(before, after):
    """Keep the calculation once per screen. Only actual overrides require full locale keys."""
    original, published = (app.get("translations") or {} for app in (before, after))
    languages = set(before.get("langs") or []) & set(after.get("langs") or [])
    stored = {}
    for language in languages:
        for key in original.get(language) or {}:
            stem, separator, variable = key.rpartition(".enum.")
            if separator:
                stored.setdefault(stem + separator, set()).add((language, variable))
    found = {}
    for owner, a, b, prior, current, variables, reminted in _pairs(before, after):
        reverse = {v: k for k, v in variables.items()}
        keys = {(code, k) for code, k in stored.get(prior, ()) if k in variables}
        keys.update((code, reverse[k]) for code, k in stored.get(current, ()) if k in reverse)
        moves = {}
        for language, variable in sorted(keys):
            old, new = prior + variable, current + variables[variable]
            source, target = original.get(language) or {}, published.get(language) or {}
            if old in target:
                continue
            value, shadow, written = source.get(old), source.get(new), target.get(new)
            if isinstance(value, str) and value.strip() and _same_text(value, written):
                evidence = [value, shadow, written]
            elif value in (None, "") and isinstance(shadow, str) and new not in target:
                evidence = [None, shadow, None]
            else:
                continue
            moves.setdefault(variable, [variables[variable], {}])[1][language] = evidence
        if moves:
            found[owner, prior, current] = (a, b, reminted, moves, {name: i for i, name in enumerate(variables, 1)})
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


def _built(files, profile):
    from proof.checks.compare.build_files import as_read, parse_build_files

    fields, strings = {}, {}
    needed = {p: data for p, data in files.items() if p.rsplit("/", 1)[-1] in {"suite.xml", "app_strings.txt"}}
    for file in as_read(parse_build_files(needed, rules=(), profile_id=profile)).values():
        if file.kind == "app_strings":
            strings[file.artifact] = file.parsed
        elif file.artifact.rsplit("/", 1)[-1] == "suite.xml" and file.parsed is not None:
            for detail in file.parsed.findall("detail"):
                for i, field in enumerate(detail.findall("field"), 1):
                    owner = (detail.get("id"), i)
                    fields[owner] = None if owner in fields else field
    return fields, strings


def _same_field(field, formula, stem, names):
    """One variable at each ordinal, read by the calculation that supplied its key."""
    paths = field.findall("template/text/xpath") if field is not None else []
    if len(paths) != 1:
        return False
    path = paths[0]
    bound = _substituted(formula, {name[1:] for name in names})
    if not bound or not xpath_tree.same(path.get("function", ""), bound[0]):
        return False
    variables = path.findall("variable")
    if len(variables) != len(names):
        return False
    for i, variable in enumerate(variables, 1):
        name = variable.get("name")
        locales = variable.findall("locale")
        if names.get(name) != i or len(locales) != 1 or locales[0].get("id") != stem + name:
            return False
    return True


def _same_strings(before, after, prior, current, names):
    """One override moves the entire column's key. Its other choices must keep their own text too."""
    if not before or before.keys() != after.keys():
        return None
    texts = {}
    for artifact, left in before.items():
        right = after[artifact]
        texts[artifact] = {}
        for name in names:
            old, new = prior + name, current + name
            value = left.get(old)
            if not isinstance(value, str) or value != right.get(new) or old in right or new in left:
                return None
            texts[artifact][name] = value
    return texts


def build_sites(before, after, saved, *, profile=None):
    """A respelled expression can move locale IDs while leaving the variables unchanged.
    Changing a variable name or the formula in a build needs its own evidence."""
    if not saved.column_choice_wording or not before or not after:
        return changes.NO_SITES
    left, original = _built(before, profile)
    right, published = _built(after, profile)
    suite = f"{profile}/suite.xml" if profile is not None else "suite.xml"
    found = {}
    for (owner, prior, current), (a, b, reminted, _, names) in saved.column_choice_wording.items():
        if reminted or any(name != f"knova_text_{i - 1:010d}" for name, i in names.items()):
            continue
        field = ("_".join(prior.split(".", 2)[:2]), int(changes.unescaped(owner)[4]) + 1)
        if not (_same_field(left.get(field), a, prior, names) and _same_field(right.get(field), b, current, names)):
            continue
        texts = _same_strings(original, published, prior, current, names)
        if texts:
            found[suite, owner, prior, current] = (*field, texts)
    return changes.Sites(column_choice_wording=found)


def _built_move(difference, records, owner, prior, current, names):
    suite = difference.artifact.rpartition("/")[0]
    suite = f"{suite}/suite.xml" if suite else "suite.xml"
    established = records.get((suite, owner, prior, current))
    if not established:
        return False
    detail, position, texts = established
    if difference.artifact == suite and difference.kind == "changed":
        variable = difference.before.removeprefix(prior) if isinstance(difference.before, str) else ""
        if variable not in names or (difference.before, difference.after) != (prior + variable, current + variable):
            return False
        return difference.at == (
            f"/suite/detail[@id={detail}]/field[{position}]/template[1]/text[1]/xpath[1]"
            f"/variable[{names[variable]}]/locale[1]/@id"
        )
    path = changes.unescaped(difference.at)
    if len(path) != 1 or difference.artifact not in texts:
        return False
    stem = prior if difference.kind == "removed" else current
    name = path[0].removeprefix(stem)
    value = texts[difference.artifact].get(name)
    return value is not None and path[0] == stem + name and (
        (difference.kind, difference.before, difference.after) in (("removed", value, None), ("added", None, value))
    )


def holds(difference, places, sites):
    """A dormant-only removal needs a certified move of this option in another language."""
    if difference.check != "proof2" and (difference.check != "source" or difference.artifact != "app.json"):
        return False
    disclosed = set(places)
    row = (difference.at, difference.kind, difference.before, difference.after)
    path = changes.unescaped(difference.at)
    records = sites.column_choice_wording
    for key, pair in records.items():
        if len(key) != 3 or not pair:
            continue
        owner, prior, current = key
        if f"/menu{owner}" not in disclosed:
            continue
        a, b, reminted, moves, names = pair
        if difference.check == "proof2" and not _built_move(difference, records, owner, prior, current, names):
            continue
        for variable, (replacement, languages) in moves.items():
            old, new = prior + variable, current + replacement
            for language, (value, shadow, written) in languages.items():
                if value is None:
                    continue
                removed, destination = (
                    f"/translations/{pointer_token(language)}/{pointer_token(k)}" for k in (old, new)
                )
                if f"/app{removed}" not in disclosed or f"/app{destination}" not in disclosed:
                    continue
                if difference.check == "proof2":
                    return True
                if row == (f"/modules{owner}", "changed", a, b) or row == (removed, "removed", value, None):
                    return True
                if difference.kind == "changed" and reminted.get(difference.at) == [difference.before, difference.after]:
                    return True
                if shadow != written and row == (destination, "added" if shadow is None else "changed", shadow, written):
                    return True
                if (len(path) == 3 and path[0] == "translations" and path[2] == new
                        and f"/app{difference.at}" in disclosed and difference.kind == "removed"
                        and difference.after is None and languages.get(path[1]) == [None, difference.before, None]):
                    return True
    return False
