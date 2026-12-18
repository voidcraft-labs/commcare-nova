"""Certify the same choice under two spellings of a calculated column in HQ's stored apps and builds."""

import hashlib
import re
from itertools import pairwise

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
    """The ordered label variables of a Translatable Text calculation or saved property."""
    if (not isinstance(column, dict) or column.get("model") != "case"
            or column.get("format") != "translatable-enum" or not isinstance(column.get("useXpathExpression"), bool)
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
    # MappingItem.key_as_variable, including conditions in ordinary mappings.
    if re.search(r"\W", key):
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
    """Only references change names. HQ emits all labels, even those the expression never reads."""
    substituted = _substituted(field, labels)
    if not substituted:
        return None
    field, names = substituted
    tokens = _xpath.spans(field)
    if not tokens:
        return None
    parts, start = [], 0
    for token, at in tokens:
        if token.kind != "VAR":
            continue
        name = token.text[1:]
        if name not in names:
            return None
        parts.extend((field[start:at], names[name]))
        start = at + len(token.text)
    return "".join(parts) + field[start:]


def _tab_spans(detail):
    """Detail.get_tab_spans indexes saved columns. Each nested detail restarts its fields at one."""
    tabs = detail.get("tabs") or []
    if not tabs:
        return {}
    columns = detail.get("columns") or []
    if (not isinstance(tabs, list) or not all(isinstance(tab, dict) for tab in tabs)
            or not all(isinstance(column, dict) for column in columns)):
        return None
    starts = [tab.get("starting_index") for tab in tabs] + [len(columns)]
    if (starts[0] != 0 or any(type(start) is not int for start in starts)
            or any(start >= end for start, end in pairwise(starts))):
        return None
    spans = {}
    for number, tab in enumerate(tabs, 1):
        start, end = starts[number - 1], starts[number]
        # detail_screen.Filter.fields is empty. Other long columns each contribute one field.
        fields = [i for i in range(start, end) if columns[i].get("format") != "filter"]
        sortable = tab.get("has_nodeset") is True
        if not fields or (sortable and not (tab.get("nodeset") or tab.get("nodeset_case_type"))):
            return None
        for position, index in enumerate(fields, 1):
            spans[index] = {
                "number": number, "count": len(tabs), "position": position, "width": len(fields),
                "sortable": sortable,
            }
    return spans


def _columns(before, after):
    """Pair by built field. HQ's saved locale key counts filter columns that emit no field."""
    for menu, (a, b) in enumerate(zip(before.get("modules") or [], after.get("modules") or [])):
        if (not isinstance(a, dict) or not isinstance(b, dict)
                or a.get("unique_id") != b.get("unique_id") or a.get("case_type") != b.get("case_type")):
            continue
        for screen in ("short", "long"):
            first, second = [(m.get("case_details") or {}).get(screen) or {} for m in (a, b)]
            original, published = first.get("columns") or [], second.get("columns") or []
            if not all(isinstance(c, dict) for c in (*original, *published)):
                continue
            tabs, new_tabs = map(_tab_spans, (first, second))
            if tabs is None or new_tabs is None or (screen == "short" and (tabs or new_tabs)):
                continue
            visible = ((i, c) for i, c in enumerate(original) if c.get("format") != "filter")
            for position, ((index, left), right) in enumerate(zip(visible, published, strict=False)):
                tab = tabs.get(index)
                if tab == new_tabs.get(position):
                    yield menu, a, b, screen, index, position, left, right, tab


def _distance_fields(module):
    """HQ joins the last saved sort for a field to its first physical column on Results."""
    detail = (module.get("case_details") or {}).get("short") or {}
    sorts = {
        rule["field"]: (order, rule.get("type"))
        for order, rule in enumerate(detail.get("sort_elements") or [], 1)
        if isinstance(rule, dict) and isinstance(rule.get("field"), str)
    }
    distances = {}
    for index, column in enumerate(detail.get("columns") or []):
        if not isinstance(column, dict) or column.get("format") == "filter":
            continue
        field = column.get("field")
        if isinstance(field, str) and field in sorts:
            order, kind = sorts.pop(field)
            if kind == "distance":
                distances[field] = (order, index)
    return distances


def _pairs(before, after):
    """HQ uses the raw field for the locale id and the resolved XPath for XPathEnum.build."""
    from proof.checks import mapping_choice_wording

    distances, results = {}, {}
    for menu, a, b, screen, index, position, left, right, tab in _columns(before, after):
        labels, emitted = _choices(left), _choices(right, emitted=True)
        if not labels or not emitted or len(labels) != len(emitted):
            continue
        keys = list(zip(labels, emitted, strict=True))
        if any(not _same_labels(before, after, labels[x], emitted[y]) for x, y in keys):
            continue
        original, published = left["field"], right["field"]
        old, new = (field.replace("#", "").replace("=", "") for field in (original, published))
        if index == position and old == new and all(x == y for x, y in keys):
            continue
        metadata = {"kind": "calculated", "position": position, "tab": tab}
        formula, printed = original, published
        if not left["useXpathExpression"]:
            # A related property also asks Search to fetch those cases. A calculation cannot do that.
            search = a.get("search_config") or {}
            if (not re.fullmatch(r"(?:[A-Za-z][\w-]*/)*[A-Za-z][\w-]*", original, re.ASCII)
                    or ("/" in original and (search.get("properties") or search.get("default_properties")))):
                continue
            instance = mapping_choice_wording._instance(a, screen, "case")
            if not isinstance(instance, str) or not instance:
                continue
            formula = mapping_choice_wording._property(original, instance)
            if formula != original:
                metadata["property_xpath"] = formula
        if not right["useXpathExpression"]:
            # A distance order keeps the physical property on both screens.
            if (left["useXpathExpression"] or original != published
                    or original.startswith("user/") or original.rsplit("/", 1)[-1] == "case_id"
                    or mapping_choice_wording._instance(b, screen, "case") != instance):
                continue
            metadata["kind"] = "distance"
            printed = formula
        x, y = _bound(formula, labels), _bound(printed, emitted)
        if not x or not y or not xpath_tree.same(suite_cond_as_if.as_if(x), suite_cond_as_if.as_if(y)):
            continue
        root = f"/{menu}/case_details/{screen}/columns/{index}"
        if metadata["kind"] == "distance":
            # Results precedes Details. Only the sort join uses the raw Results word.
            # The same translated column can retain a different alias on Details.
            identity = (menu, formula, tuple(keys))
            if screen == "short":
                if menu not in distances:
                    distances[menu] = (_distance_fields(a), _distance_fields(b))
                first, second = (fields.get(original) for fields in distances[menu])
                if (not first or not second or first[0] != second[0]
                        or (first[1], second[1]) != (index, position)):
                    continue
                metadata["distance_order"] = str(first[0])
                results[identity] = None if identity in results else (root + "/field", left, right)
            else:
                match = results.get(identity)
                if not match or any(
                    detail.get(part) != result.get(part)
                    for detail, result in ((left, match[1]), (right, match[2])) for part in ("header", "enum")
                ):
                    continue
                metadata["distance_owner"] = results.pop(identity)[0]
        reminted = {f"/modules{root}/enum/{i}/key": [x, y] for i, (x, y) in enumerate(keys) if x != y}
        variables = {_variable(x): _variable(y) for x, y in keys}
        for target in set(_targets(a)) & set(_targets(b)):
            prefix = f"m{menu}.{target}_{screen}.case_"
            prior, current = (f"{prefix}{expr}_{i + 1}.enum." for expr, i in ((old, index), (new, position)))
            yield root + "/field", original, published, prior, current, variables, reminted, keys, metadata
    yield from mapping_choice_wording.pairs(before, after)


def _shared_keys(pairs):
    """Connect exact reused keys and the two fields of one translated distance column."""
    sources, destinations, adjacent = {}, {}, {}
    for owner, _, _, prior, current, variables, _, _, metadata in pairs:
        if partner := metadata.get("distance_owner"):
            adjacent.setdefault(owner, set()).add(partner)
            adjacent.setdefault(partner, set()).add(owner)
        if prior != current:
            for old, new in variables.items():
                sources[prior, old] = destinations[current, new] = owner
    shared = sources.keys() & destinations.keys()
    for key in shared:
        a, b = sources[key], destinations[key]
        adjacent.setdefault(a, set()).add(b)
        adjacent.setdefault(b, set()).add(a)
    groups = {}
    for seed in tuple(adjacent):
        if seed not in adjacent:
            continue
        pending, members = [seed], set()
        while pending:
            member = pending.pop()
            if member in adjacent:
                members.add(member)
                pending.extend(adjacent.pop(member))
        group = min(members)
        groups.update(dict.fromkeys(members, group))
    return shared, groups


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
    candidates = list(_pairs(before, after))
    shared, groups = _shared_keys(candidates)
    for owner, a, b, prior, current, variables, reminted, pairs, metadata in candidates:
        group = groups.get(owner, owner)
        if owner in groups:
            # A mapping without an override still has a field and strings to prove.
            metadata = {**metadata, "group": group,
                        "replaced": {k: [] for k in variables if (prior, k) in shared},
                        "inherited": {v: True for v in variables.values() if (current, v) in shared}}
        moving = {k: v for k, v in variables.items() if prior != current or k != v}
        reverse = {v: k for k, v in moving.items()}
        keys = {(code, k) for code, k in stored.get(prior, ()) if k in moving}
        keys.update((code, reverse[k]) for code, k in stored.get(current, ()) if k in reverse)
        moves = {}
        for language, variable in sorted(keys):
            old, new = prior + variable, current + variables[variable]
            source, target = original.get(language) or {}, published.get(language) or {}
            if old in target:
                if (prior, variable) not in shared:
                    incomplete.add(group)
                    continue
                metadata["replaced"][variable].append(language)
            value, shadow, written = source.get(old), source.get(new), target.get(new)
            if isinstance(value, str) and value.strip() and _same_text(value, written):
                evidence = [value, shadow, written]
                active.add(group)
            elif value in (None, "") and new not in target:
                # The previous owner's assignment has its own move. It is not a dormant alias.
                if (current, variables[variable]) in shared:
                    shadow = None
                if value is None and shadow is None and old not in source:
                    continue
                if value is None and not isinstance(shadow, str):
                    incomplete.add(group)
                    continue
                # HQ ignores an empty override, but its removal still has
                # a source pointer separate from the choice that moved.
                evidence = [value, shadow, None]
            else:
                incomplete.add(group)
                continue
            moves.setdefault(variable, [variables[variable], {}])[1][language] = evidence
        # Module.get_details projects this physical column into both Case
        # and Search. Its ordinary strings move even on a screen with no
        # override. A failed pairing is never an ordinary string.
        found[owner, prior, current] = (a, b, reminted, moves, pairs, metadata)
    eligible = active - incomplete
    return changes.Sites(column_choice_wording={
        key: value for key, value in found.items() if groups.get(key[0], key[0]) in eligible
    })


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


def _detail_fields(detail_id, detail):
    """Index each field once, including the independently numbered fields of each tab."""
    fields, tabs = detail.findall("field"), []
    for number, child in enumerate(detail.findall("detail"), 1):
        titles = child.findall("title/text/locale")
        title = f"{detail_id.replace('_', '.', 1)}.tab.{number}.title"
        if (fields or child.get("id") is not None or child.find("detail") is not None
                or len(titles) != 1 or titles[0].get("id") != title):
            return None
        tabs.append((child.findall("field"), bool(child.get("nodeset"))))
    return fields, tabs


def _built(files, profile):
    from proof.checks.compare.build_files import as_read, parse_build_files

    details, strings = {}, {}
    needed = {p: data for p, data in files.items() if p.rsplit("/", 1)[-1] in {"suite.xml", "app_strings.txt"}}
    parsed = parse_build_files(needed, rules=(), profile_id=profile)
    for file in as_read(parsed).values():
        if file.kind == "app_strings":
            strings[file.artifact] = (parsed[file.path].parsed, file.parsed)
        elif file.artifact.rsplit("/", 1)[-1] == "suite.xml" and file.parsed is not None:
            for detail in file.parsed.findall("detail"):
                identity = detail.get("id")
                if identity:
                    details[identity] = None if identity in details else _detail_fields(identity, detail)
    return details, strings


def _field(detail_id, detail, index, tab):
    """Select the exact child DetailContributor.build_detail made for this column's saved span."""
    if detail is None:
        return None
    root = f"/suite/detail[@id={detail_id}]"
    fields, children = detail
    if tab is None:
        if children:
            return None
        position = index + 1
    else:
        if len(children) != tab["count"]:
            return None
        number, position = tab["number"], tab["position"]
        fields, sortable = children[number - 1]
        if sortable != tab["sortable"] or len(fields) != tab["width"]:
            return None
        root += f"/detail[{number}]"
    if position > len(fields):
        return None
    return f"{root}/field[{position}]", fields[position - 1]


def _variables(field, block, expression, expected, stem):
    """Verify the raw function and every variable's binding before comparing the normalized build."""
    paths = field.findall(f"{block}/text/xpath")
    if (len(field.findall(block)) != 1 or len(field.findall(f"{block}/text")) != 1
            or len(paths) != 1 or paths[0].get("function") != expression):
        return False
    variables = paths[0].findall("variable")
    if len(variables) != len(expected):
        return False
    for variable, name in zip(variables, expected, strict=True):
        locale = variable.find("locale")
        if (variable.get("name") != name or len(variable) != 1 or locale is None
                or locale.get("id") != stem + name):
            return False
    return True


def _projections(field, metadata, formula, keys, stem, sortable):
    """HQ sorts template variables by name, but TranslatableEnum.sort_node uses the stored enum order."""
    from proof.checks import mapping_choice_wording
    from proof.rules import suite_xpath_lexemes

    if metadata["kind"] == "mapping":
        return mapping_choice_wording._projections(field, metadata, formula, keys, stem, sortable)
    if metadata["kind"] == "distance":
        formula = metadata.get("property_xpath", formula)
    calculated = _substituted(formula, dict.fromkeys(keys))
    if field is None or not calculated:
        return None
    expression, names = calculated
    projections = {"template": sorted(names)}
    sort = field.find("sort")
    if sort is not None:
        if not sortable:
            return None
        projections["sort"] = list(names)
    for block, expected in projections.items():
        function = expression
        if block == "sort" and "distance_order" in metadata:
            if sort.get("order") != metadata["distance_order"]:
                return None
            function = f"if({formula} = '', 2147483647, round(distance({formula}, here())))"
        if not _variables(field, block, function, expected, stem):
            return None
    # The comparator reports the registered spellings, after the raw
    # function on each side has been checked against HQ's substitution.
    function = suite_xpath_lexemes.written(suite_cond_as_if.as_if(expression))
    return projections, function, dict(sort.attrib) if sort is not None else None


def _suite_rows(left, right, reminted, same_stem):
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
            if a != b or not same_stem:
                rows[f"{variable}/locale[1]/@id"] = [a, b]
    return rows


def _same_strings(before, after, prior, current, variables, moves, metadata):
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
            if not isinstance(value, str) or value != right.get(new):
                return None
            if old == new:
                continue
            if (old in right) != (name in metadata.get("replaced", {})):
                return None
            languages = moves[name][1] if name in moves else {}
            active, dormant, _ = languages.get(language, (None, None, None))
            if active and not _same_text(active, value):
                return None
            if dormant and new not in raw:
                return None
            if old not in right:
                rows["removed"][name] = [value, None]
            if replacement in metadata.get("inherited", {}):
                # The outgoing field independently proves this old value in every language.
                if not isinstance(left.get(new), str):
                    return None
                if left[new] != value:
                    rows["changed"][replacement] = [left[new], value]
                continue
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
    for (owner, prior, current), (a, b, _, moves, keys, metadata) in saved.column_choice_wording.items():
        path = changes.unescaped(owner)
        detail_id = "_".join(prior.split(".", 2)[:2])
        position, tab = metadata["position"], metadata["tab"]
        if position > int(path[4]):
            continue
        old = _field(detail_id, left.get(detail_id), position, tab)
        new = _field(detail_id, right.get(detail_id), position, tab)
        if not old or not new or old[0] != new[0]:
            continue
        field = old[0]
        sortable = path[2] == "short" or (tab and tab["sortable"])
        first, second = zip(*keys, strict=True)
        rows = _suite_rows(
            _projections(old[1], metadata, metadata.get("property_xpath", a), first, prior, sortable),
            _projections(new[1], metadata, b, second, current, sortable),
            first != second, prior == current,
        )
        if not rows:
            continue
        variables = {_variable(x): _variable(y) for x, y in keys}
        texts = _same_strings(original, published, prior, current, variables, moves, metadata)
        if texts:
            found[suite, owner, prior, current] = (field, rows, texts)
    return changes.Sites(column_choice_wording=found)


def _disclosed_groups(records, suite, disclosed, unused):
    """Require every linked field in the build and only the active overrides' owner disclosures."""
    active, incomplete = set(), set()
    for key, pair in records.items():
        if len(key) != 3:
            continue
        if not pair:
            return set()
        owner, prior, current = key
        _, _, _, moves, _, metadata = pair
        group = metadata.get("group", owner)
        if suite and not records.get((suite, *key)):
            incomplete.add(group)
        for old, (new, languages) in moves.items():
            # assemble.ts tracks moved destinations by full key, across
            # languages but never across sibling options or screens.
            moved = any(saved for saved, _, _ in languages.values())
            for code, (value, shadow, _) in languages.items():
                prefix = f"/app/translations/{pointer_token(code)}/"
                if value is not None and prefix + pointer_token(prior + old) not in (disclosed if value else unused):
                    incomplete.add(group)
                if value or shadow is not None:
                    if prefix + pointer_token(current + new) not in (disclosed if moved else unused):
                        incomplete.add(group)
                if value:
                    active.add(group)
                    if f"/menu{owner}" not in disclosed:
                        incomplete.add(group)
    return active - incomplete


class WordingIndex:
    """Look up candidates for one judgment. Keep the raw sites as the only replay evidence."""

    def __init__(self, places, sites, unused=()):
        self.records = sites.column_choice_wording
        self.disclosed, self.unused = set(places), set(unused)
        self.stems, self.sources, self.fields, self.groups = {}, {}, {}, {}
        self.options, self.active, self.replaced = {}, {}, set()
        self.distance_peers, self.witnesses = {}, set()
        previous, empty = {}, {}
        for key, pair in self.records.items():
            if len(key) == 3:
                owner, prior, current = key
                for stem in {prior, current}:
                    self.stems.setdefault(stem, []).append(key)
                if not pair:
                    continue
                _, _, reminted, moves, options, metadata = pair
                group = metadata.get("group")
                for x, y in options:
                    old, new = _variable(x), _variable(y)
                    self.options[key, prior, old] = self.options[key, current, new] = old
                    if group and new in metadata["inherited"]:
                        previous[group, prior, old] = (group, current, new)
                # An active option with no fully disclosed language is still not dormant.
                witnessed = False
                for old, (new, languages) in moves.items():
                    self.replaced.update((key, old, code) for code in metadata.get("replaced", {}).get(old, ()))
                    for code, (value, _, _) in languages.items():
                        if group and value == "":
                            empty.setdefault((group, prior, old), []).append(code)
                        if not value:
                            continue
                        codes = self.active.setdefault((key, old), set())
                        prefix = f"/app/translations/{pointer_token(code)}/"
                        if (prefix + pointer_token(prior + old) in self.disclosed
                                and prefix + pointer_token(current + new) in self.disclosed):
                            codes.add(code)
                            witnessed = True
                if witnessed and f"/menu{owner}" in self.disclosed:
                    self.witnesses.add((group, owner))
                distance = group and metadata["kind"] == "distance"
                if distance and (partner := metadata.get("distance_owner")):
                    self.distance_peers[group, owner] = (group, partner)
                    self.distance_peers[group, partner] = (group, owner)
                # A dropped filter moves the option but leaves no comparable source field at its old index.
                if (witnessed or distance) and metadata["position"] == int(changes.unescaped(owner)[4]):
                    if witnessed:
                        self.sources.setdefault(f"/modules{owner}", []).append(key)
                    for pointer in reminted:
                        self.sources.setdefault(pointer, []).append(key)
            elif pair:
                self.fields.setdefault((key[0], pair[0]), []).append(key[1:])

        # Only the final old key disappears from the build. Each empty assignment on the chain
        # keeps its own language, even where an ordinary label takes over without an override.
        self.empty_removals = set()
        for last in previous.keys() - set(previous.values()):
            cursor = last
            while cursor is not None:
                self.empty_removals.update((*last, code) for code in empty.get(cursor, ()))
                cursor = previous.pop(cursor, None)

    def candidates(self, difference, path):
        if difference.check == "source":
            if len(path) != 3 or path[0] != "translations":
                return self.sources.get(difference.at, ())
            locale = path[2]
        elif len(path) == 1:
            locale = path[0]
        else:
            parent, marker, rest = difference.at.partition("/field[")
            field = parent + marker + rest.partition("/")[0]
            return self.fields.get((difference.artifact, field), ())
        stem, marker, _ = locale.rpartition(".enum.")
        return self.stems.get(stem + marker, ())

    def disclosed_groups(self, suite):
        if suite not in self.groups:
            self.groups[suite] = _disclosed_groups(self.records, suite, self.disclosed, self.unused)
        return self.groups[suite]


def _built_move(difference, index, owner, prior, current):
    records = index.records
    suite = difference.artifact.rpartition("/")[0]
    suite = f"{suite}/suite.xml" if suite else "suite.xml"
    established = records.get((suite, owner, prior, current))
    if not established:
        return False
    field, rows, texts = established
    actual = [difference.before, difference.after]
    if difference.artifact == suite and difference.kind == "changed":
        path = difference.at.removeprefix(field + "/")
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
    metadata = records[owner, prior, current][-1]
    return metadata.get("group", owner) in index.disclosed_groups(suite)


def unused_holds(difference, index):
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
    for site in index.stems.get(stem, ()):
        pair = index.records[site]
        if not pair:
            return False
        owner, prior, current = site
        _, _, _, moves, _, metadata = pair
        # Only configured options can belong to this column's move. A
        # removed option can still have an independently disclosed key.
        old = index.options.get((site, stem, name))
        if old is None:
            continue
        if difference.kind != "removed" or difference.after is not None:
            return False
        if (difference.check == "proof2" and stem == prior
                and (metadata.get("group"), stem, name, code) in index.empty_removals):
            # _built_move checks the whole group's fields, effective strings and separate disclosures.
            return _built_move(difference, index, owner, prior, current)
        if old not in moves:
            return False
        new, languages = moves[old]
        if code not in languages:
            return False
        value, shadow, _ = languages[code]
        old_key = stem == prior and name == old
        new_key = stem == current and name == new
        # An empty old key is unused. A destination removed in a
        # language with no override belongs to the move if *this*
        # option has an active override in any other language.
        empty = value == ""
        dormant = shadow is not None and (site, old) not in index.active
        if difference.check == "source":
            return f"/app{difference.at}" in index.unused and (
                (old_key and empty and difference.before == "")
                or (new_key and dormant and difference.before == shadow)
            )
        # An ordinary column can move with a linked override. The group checks every active
        # owner's disclosure, while this removal must still be the unused option's own.
        return old_key and (empty or dormant) and _built_move(difference, index, owner, prior, current)
    return None


def holds(difference, index):
    """A dormant-only removal needs a certified move of this option in another language."""
    if difference.check != "proof2" and (difference.check != "source" or difference.artifact != "app.json"):
        return False
    actual = [difference.before, difference.after]
    path = changes.unescaped(difference.at)
    for key in index.candidates(difference, path):
        pair = index.records.get(key)
        if not pair:
            continue
        owner, prior, current = key
        a, b, reminted, moves, _, metadata = pair
        if difference.check == "proof2":
            if _built_move(difference, index, owner, prior, current):
                return True
            continue
        if "group" in metadata and metadata["group"] not in index.disclosed_groups(None):
            continue
        if path[0] != "translations":
            # One recorded override remints the same ordered label on Results and Details.
            identity = (metadata.get("group"), owner)
            if identity not in index.witnesses and (
                    difference.at not in reminted or index.distance_peers.get(identity) not in index.witnesses):
                continue
            expected = [a, b] if difference.at == f"/modules{owner}" else reminted.get(difference.at)
            if difference.kind == "changed" and expected == actual:
                return True
            continue
        if f"/menu{owner}" not in index.disclosed:
            continue
        code, locale = path[1:]
        stem, marker, name = locale.rpartition(".enum.")
        stem += marker
        old = index.options.get((key, stem, name))
        certified = index.active.get((key, old))
        if not certified or f"/app{difference.at}" not in index.disclosed:
            continue
        new, languages = moves[old]
        if code not in languages:
            continue
        value, shadow, written = languages[code]
        if code in certified:
            if (stem == prior and name == old and (key, old, code) not in index.replaced
                    and difference.kind == "removed" and actual == [value, None]):
                return True
            if (stem == current and name == new and shadow != written and actual == [shadow, written]
                    and difference.kind == ("added" if shadow is None else "changed")):
                return True
        elif (stem == current and name == new and difference.kind == "removed" and value in (None, "")
              and written is None and actual == [shadow, None]):
            return True
    return False
