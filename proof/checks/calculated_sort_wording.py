"""Certify that a generated sort locale moved with its physical calculation."""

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


def _owner(index, row):
    return ("menu", str(index), "case_details", "short", "sort_elements", str(row))


def move_sites(before, after):
    """Match the effective rows by expression and verify that no key is paired ambiguously."""
    found = {}
    for menu, (initial, published) in enumerate(zip(before.get("modules") or [], after.get("modules") or [])):
        a, b = _calculations(initial), _calculations(published)
        for old_index, original in a:
            formula = written(original["sort_calculation"])
            if sum(written(row["sort_calculation"]) == formula for _, row in a) != 1:
                continue
            matches = [(index, row) for index, row in b if written(row["sort_calculation"]) == formula]
            if len(matches) != 1:
                continue
            [(new_index, moved)] = matches
            if new_index == old_index or any(original.get(key) != moved.get(key) for key in ("type", "direction")):
                continue
            for detail in ("case_short", "search_short"):
                old = f"m{menu}.{detail}.case__{old_index + 2}.header"
                new = f"m{menu}.{detail}.case__{new_index + 2}.header"
                found[(old, new)] = _owner(menu, old_index)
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


def _row_values(rows, key, side):
    return {getattr(row, side) for row in rows if row.at == key and isinstance(getattr(row, side), str)}


def holds(difference, where, siblings, sites):
    """Check both sides of an occurrence, including a key another moved row now uses."""
    identified = {steps[-1] for place in where if len(steps := changes.unescaped(place)) == 4
                  and steps[:2] == ["app", "translations"]}
    moves = {move for move, owner in sites.calculated_sort_wording.items()
             if owner is not None and (where == changes.EVERYWHERE or identified.intersection(move))}
    if not moves:
        return False
    artifact = difference.artifact.rsplit("/", 1)[-1]
    if difference.check == "proof2" and artifact == "suite.xml":
        steps = changes._xml_steps(difference.at)
        return (len(steps) == 7 and steps[:1] == ["suite"]
                and tuple(map(changes._without_position, steps[2:])) == ("field", "header", "text", "locale", "@id")
                and (difference.before, difference.after) in moves)

    steps = changes.unescaped(difference.at)
    if difference.check == "source":
        if len(steps) != 3 or steps[0] != "translations":
            return False
        prefix = f"/translations/{steps[1]}/"
    elif difference.check == "proof2" and artifact.startswith("app_strings:") and len(steps) == 1:
        prefix = "/"
    else:
        return False

    key = steps[-1]
    rows = [row for row in siblings if row.check == difference.check and row.artifact == difference.artifact]
    before = difference.before
    after = difference.after
    before_owned = isinstance(before, str) and any(
        old == key and before in _row_values(rows, prefix + new, "after")
        for old, new in moves
    )
    after_owned = isinstance(after, str) and any(
        new == key and after in _row_values(rows, prefix + old, "before")
        for old, new in moves
    )
    return (difference.kind == "added" and after_owned
            or difference.kind == "removed" and before_owned
            or difference.kind == "changed" and before_owned and after_owned)
