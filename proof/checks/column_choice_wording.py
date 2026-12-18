"""Certify the same choice under two spellings of a calculated column in HQ's stored apps and builds."""

import hashlib
import re

from proof.checks import changes, xpath_tree
from proof.checks.differences import pointer_token
from proof.rules import _xpath, suite_cond_as_if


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
                if not x or not y or not xpath_tree.same(suite_cond_as_if.as_if(x), suite_cond_as_if.as_if(y)):
                    continue
                root = f"/{menu}/case_details/{screen}/columns/{index}"
                reminted = {f"/modules{root}/enum/{i}/key": [x, y]
                            for i, (x, y) in enumerate(keys) if x != y}
                variables = {_variable(x): _variable(y) for x, y in keys}
                for target in set(_targets(a)) & set(_targets(b)):
                    prefix = f"m{menu}.{target}_{screen}.case_"
                    prior, current = (f"{prefix}{expr}_{index + 1}.enum." for expr in (old, new))
                    yield root + "/field", original, published, prior, current, variables, reminted, keys


def move_sites(before, after):
    """Keep the calculation once per screen. Only actual overrides require full locale keys."""
    original, published = (app.get("translations") or {} for app in (before, after))
    languages = set(before.get("langs") or []) & set(after.get("langs") or [])
    stored = {}
    for language in languages:
        for key in (original.get(language) or {}).keys() | (published.get(language) or {}).keys():
            stem, separator, variable = key.rpartition(".enum.")
            if separator:
                stored.setdefault(stem + separator, set()).add((language, variable))
    found, active, incomplete = {}, set(), set()
    for owner, a, b, prior, current, variables, reminted, pairs in _pairs(before, after):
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
                active.add(owner)
            elif value in (None, "") and (value == "" or isinstance(shadow, str)) and new not in target:
                # HQ ignores an empty override, but its removal still has
                # a source pointer separate from the choice that moved.
                evidence = [value, shadow, None]
            else:
                continue
            moves.setdefault(variable, [variables[variable], {}])[1][language] = evidence
        if sum(len(languages) for _, languages in moves.values()) != len(keys):
            incomplete.add(owner)
        # Module.get_details projects this physical column into both Case
        # and Search. Its ordinary strings move even on a screen with no
        # override. A failed pairing is never an ordinary string.
        found[owner, prior, current] = (a, b, reminted, moves, pairs)
    eligible = active - incomplete
    return changes.Sites(column_choice_wording={key: value for key, value in found.items() if key[0] in eligible})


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
    parsed = parse_build_files(needed, rules=(), profile_id=profile)
    for file in as_read(parsed).values():
        if file.kind == "app_strings":
            strings[file.artifact] = (parsed[file.path].parsed, file.parsed)
        elif file.artifact.rsplit("/", 1)[-1] == "suite.xml" and file.parsed is not None:
            for detail in file.parsed.findall("detail"):
                for i, field in enumerate(detail.findall("field"), 1):
                    owner = (detail.get("id"), i)
                    fields[owner] = None if owner in fields else field
    return fields, strings


def _projections(field, formula, keys, stem, short):
    """HQ sorts template variables by name, but TranslatableEnum.sort_node uses the stored enum order."""
    from proof.rules import suite_xpath_lexemes

    calculated = _substituted(formula, dict.fromkeys(keys))
    if field is None or not calculated:
        return None
    expression, names = calculated
    projections = {"template": sorted(names)}
    sort = field.find("sort")
    if sort is not None:
        if not short:
            return None
        projections["sort"] = list(names)
    for block, expected in projections.items():
        paths = field.findall(f"{block}/text/xpath")
        if (len(field.findall(block)) != 1 or len(field.findall(f"{block}/text")) != 1
                or len(paths) != 1 or paths[0].get("function") != expression):
            return None
        variables = paths[0].findall("variable")
        if len(variables) != len(expected):
            return None
        for variable, name in zip(variables, expected, strict=True):
            locale = variable.find("locale")
            if (variable.get("name") != name or len(variable) != 1 or locale is None
                    or locale.get("id") != stem + name):
                return None
    # The comparator reports the registered spellings, after the raw
    # function on each side has been checked against HQ's substitution.
    function = suite_xpath_lexemes.written(suite_cond_as_if.as_if(expression))
    return projections, function, dict(sort.attrib) if sort is not None else None


