from dataclasses import replace

from proof.checks import calculated_sort_wording, changes
from proof.checks.differences import Difference


def test_a_calculated_sort_locale_keeps_its_own_wording_through_overlapping_moves():
    first = {"field": "", "sort_calculation": "visits + 1", "type": "int", "direction": "ascending"}
    second = {**first, "sort_calculation": "0 - visits"}

    def app(rows):
        return {"modules": [{"case_details": {"short": {"sort_elements": rows}}}]}

    sites = calculated_sort_wording.move_sites(app([first, first, second]), app([first, second]))
    first_old, second_old = "m0.case_short.case__3.header", "m0.case_short.case__4.header"
    first_new = "m0.case_short.case__2.header"
    before, after = "Visit priority", "Reverse priority"
    prefix = "/translations/en/"

    def row(key, kind, a, b):
        return Difference("source", "case-list", "app.json", "/translations/*/*", prefix + key, kind, a, b)

    rows = (
        row(first_old, "changed", before, after),
        row(second_old, "removed", after, None),
        row(first_new, "added", None, before),
    )
    places = tuple("/app" + difference.at for difference in rows)
    for difference in rows:
        assert calculated_sort_wording.holds(difference, places, rows, sites)
    changed = replace(rows[-1], after="Changed wording")
    assert not calculated_sort_wording.holds(changed, places, (*rows[:-1], changed), sites)
    assert not calculated_sort_wording.holds(rows[0], ("/app/translations/en/unrelated",), rows, sites)
    assert not calculated_sort_wording.holds(rows[0], places, rows, changes.NO_SITES)
    assert not calculated_sort_wording.holds(
        rows[0], places, rows,
        calculated_sort_wording.move_sites(app([first, first, second]), app([second])),
    )
