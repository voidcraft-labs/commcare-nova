from dataclasses import replace
from types import SimpleNamespace

from proof.checks import calculated_sort_wording, changes
from proof.checks.compare.app_strings import compare_strings_maps
from proof.checks.compare.xml_tree import compare_xml
from proof.checks.differences import Difference


FIRST = {"field": "", "sort_calculation": "visits + 1", "type": "int", "direction": "ascending"}
SECOND = {**FIRST, "sort_calculation": "0 - visits"}
FIRST_OLD, SECOND_OLD = "m0.case_short.case__3.header", "m0.case_short.case__4.header"
FIRST_NEW = "m0.case_short.case__2.header"
ENGLISH = {FIRST_OLD: "Visit priority", SECOND_OLD: "Reverse priority"}
PUBLISHED = {FIRST_NEW: "Visit priority", FIRST_OLD: "Reverse priority"}
PLACES = tuple(f"/app/translations/en/{key}" for key in (FIRST_OLD, SECOND_OLD, FIRST_NEW))
DOCUMENT = SimpleNamespace(
    hq_authored=True, first_publish_places=((changes.CALCULATED_SORT_WORDING, PLACES),),
)


def app(rows, translations):
    return {"modules": [{"case_details": {"short": {"sort_elements": rows}}}], "translations": translations}


def saved_pair(a=None, b=None):
    return calculated_sort_wording.move_sites(
        app([FIRST, FIRST, SECOND], {"en": a or ENGLISH, "fr": ENGLISH}),
        app([FIRST, SECOND], {"en": b or PUBLISHED, "fr": PUBLISHED}),
    )


def test_wording_moves_through_overlapping_source_keys_in_only_the_disclosed_language():
    def row(language, key, kind, a, b):
        return Difference("source", "case-list", "app.json", "/translations/*/*",
                          f"/translations/{language}/{key}", kind, a, b)

    for previous in (None, "Dormant wording", "Visit priority"):
        english = ENGLISH if previous is None else {**ENGLISH, FIRST_NEW: previous}
        sites = saved_pair(english)
        rows = [
            row("en", FIRST_OLD, "changed", ENGLISH[FIRST_OLD], PUBLISHED[FIRST_OLD]),
            row("en", SECOND_OLD, "removed", ENGLISH[SECOND_OLD], None),
        ]
        if previous != PUBLISHED[FIRST_NEW]:
            rows.append(row("en", FIRST_NEW, "added" if previous is None else "changed",
                            previous, PUBLISHED[FIRST_NEW]))
        french = row("fr", SECOND_OLD, "removed", ENGLISH[SECOND_OLD], None)
        held, _ = changes.declared(DOCUMENT, "source", [*rows, french], sites=sites)
        assert held == rows
        # When another active calculation takes an occupied key, its new
        # wording must independently pair with that calculation's old key.
        unrelated = {**PUBLISHED, FIRST_OLD: "A different second label"}
        invalid = saved_pair(english, unrelated)
        overwritten = replace(rows[0], after=unrelated[FIRST_OLD])
        assert not calculated_sort_wording.holds(overwritten, PLACES, rows, invalid)
        changed = replace(rows[-1], after="Changed wording")
        assert not calculated_sort_wording.holds(changed, PLACES, rows, sites)
        assert not calculated_sort_wording.holds(rows[0], PLACES, rows, changes.NO_SITES)


def test_the_register_accepts_only_the_locale_and_the_calculated_suite_field_that_hq_built():
    def suite(keys, *, first=FIRST, detail="m0_case_short"):
        fields = "".join(
            f'<field><header><text><locale id="{key}"/></text></header>'
            f'<sort><text><xpath function="{row["sort_calculation"]}"/></text></sort></field>'
            for key, row in zip(keys, (first, SECOND))
        )
        return f'<suite><detail id="{detail}">{fields}</detail></suite>'

    def files(xml, defaults, english):
        def strings(rows):
            return "".join(f"{key}={text}\n" for key, text in rows.items())
        return {
            "suite.xml": xml,
            "default/app_strings.txt": strings(defaults),
            "en/app_strings.txt": strings(english),
            "fr/app_strings.txt": "",
        }

    original = suite((FIRST_OLD, SECOND_OLD))
    published = suite((FIRST_NEW, FIRST_OLD))
    # French has no source override. It reads the same tied value with the
    # build's ordinary default locale overlaid on its own sparse locale.
    a = files(original, ENGLISH, ENGLISH)
    b = files(published, PUBLISHED, PUBLISHED)
    saved = saved_pair()
    builds = calculated_sort_wording.build_sites(a, b, saved)
    sites = changes.merged_sites(saved, builds)
    suite_differences = compare_xml(original, published, check="proof2", document="case-list", artifact="suite.xml")
    locale_differences = compare_strings_maps(ENGLISH, PUBLISHED, check="proof2",
                                             document="case-list", artifact="app_strings:fr")
    differences = suite_differences + locale_differences
    held, ids = changes.declared(DOCUMENT, "proof2", differences, sites=sites)
    assert held == differences
    assert ids == {changes.CALCULATED_SORT_WORDING}
    wrong_field = replace(suite_differences[0], at=suite_differences[0].at.replace("field[1]", "field[2]"))
    wrong_detail = replace(suite_differences[0], at=suite_differences[0].at.replace("m0_case_short", "m1_case_short"))
    wrong_copy = replace(locale_differences[-1], after="Modified display")
    assert changes.declared(DOCUMENT, "proof2", [wrong_field, wrong_detail, wrong_copy], sites=sites)[0] == []
    invalid = suite((FIRST_NEW, FIRST_OLD), first={**FIRST, "sort_calculation": "visits + 9"})
    wrong_build = calculated_sort_wording.build_sites(a, files(invalid, PUBLISHED, PUBLISHED), saved)
    assert not calculated_sort_wording.holds(suite_differences[0], PLACES, differences, wrong_build)