def _suite_rows(left, right, reminted):
    """Pair by physical position in the suite. Each side separately proved which choice that position reads."""
    if not left or not right:
        return None
    before, original, sort = left
    after, published, new_sort = right
    if before.keys() != after.keys() or sort != new_sort or (original != published and not reminted):
        return None
    rows = {}
    for block in before:
        root = f"{block}[1]/text[1]/xpath[1]"
        if original != published:
            rows[f"{root}/@function"] = [original, published]
        for i, (a, b) in enumerate(zip(before[block], after[block], strict=True), 1):
            variable = f"{root}/variable[{i}]"
            if a != b:
                rows[f"{variable}/@name"] = [a, b]
            # Keep each full expression in the locale stem only once.
            rows[f"{variable}/locale[1]/@id"] = [a, b]
    return rows


def _same_strings(before, after, prior, current, variables, moves):
    """Pair by saved choice, not suite position. A dormant destination needs its own exact source witness."""
    from proof.checks.compare.app_strings import read_back

    if not before or before.keys() != after.keys():
        return None
    texts = {}
    codes = {artifact.rpartition(":")[2] for artifact in before}
    # Keep the source evidence verbatim. The build compares the text HQ
    # reads back from a locale line, which can lose trailing whitespace.
    shadows = {
        name: {code: read_back(current + new, alias) for code, (_, alias, _) in languages.items()
               if code in codes and isinstance(alias, str) and alias}
        for name, (new, languages) in moves.items()
    }
    for artifact, (raw, left) in before.items():
        language = artifact.rpartition(":")[2]
        _, right = after[artifact]
        rows = {"removed": {}, "added": {}, "changed": {}}
        for name, replacement in variables.items():
            old, new = prior + name, current + replacement
            value = left.get(old)
            if not isinstance(value, str) or value != right.get(new) or old in right:
                return None
            languages = moves[name][1] if name in moves else {}
            active, dormant, _ = languages.get(language, (None, None, None))
            if active and not _same_text(active, value):
                return None
            if dormant and new not in raw:
                return None
            rows["removed"][name] = [value, None]
            if new not in left:
                rows["added"][replacement] = [None, value]
                continue
            shadow = left[new]
            if not isinstance(shadow, str) or not shadows.get(name):
                return None
            # A language may read the old alias from the default file. Its
            # own assignment can only stand for its own disclosed shadow.
            if language != "default" and new in raw:
                if shadow != shadows[name].get(language):
                    return None
            elif shadow not in shadows[name].values():
                return None
            if shadow != value:
                rows["changed"][replacement] = [shadow, value]
        texts[artifact] = rows
    return texts


def build_sites(before, after, saved, *, profile=None):
    """Both expressions must bind the same choices, including every effective language and any sort key."""
    if not saved.column_choice_wording or not before or not after:
        return changes.NO_SITES
    left, original = _built(before, profile)
    right, published = _built(after, profile)
    suite = f"{profile}/suite.xml" if profile is not None else "suite.xml"
    found = {}
    for (owner, prior, current), (a, b, reminted, moves, keys) in saved.column_choice_wording.items():
        path = changes.unescaped(owner)
        field = ("_".join(prior.split(".", 2)[:2]), int(path[4]) + 1)
        first, second = zip(*keys, strict=True)
        rows = _suite_rows(
            _projections(left.get(field), a, first, prior, path[2] == "short"),
            _projections(right.get(field), b, second, current, path[2] == "short"),
            reminted,
        )
        if not rows:
            continue
        variables = {_variable(x): _variable(y) for x, y in keys}
        texts = _same_strings(original, published, prior, current, variables, moves)
        if texts:
            found[suite, owner, prior, current] = (*field, rows, texts)
    return changes.Sites(column_choice_wording=found)


def _field_disclosed(records, suite, owner, disclosed, unused):
    """Every screen of this one column needs its own build proof and every override its exact disclosures."""
    active = False
    for key, pair in records.items():
        if len(key) != 3 or key[0] != owner:
            continue
        if not pair or not records.get((suite, *key)):
            return False
        _, prior, current = key
        _, _, _, moves, _ = pair
        for old, (new, languages) in moves.items():
            # assemble.ts tracks moved destinations by full key, across
            # languages but never across sibling options or screens.
            moved = any(saved for saved, _, _ in languages.values())
            for code, (value, shadow, _) in languages.items():
                prefix = f"/app/translations/{pointer_token(code)}/"
                if value is not None and prefix + pointer_token(prior + old) not in (disclosed if value else unused):
                    return False
                if value or shadow is not None:
                    if prefix + pointer_token(current + new) not in (disclosed if moved else unused):
                        return False
                if value:
                    active = True
    return active


