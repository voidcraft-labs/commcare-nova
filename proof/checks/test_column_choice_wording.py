"""A stored override follows one option, even if the new key already has text in HQ."""

import json
from dataclasses import replace
from types import SimpleNamespace

import pytest

from proof.checks import changes, column_choice_wording, source


CHANGE = changes.COLUMN_CHOICE_WORDING
OWNER = "/menu/0/case_details/short/columns/1/field"
ORIGINAL = "if(stage='a', $nova_text_0000000000, stage)"
PUBLISHED = "if(stage = 'a', $nova_text_0000000000, stage)"
OLD = "m0.case_short.case_if(stage'a', $nova_text_0000000000, stage)_2.enum.knova_text_0000000000"
NEW = "m0.case_short.case_if(stage  'a', $nova_text_0000000000, stage)_2.enum.knova_text_0000000000"
PLACES = (OWNER, f"/app/translations/fr/{OLD}", f"/app/translations/fr/{NEW}")


def app(field, french, english=None):
    column = {
        "model": "case", "format": "translatable-enum", "useXpathExpression": True, "field": field,
        "enum": [{"key": "nova_text_0000000000", "value": {"en": "Active"}}],
    }
    return {
        "langs": ["en", "fr"],
        "modules": [{"case_details": {"short": {"columns": [{"field": "name"}, column]}}}],
        "translations": {"en": english or {}, "fr": french},
    }


def declare(a, b, places=PLACES):
    document = SimpleNamespace(hq_authored=True, first_publish_places=((CHANGE, places),))
    rows = source.compare_sources("choices", a, b)
    sites = column_choice_wording.move_sites(a, b)
    replay = changes.Sites.from_json(json.loads(json.dumps(sites.as_json())))
    return changes.declared(document, "source", rows, sites=replay)[0]


@pytest.mark.parametrize("previous,kind", [(None, "added"), ("Dormant", "changed"), ("Actif", None)])
def test_field_and_two_keys_are_required_even_when_the_destination_already_holds_the_same_text(previous, kind):
    before = {OLD: "Actif"}
    if previous is not None:
        before[NEW] = previous
    a, b = app(ORIGINAL, before), app(PUBLISHED, {NEW: "Actif"})
    rows = declare(a, b)
    expected = {("/modules/0/case_details/short/columns/1/field", "changed"), (f"/translations/fr/{OLD}", "removed")}
    if kind:
        expected.add((f"/translations/fr/{NEW}", kind))
    assert {(row.at, row.kind) for row in rows} == expected
    for missing in PLACES:
        assert not declare(a, b, tuple(place for place in PLACES if place != missing))
    sites = column_choice_wording.move_sites(a, b)
    for row in rows:
        assert not column_choice_wording.holds(replace(row, after="Different"), PLACES, sites)
        assert not column_choice_wording.holds(replace(row, check="proof2"), PLACES, sites)


def test_only_an_exactly_disclosed_inactive_alias_can_disappear_beside_the_active_move():
    a = app(ORIGINAL, {OLD: "Actif"}, {NEW: "Unused"})
    b = app(PUBLISHED, {NEW: "Actif"})
    disclosed = (*PLACES, f"/app/translations/en/{NEW}")
    assert len(declare(a, b)) == 3
    assert [(row.at, row.before) for row in declare(a, b, disclosed) if row.at.startswith("/translations/en")] == [
        (f"/translations/en/{NEW}", "Unused"),
    ]
    assert not declare(app(ORIGINAL, {}, {NEW: "Unused"}), app(PUBLISHED, {}), disclosed)
    assert not declare(a, app(PUBLISHED, {NEW: "Unused"}), disclosed)
    assert not declare(a, app(PUBLISHED, {NEW: "Actif", OLD: "Actif"}), disclosed)


def test_next_publish_pairs_the_saved_read_with_the_published_read_under_escaped_locale_places():
    old, new = (key.replace("'a'", "'a/b~'") for key in (OLD, NEW))
    a = app(ORIGINAL.replace("'a'", "'a/b~'"), {old: "Actif"})
    b = app(PUBLISHED.replace("'a'", "'a/b~'"), {new: "Actif"})
    places = tuple(place.replace("'a'", "'a~1b~0'") for place in PLACES)
    document = SimpleNamespace(kind="corpus", next_publish=(CHANGE,), column_choice_wording_places=places)

    def read(body):
        return {"source": {"status": 200, "body": json.dumps(body)},
                "currentVersion": {"status": 200}, "application": {"status": 200}}

    parts = {"a": {"apiReads": {"authored": read(b), "saved": read(a)}}, "b": {"apiReads": {"published": read(b)}}}
    records = SimpleNamespace(document="choices", configurations={"hq": SimpleNamespace(part=parts.get)}, blobs=None)
    sites = column_choice_wording.source_sites(document, records, "hq")
    rows = source.compare_sources("choices", a, b)
    assert changes.placed(document, changes.load()) == {CHANGE: places}
    assert len(rows) == 3
    assert changes.declared(document, "source", rows, sites=sites)[0] == rows
    parts["a"]["apiReads"].pop("saved")
    assert not changes.declared(document, "source", rows, sites=column_choice_wording.source_sites(
        document, records, "hq",
    ))[0]


def test_a_different_calculation_or_mapping_cannot_certify_equal_text():
    a = app(ORIGINAL, {OLD: "Actif"})
    other = app(PUBLISHED.replace("'a'", "'b'"), {NEW.replace("'a'", "'b'"): "Actif"})
    assert not declare(a, other, (*PLACES[:2], PLACES[2].replace("'a'", "'b'")))
    b = app(PUBLISHED, {NEW: "Actif"})
    option = b["modules"][0]["case_details"]["short"]["columns"][1]["enum"][0]
    option["value"]["en"] = "Pending"
    assert not declare(a, b)
    option.update(key="nova_text_0000000001", value={"en": "Active"})
    assert not declare(a, b)


@pytest.mark.parametrize("part,replacement", [
    ("case_short", "case_long"), ("case_short", "search_short"), ("_2.enum", "_1.enum"),
    ("knova_text_0000000000", "knova_text_0000000001"), ("m0.", "m1."),
])
def test_wrong_screen_position_option_or_menu_does_not_own_a_move(part, replacement):
    old, new = (key.replace(part, replacement) for key in (OLD, NEW))
    a, b = app(ORIGINAL, {old: "Actif"}), app(PUBLISHED, {new: "Actif"})
    places = (OWNER, f"/app/translations/fr/{old}", f"/app/translations/fr/{new}")
    assert not declare(a, b, places)
    if replacement == "search_short":
        for body in (a, b):
            body["modules"][0]["search_config"] = {"properties": [{"name": "stage"}]}
        assert len(declare(a, b, places)) == 3
        b["modules"][0]["search_config"].update(inline_search=True, auto_launch=True)
        assert not declare(a, b, places)
