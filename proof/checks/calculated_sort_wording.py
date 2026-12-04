"""Certify a generated sort locale move against the saved app and HQ's builds."""

from proof.checks import changes
from proof.rules.suite_xpath_lexemes import written


def _calculations(module):
    if not isinstance(module, dict):
        return {}
    details = module.get("case_details") or {}
    rows = (details.get("short") or {}).get("sort_elements") or []
    # HQ's dictionary uses the last row of each exact saved formula.
    found = {}
    for index, row in enumerate(rows):
        if (isinstance(row, dict) and row.get("field") == ""
                and isinstance(formula := row.get("sort_calculation"), str) and formula):
            found[formula] = (index, row)
    return found.values()


def move_sites(before, after):
    """Match the effective saved rows. Keep the two raw locale tables by side."""
    found = {}
    active_a, active_b = set(), set()
    for menu, (initial, published) in enumerate(zip(before.get("modules") or [], after.get("modules") or [])):
        a, b = _calculations(initial), _calculations(published)
        for detail in ("case_short", "search_short"):
            active_a.update(f"m{menu}.{detail}.case__{index + 2}.header" for index, _ in a)
            active_b.update(f"m{menu}.{detail}.case__{index + 2}.header" for index, _ in b)
        for old_index, original in a:
            formula = written(original["sort_calculation"])
            if sum(written(row["sort_calculation"]) == formula for _, row in a) != 1:
                continue
            matches = [(index, row) for index, row in b if written(row["sort_calculation"]) == formula]
            if len(matches) != 1:
                continue
            [(new_index, moved)] = matches
            if new_index == old_index or any(
                original.get(key) != moved.get(key) for key in ("type", "direction")
            ):
                continue
            for detail in ("case_short", "search_short"):
                old = f"m{menu}.{detail}.case__{old_index + 2}.header"
                new = f"m{menu}.{detail}.case__{new_index + 2}.header"
                found[(old, new)] = formula
    keys = {key for pair in found for key in pair}
    a, b = (app.get("translations") or {} for app in (before, after))
    for language in set(a) | set(b):
        for key in keys:
            found[("source", language, key)] = (
                (a.get(language) or {}).get(key), (b.get(language) or {}).get(key),
                key in active_a, key in active_b,
            )
    return changes.Sites(calculated_sort_wording=found)


def source_sites(document, records, configuration):
    from proof.checks import observations

    authored = getattr(document, "hq_authored", False)
    if changes.CALCULATED_SORT_WORDING not in changes._applying(document):
        return changes.NO_SITES
    source = observations.api_reads(records, configuration, "a", "authored" if authored else "saved")
    published = observations.api_reads(records, configuration, "b", "published")
    apps = [
        observations.answer_json(read["source"]) if read and read["source"].get("status") == 200 else None
        for read in (source, published)
    ]
    return move_sites(*apps) if all(isinstance(app, dict) for app in apps) else changes.NO_SITES


def _suite_fields(build):
    suite = next((item.parsed for item in build.values() if item.artifact.endswith("suite.xml")
                  and not item.artifact.endswith("media_suite.xml")), None)
    if suite is None:
        return {}
    found = {}
    for detail in suite.findall("detail"):
        detail_id = detail.get("id")
        if not detail_id or not detail_id.endswith(("_case_short", "_search_short")):
            continue
        for position, field in enumerate(detail.findall("field"), 1):
            locale = field.find("header/text/locale")
            key = locale.get("id") if locale is not None else None
            if key is None:
                continue
            xpath = field.find("sort/text/xpath")
            formula = written(xpath.get("function", "")) if xpath is not None else None
            found[key] = None if key in found else (detail_id, str(position), formula)
    return found