def _built_move(difference, records, owner, prior, current, disclosed, unused):
    suite = difference.artifact.rpartition("/")[0]
    suite = f"{suite}/suite.xml" if suite else "suite.xml"
    established = records.get((suite, owner, prior, current))
    if not established:
        return False
    detail, position, rows, texts = established
    actual = [difference.before, difference.after]
    if difference.artifact == suite and difference.kind == "changed":
        root = f"/suite/detail[@id={detail}]/field[{position}]/"
        path = difference.at.removeprefix(root)
        expected = rows.get(path)
        if path == difference.at or not expected:
            return False
        if path.endswith("/@id"):
            expected = [prior + expected[0], current + expected[1]]
        if actual != expected:
            return False
    else:
        path = changes.unescaped(difference.at)
        if len(path) != 1 or difference.artifact not in texts:
            return False
        stem = prior if difference.kind == "removed" else current
        names = texts[difference.artifact].get(difference.kind, {})
        if not path[0].startswith(stem) or names.get(path[0].removeprefix(stem)) != actual:
            return False
    return _field_disclosed(records, suite, owner, disclosed, unused)


def unused_holds(difference, places, sites, unused):
    """Only a separately disclosed, observed removal can also own this choice's transition.

    None leaves unrelated unused translations with the ordinary location judge.
    A menu alone cannot claim an old key on a rekeyed column.
    """
    path = changes.unescaped(difference.at)
    if difference.check == "source" and len(path) == 3 and path[0] == "translations":
        code, key = path[1:]
    elif difference.check == "proof2" and len(path) == 1 and difference.artifact.startswith("app_strings:"):
        code, key = difference.artifact.partition(":")[2], path[0]
    else:
        return None
    stem, separator, name = key.rpartition(".enum.")
    if not separator:
        return None
    stem += separator
    records = sites.column_choice_wording
    for site, pair in records.items():
        if len(site) != 3 or stem not in site[1:]:
            continue
        if not pair:
            return False
        owner, prior, current = site
        _, _, _, moves, options = pair
        # Only configured options can belong to this column's move. A
        # removed option can still have an independently disclosed key.
        position = 0 if stem == prior else 1
        if not any(name == _variable(option[position]) for option in options):
            continue
        if difference.kind != "removed" or difference.after is not None:
            return False
        for old, (new, languages) in moves.items():
            if name != (old if stem == prior else new) or code not in languages:
                continue
            value, shadow, _ = languages[code]
            # An empty old key is unused. A destination removed in a
            # language with no override belongs to the move if *this*
            # option has an active override in any other language.
            empty = value == ""
            dormant = shadow is not None and not any(saved for saved, _, _ in languages.values())
            if difference.check == "source":
                return f"/app{difference.at}" in unused and (
                    (stem == prior and empty and difference.before == "")
                    or (stem == current and dormant and difference.before == shadow)
                )
            # The new key may already say exactly what the old one did.
            # Its paired old-key removal always remains visible. Require
            # both saved apps and the complete matched builds before the
            # unused entry can share that removal with the spelling move.
            return (stem == prior and (empty or dormant) and f"/menu{owner}" in places
                    and _built_move(difference, records, owner, prior, current, set(places), set(unused)))
        return False
    return None


def holds(difference, places, sites, unused=()):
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
        a, b, reminted, moves, _ = pair
        if difference.check == "proof2":
            if _built_move(difference, records, owner, prior, current, disclosed, set(unused)):
                return True
            continue
        for variable, (replacement, languages) in moves.items():
            old, new = prior + variable, current + replacement
            for language, (value, shadow, written) in languages.items():
                if not value:
                    continue
                removed, destination = (
                    f"/translations/{pointer_token(language)}/{pointer_token(k)}" for k in (old, new)
                )
                if f"/app{removed}" not in disclosed or f"/app{destination}" not in disclosed:
                    continue
                if row == (f"/modules{owner}", "changed", a, b) or row == (removed, "removed", value, None):
                    return True
                if difference.kind == "changed" and reminted.get(difference.at) == [difference.before, difference.after]:
                    return True
                if shadow != written and row == (destination, "added" if shadow is None else "changed", shadow, written):
                    return True
                if (len(path) == 3 and path[0] == "translations" and path[2] == new
                        and f"/app{difference.at}" in disclosed and difference.kind == "removed"
                        and difference.after is None and languages.get(path[1]) in (
                            [None, difference.before, None], ["", difference.before, None],
                        )):
                    return True
    return False