def build_sites(before, after, saved, *, profile=None):
    """Certify each key through the same calculation in the independently built suites."""
    from proof.checks.compare.build_files import as_read, parse_build_files

    if not saved.calculated_sort_wording or not before or not after:
        return changes.NO_SITES
    a, b = (as_read(parse_build_files(files, rules=(), profile_id=profile)) for files in (before, after))
    a_fields, b_fields = _suite_fields(a), _suite_fields(b)
    found = {}
    for (old, new), formula in _moves(saved).items():
        old_field, new_field = a_fields.get(old), b_fields.get(new)
        detail = "_".join(old.split(".")[:2])
        if (old_field is None or new_field is None
                or old_field[0] != detail or new_field[0] != detail
                or old_field[2] != formula or new_field[2] != formula):
            continue
        suite = f"{profile}/suite.xml" if profile is not None else "suite.xml"
        if old_field[1] == new_field[1]:
            found[(suite, old, new)] = (detail, old_field[1])
        for path, file in a.items():
            counterpart = b.get(path)
            if file.kind != "app_strings" or counterpart is None or file.parsed is None or counterpart.parsed is None:
                continue
            previous = file.parsed.get(old)
            if not isinstance(previous, str) or previous != counterpart.parsed.get(new):
                continue
            found[(file.artifact, old, new)] = (
                previous, file.parsed.get(new), counterpart.parsed.get(old),
                new in a_fields, old in b_fields,
            )
    return changes.Sites(calculated_sort_wording=found)


def _moves(sites):
    return {key: value for key, value in sites.calculated_sort_wording.items()
            if len(key) == 2 and value is not None}


def _disclosed(where):
    return {(steps[2], steps[3]) for place in where
            if len(steps := changes.unescaped(place)) == 4 and steps[:2] == ["app", "translations"]}


def holds(difference, where, siblings, sites):
    """Every claim has a proved owner on both sides and the actual before/after values."""
    disclosed = _disclosed(where)
    records = sites.calculated_sort_wording
    artifact = difference.artifact
    moves = {
        (old, new): {language for language, key in disclosed if key == old and (language, new) in disclosed}
        for old, new in _moves(sites)
    }
    if difference.check == "source":
        steps = changes.unescaped(difference.at)
        if len(steps) != 3 or steps[0] != "translations":
            return False
        _, language, key = steps
        snapshot = records.get(("source", language, key))
        if snapshot is None or (difference.before, difference.after) != snapshot[:2]:
            return False
        owned_before = owned_after = False
        for (old, new), approved in moves.items():
            if language not in approved and where != changes.EVERYWHERE:
                continue
            left = records.get(("source", language, old))
            right = records.get(("source", language, new))
            if not left or not right or not isinstance(left[0], str) or left[0] != right[1]:
                continue
            if key == old:
                owned_before = True
                if not snapshot[3]:
                    owned_after = True
            if key == new:
                owned_after = True
                if not snapshot[2]:
                    owned_before = True
        return owned_before and owned_after
    for (old, new), approved in moves.items():
        if not approved and where != changes.EVERYWHERE:
            continue
        if difference.check != "proof2":
            continue
        established = records.get((artifact, old, new))
        if established is None:
            continue
        if artifact.rsplit("/", 1)[-1] == "suite.xml":
            detail, position = established
            steps = changes._xml_steps(difference.at)
            if (len(steps) == 7 and steps[:3] == ["suite", f"detail[@id={detail}]", f"field[{position}]"]
                    and tuple(map(changes._without_position, steps[3:])) == ("header", "text", "locale", "@id")
                    and (difference.before, difference.after) == (old, new)):
                return True
    if difference.check != "proof2" or not artifact.rsplit("/", 1)[-1].startswith("app_strings:"):
        return False
    steps = changes.unescaped(difference.at)
    if len(steps) != 1:
        return False
    key, = steps
    before = after = False
    for (old, new), approved in moves.items():
        established = records.get((artifact, old, new))
        if established is None or (where != changes.EVERYWHERE and not approved):
            continue
        value, previous_destination, later_source, destination_was_owned, source_still_owned = established
        if key == old and difference.before == value:
            before = True
            if not source_still_owned and difference.after == later_source:
                after = True
        if key == new and difference.after == value:
            after = True
            if not destination_was_owned and difference.before == previous_destination:
                before = True
    return before and after
