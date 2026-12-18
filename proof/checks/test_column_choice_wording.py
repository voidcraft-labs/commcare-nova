"""A stored override follows one option, even if the new key already has text in HQ."""

import json
from dataclasses import replace
from types import SimpleNamespace

import pytest

from proof.checks import changes, column_choice_wording, source
from proof.checks.compare.build_files import compare_parsed_builds, parse_build_files
from proof.rules import RULES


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


def column(body):
    return body["modules"][0]["case_details"]["short"]["columns"][1]


def test_an_omitted_language_must_use_the_build_fallback_and_still_needs_its_own_disclosure():
    a, b = app(ORIGINAL, {OLD: "Actif"}), app(PUBLISHED, {NEW: "Actif"})
    labels = column(b)["enum"][0]["value"]
    labels["fr"] = "Active"
    moved = declare(a, b)
    assert len(moved) == 3
    assert [d.at for d in source.compare_sources("choices", a, b) if d not in moved] == [
        "/modules/0/case_details/short/columns/1/enum/0/value/fr",
    ]
    labels["fr"] = "Pending"
    assert not declare(a, b)
    labels["fr"] = "Active"
    for body in (a, b):
        body["langs"].append("es")
        column(body)["enum"][0]["value"]["es"] = "Activo"
        body["build_profiles"] = {"second": {"langs": ["es", "fr"]}}
    assert not declare(a, b)


@pytest.mark.parametrize("saved,printed", [(r"Act\nive", "Act\nive"), (r"Act\#ive", "Act#ive"), ("Actif\rrest", "Actif")])
def test_only_the_spelling_of_the_same_device_text_can_move(saved, printed):
    a, b = app(ORIGINAL, {OLD: saved, NEW: "Unused"}), app(PUBLISHED, {NEW: printed})
    moved = declare(a, b)
    assert len(moved) == 3
    assert {(row.before, row.after) for row in moved if row.at.startswith("/translations")} == {
        (saved, None), ("Unused", printed),
    }
    assert not declare(a, app(PUBLISHED, {NEW: printed + "!"}))
    assert not declare(app(ORIGINAL, {OLD: " " + saved}), b)
    assert not declare(app(ORIGINAL, {OLD: saved + "\rother=Injected"}), b)


def test_calculated_text_follows_the_bound_piece_through_a_remint():
    prior = ["nova_text_0000000000", "nova_text_0000000001"]
    current = ["case_text_" + c * 32 for c in "ab"]

    def stored(keys, order=(0, 1), literal="a"):
        field = f"if(_stage = '{literal}', ${keys[order[0]]}, ${keys[order[1]]})"
        key = f"m0.case_short.case_{field.replace('=', '')}_2.enum.k{keys[0]}"
        body = app(field, {key: "Actif"})
        column(body)["enum"] = [
            {"key": name, "value": {"en": label}} for name, label in zip(keys, ["Active", "Pending"], strict=True)
        ]
        return body, f"/app/translations/fr/{key}"

    a, old = stored(prior)
    b, new = stored(current)
    places = (OWNER, old, new)
    moved = declare(a, b, places)
    assert len(moved) == 5
    assert {d.at for d in moved if d.at.endswith("/key")} == {
        f"/modules/0/case_details/short/columns/1/enum/{i}/key" for i in range(2)
    }
    for missing in places:
        assert not declare(a, b, tuple(p for p in places if p != missing))
    for order in ((1, 0), (0, 0)):
        other, wrong = stored(current, order)
        assert not declare(a, other, (OWNER, old, wrong))
    column(b)["enum"][1]["value"]["en"] = "Inactive"
    assert not declare(a, b, places)
    b, new = stored(current)
    column(b)["enum"].reverse()
    assert not declare(a, b, places)
    # An identical literal can read differently after HQ's global substitution.
    a, old = stored(prior, literal=prior[0])
    b, new = stored(current, literal=prior[0])
    assert not declare(a, b, (OWNER, old, new))


def test_the_site_keeps_the_full_calculation_once_per_screen_even_with_many_overrides():
    def stored(start):
        keys = [f"case_text_{i:032x}" for i in range(start, start + 80)]
        field = "concat(" + ", ".join("$" + key for key in keys) + ")"
        body = app(field, {f"m0.case_short.case_{field}_2.enum.k{key}": "Actif" for key in keys})
        column(body)["enum"] = [{"key": key, "value": {"en": "Active"}} for key in keys]
        return body, field

    (a, original), (b, emitted) = stored(0), stored(80)
    evidence = json.dumps(column_choice_wording.move_sites(a, b).as_json()["column_choice_wording"])
    assert evidence.count(original) == evidence.count(emitted) == 2  # field and locale stem
    assert evidence.count("Actif") == 160  # both raw values per override


def _one_choice_build(field, key, *, companion=False, english="Active"):
    """HQ gives Case and Search separate locale ids for the same saved column."""
    keys = [key]
    if companion:
        other = "search_short" if ".case_short." in key else "case_short"
        keys.append(key.replace(key.split(".")[1], other))
    details, general, french = [], [], []
    for locale in sorted(keys):
        screen = locale.split(".")[1]
        name = locale.rsplit(".", 1)[1]
        function = field.replace("$", "$k")
        text = (f'<text><xpath function="{function}"><variable name="{name}">'
                f'<locale id="{locale}"/></variable></xpath></text>')
        details.append(f'<detail id="m0_{screen}"><field/><field><template>{text}</template>'
                       f'<sort type="string">{text}</sort></field></detail>')
        general.append(f"{locale}={english}\n")
        french.append(f"{locale}=Actif\n" if locale == key else f"{locale}=Active\n")
    return {
        "suite.xml": "<suite>" + "".join(details) + "</suite>",
        "default/app_strings.txt": "".join(general),
        "en/app_strings.txt": "".join(general),
        "fr/app_strings.txt": "".join(french),
    }


def _next_publish(a, b, before, after, places):
    document = SimpleNamespace(kind="corpus", next_publish=(CHANGE,), column_choice_wording_places=places)
    saved = column_choice_wording.move_sites(a, b)
    sites = changes.merged_sites(saved, column_choice_wording.build_sites(before, after, saved))
    replay = changes.Sites.from_json(json.loads(json.dumps(sites.as_json())))
    parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
    rows = compare_parsed_builds(*parsed, check="proof2", document="choices")
    return rows, changes.declared(document, "proof2", rows, sites=replay)[0]


@pytest.mark.parametrize("target", ["case_short", "search_short"])
def test_case_and_search_share_only_the_same_disclosed_physical_field(target):
    old, new = (key.replace("case_short", target) for key in (OLD, NEW))
    other = "search_short" if target == "case_short" else "case_short"
    companion = new.replace(target, other)
    a, b = app(ORIGINAL, {old: "Actif"}), app(PUBLISHED, {new: "Actif"})
    for body in (a, b):
        body["modules"][0]["search_config"] = {"properties": [{"name": "stage"}]}
    before = _one_choice_build(ORIGINAL, old, companion=True)
    after = _one_choice_build(PUBLISHED, new, companion=True)
    places = (OWNER, f"/app/translations/fr/{old}", f"/app/translations/fr/{new}")
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == 16  # Template and sort on each screen, two keys per screen in three locales.
    assert held == rows
    for wrong in (tuple(p.replace(target, other) for p in places),
                  (OWNER.replace("columns/1", "columns/0"), *places[1:])):
        assert not _next_publish(a, b, before, after, wrong)[1]

    # The overridden screen cannot cover a change to the ordinary screen.
    fr = "fr/app_strings.txt"
    altered = {**after, fr: after[fr].replace(f"{companion}=Active", f"{companion}=Changed")}
    assert not _next_publish(a, b, before, altered, places)[1]
    shadow = {**before, fr: before[fr] + f"{companion}=Dormant\n"}
    assert not _next_publish(a, b, shadow, after, places)[1]
    head, marker, rest = after["suite.xml"].partition(f'<detail id="m0_{other}">')
    detail, tail = rest.split("</detail>", 1)
    template, sort = detail.split("<sort")
    for drift in (
        detail.replace("'a'", "'b'", 1), detail.replace("<field/>", ""),
        template + "<sort" + sort.replace("'a'", "'b'"),
        template + "<sort" + sort.replace(companion, new),
    ):
        altered = {**after, "suite.xml": head + marker + drift + "</detail>" + tail}
        assert not _next_publish(a, b, before, altered, places)[1]


def _check_separate_removal(a, b, before, after, places, removed, text):
    """The old empty key or unused destination belongs to a different disclosure from the active move."""
    unused = changes.UNUSED_TRANSLATIONS
    source_rows = source.compare_sources("choices", a, b)
    parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
    rows = compare_parsed_builds(*parsed, check="proof2", document="choices")

    def evidence(initial):
        saved = column_choice_wording.move_sites(a, b)
        sites = changes.merged_sites(saved, column_choice_wording.build_sites(initial, after, saved))
        return changes.Sites.from_json(json.loads(json.dumps(sites.as_json())))

    sites = evidence(before)
    pointer = f"/app/translations/{removed}"
    exact = (pointer, "/menu/0")
    first = SimpleNamespace(id="choices", hq_authored=True, first_publish_places=((CHANGE, places), (unused, exact)))
    next_read = SimpleNamespace(
        id="choices", kind="corpus", next_publish=(CHANGE, unused),
        column_choice_wording_places=places, unused_translation_key_places=exact,
    )
    assert changes.placed(first, changes.load()) == changes.placed(next_read, changes.load())
    removed_row, = [row for row in source_rows if f"/app{row.at}" == pointer]
    assert (removed_row.before, removed_row.kind, removed_row.after) == (text, "removed", None)
    assert changes.declared(first, "source", [removed_row], sites=sites) == ([removed_row], {unused})
    assert not changes.declared(first, "source", [replace(removed_row, before="Other")], sites=sites)[0]
    assert changes.declared(first, "source", source_rows, sites=sites) == (source_rows, {CHANGE, unused})
    for document in (first, next_read):
        assert changes.declared(document, "proof2", rows, sites=sites) == (rows, {CHANGE, unused})
        checked = {"proof1": [], "proof2": rows, "proof3": []}
        if document is first:
            checked["source"] = source_rows
        assert not changes.differences(document, checked, readers=(), sites=sites)
    # The menu, a sibling key, or the right pointer under the wrong entry
    # cannot take the place of the exact unused-key disclosure.
    for wrong in (("/menu/0",), (pointer + "-elsewhere", "/menu/0")):
        first.first_publish_places = ((CHANGE, (*places, pointer)), (unused, wrong))
        next_read.unused_translation_key_places = wrong
        assert not changes.declared(first, "source", [removed_row], sites=sites)[0]
        assert not changes.declared(next_read, "proof2", rows, sites=sites)[0]
    next_read.unused_translation_key_places = exact
    if text:
        fr = "fr/app_strings.txt"
        for changed in (before[fr].replace(f"={text}\n", "=Other\n"), before[fr].replace(f"{removed[3:]}={text}\n", "")):
            assert not changes.declared(next_read, "proof2", rows, sites=evidence({**before, fr: changed}))[0]
    return rows


def test_search_override_and_dormant_case_key_need_their_own_disclosures():
    old, new = (key.replace("case_short", "search_short") for key in (OLD, NEW))
    a = app(ORIGINAL, {old: "Actif", new: "Unused", NEW: "Also unused"})
    b = app(PUBLISHED, {new: "Actif"})
    for body in (a, b):
        body["modules"][0]["search_config"] = {"properties": [{"name": "stage"}]}
    before = _one_choice_build(ORIGINAL, old, companion=True)
    after = _one_choice_build(PUBLISHED, new, companion=True)
    for lang in ("fr", "default"):
        before[f"{lang}/app_strings.txt"] += f"{new}=Unused\n{NEW}=Also unused\n"
    places = (OWNER, f"/app/translations/fr/{old}", f"/app/translations/fr/{new}")
    rows = _check_separate_removal(a, b, before, after, places, f"fr/{NEW}", "Also unused")
    assert len(rows) == 16


@pytest.mark.parametrize("stem", [OLD, NEW])
def test_an_unconfigured_option_keeps_its_own_unused_key_disclosure(stem):
    stale = stem[:-1] + "1"
    a = app(ORIGINAL, {OLD: "Actif", stale: "Unused option"})
    b = app(PUBLISHED, {NEW: "Actif"})
    sites = column_choice_wording.move_sites(a, b)
    rows = source.compare_sources("choices", a, b)
    removed, = [row for row in rows if row.at == f"/translations/fr/{stale}"]
    unused = changes.UNUSED_TRANSLATIONS

    def accepted(row, pointer):
        first = SimpleNamespace(hq_authored=True, first_publish_places=((CHANGE, PLACES), (unused, (pointer,))))
        return changes.declared(first, "source", [row], sites=sites)[0]

    assert accepted(removed, f"/app{removed.at}") == [removed]
    assert not accepted(removed, f"/app{removed.at}-other")
    # Sharing a stem does not excuse removing an actual choice in a
    # language that supplied no override.
    current = replace(removed, at=f"/translations/en/{stem}")
    assert not accepted(current, f"/app{current.at}")


def test_an_empty_assignment_is_unused_beside_an_active_move_in_another_language():
    a = app(ORIGINAL, {OLD: "Actif"}, {OLD: ""})
    b = app(PUBLISHED, {NEW: "Actif"})
    before = _one_choice_build(ORIGINAL, OLD)
    after = _one_choice_build(PUBLISHED, NEW)
    rows = _check_separate_removal(a, b, before, after, PLACES, f"en/{OLD}", "")
    assert len(rows) == 8


def test_next_publish_requires_both_paths_of_every_active_override():
    english = "Active on list"
    a = app(ORIGINAL, {OLD: "Actif"}, {OLD: english})
    b = app(PUBLISHED, {NEW: "Actif"}, {NEW: english})
    before = _one_choice_build(ORIGINAL, OLD, english=english)
    after = _one_choice_build(PUBLISHED, NEW, english=english)
    places = (*PLACES, f"/app/translations/en/{OLD}", f"/app/translations/en/{NEW}")
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == 8 and held == rows
    assert not _next_publish(a, b, before, after, PLACES)[1]
    for missing in places[1:]:
        assert not _next_publish(a, b, before, after, tuple(p for p in places if p != missing))[1]


def test_three_argument_cond_keeps_the_same_label_through_a_remint():
    def stored(field, piece):
        key = f"m0.case_short.case_{field.replace('=', '')}_2.enum.k{piece}"
        body = app(field, {key: "Actif"})
        column(body)["enum"][0]["key"] = piece
        return body, key

    original = "cond(_stage = 'a', $nova_text_0000000000, _stage)"
    piece = "case_text_" + "a" * 32
    published = f"if(_stage = 'a', ${piece}, _stage)"
    a, old = stored(original, "nova_text_0000000000")
    b, new = stored(published, piece)
    places = (OWNER, f"/app/translations/fr/{old}", f"/app/translations/fr/{new}")
    assert len(declare(a, b, places)) == 4
    before = _one_choice_build(original, old)
    after = _one_choice_build(published, new)
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == 12 and held == rows  # Function, variable and locale id twice, plus three pairs of strings.
    for changed in (published.replace("'a'", "'b'"), published.replace(", _stage)", ", 'different')"),
                    f"if(_stage = 'a', _stage, ${piece})"):
        different, wrong = stored(changed, piece)
        disclosed = (*places[:2], f"/app/translations/fr/{wrong}")
        assert not declare(a, different, disclosed)
        assert not _next_publish(a, different, before, _one_choice_build(changed, wrong), disclosed)[1]


@pytest.mark.parametrize("profile", [None, "default-profile"])
@pytest.mark.parametrize("ordered,remint,shadow", [
    (False, False, None), (True, False, None), (True, False, "Actif"), (True, True, "Dormant  "),
])
def test_the_suite_and_every_effective_locale_must_follow_the_same_choice(profile, ordered, remint, shadow):
    # The override of the first option moves the whole column's locale keys.
    # A remint reverses the lexical order of the names, not the order of the options.
    prior = ["nova_text_0000000000", "nova_text_0000000001"]
    current = ["case_text_" + c * 32 for c in "ba"] if remint else prior

    def stored(field, keys):
        field = field.replace(", stage)", ", $nova_text_0000000001)")
        for old, new in zip(prior, keys, strict=True):
            field = field.replace(old, new)
        stem = f"m0.case_short.case_{field.replace('=', '')}_2.enum."
        body = app(field, {stem + "k" + keys[0]: "Actif"})
        column(body)["enum"] = [
            {"key": key, "value": {"en": label}} for key, label in zip(keys, ["Active", "Pending"], strict=True)
        ]
        return body, stem

    def build(body, stem, *, pending="Pending", dormant=None):
        expression = column(body)["field"].replace("$", "$k")
        names = ["k" + entry["key"] for entry in column(body)["enum"]]

        def text(order):
            variables = "".join(f'<variable name="{name}"><locale id="{stem}{name}"/></variable>' for name in order)
            return f'<text><xpath function="{expression}">{variables}</xpath></text>'

        sort = f'<sort type="string">{text(names)}</sort>' if ordered else ""
        suite = (f'<suite><detail id="m0_case_short"><field/><field><template>{text(sorted(names))}</template>'
                 f'{sort}</field></detail></suite>')
        prefix = f"{profile}/" if profile else ""
        extra = f"{destination}={dormant}\n" if dormant is not None else ""
        return {
            prefix + "suite.xml": suite,
            prefix + "default/app_strings.txt": f"{stem}{names[0]}=Active\n{stem}{names[1]}={pending}\n{extra}",
            prefix + "fr/app_strings.txt": f"{stem}{names[0]}=Actif\n{extra}",
            prefix + "en/app_strings.txt": f"{stem}{names[0]}=Active\n",
        }

    a, old = stored(ORIGINAL, prior)
    b, new = stored(PUBLISHED, current)
    destination = new + "k" + current[0]
    if shadow is not None:
        a["translations"]["fr"][destination] = shadow
    before, after = build(a, old, dormant=shadow), build(b, new)
    places = (OWNER, f"/app/translations/fr/{old}k{prior[0]}", f"/app/translations/fr/{destination}")
    saved = column_choice_wording.move_sites(a, b)
    parsed = [parse_build_files(files, rules=RULES, profile_id=profile) for files in (before, after)]
    rows = compare_parsed_builds(*parsed, check="proof2", document="choices")
    # Two locale ids per block, plus its function and two names for a remint.
    # Four keys per effective language unless the alias already says the same thing.
    assert len(rows) == (1 + ordered) * (2 + 3 * remint) + 12 - (shadow == "Actif")
    if remint:
        assert any(row.at == f"/translations/fr/{destination}" and row.before == "Dormant  "
                   for row in declare(a, b, places))
        assert any(row.at == f"/{destination}" and row.before == "Dormant" for row in rows)
        register = next(change for change in changes.load() if change.change == CHANGE)
        for row in register.rows:
            if row.check == "proof2":
                assert any(row.matches(diff) for diff in rows), row

    def held(files, disclosed=places, differences=rows, *, initial=before, source_sites=saved):
        document = SimpleNamespace(hq_authored=True, first_publish_places=((CHANGE, disclosed),))
        built = column_choice_wording.build_sites(initial, files, source_sites, profile=profile)
        sites = changes.merged_sites(source_sites, built)
        replay = changes.Sites.from_json(json.loads(json.dumps(sites.as_json())))
        return changes.declared(document, "proof2", differences, sites=replay)[0]

    assert held(after) == rows
    if remint and profile is None:
        # This other choice has a dormant destination and no active override
        # of its own, even though its sibling is actively moving.
        sibling = new + "k" + current[1]
        a["translations"]["fr"][sibling] = "Unused option"
        initial = dict(before)
        for lang in ("fr", "default"):
            initial[f"{lang}/app_strings.txt"] += f"{sibling}=Unused option\n"
        _check_separate_removal(a, b, initial, after, places, f"fr/{sibling}", "Unused option")
        del a["translations"]["fr"][sibling]
    for missing in places:
        assert not held(after, tuple(p for p in places if p != missing))
    assert not held(build(b, new, pending="Unknown"))
    assert not held(after, initial=build(a, old, dormant="Unwitnessed"))
    if shadow is not None:
        # Inherited text is legitimate. An explicit assignment of the same
        # text in English has no corresponding source shadow.
        en = next(path for path in before if path.endswith("en/app_strings.txt"))
        explicit = {**before, en: before[en] + f"{destination}={shadow}\n"}
        assert not held(after, initial=explicit)
        a["translations"]["en"][destination] = shadow
        both = column_choice_wording.move_sites(a, b)
        disclosed = (*places, f"/app/translations/en/{destination}")
        assert not held(after, initial=explicit, source_sites=both)
        assert held(after, disclosed, initial=explicit, source_sites=both) == rows
        # The right dormant text under another language is no witness for French.
        del a["translations"]["fr"][destination]
        wrong = column_choice_wording.move_sites(a, b)
        assert not held(after, disclosed, source_sites=wrong)
    path = next(name for name in after if name.endswith("suite.xml"))
    suite = after[path]
    first, second = ("k" + key for key in current)
    for altered in (
        suite.replace("'a'", "'b'", 1), suite.replace("case_short", "case_long"),
        suite.replace("<field/>", ""), suite.replace(f'name="{second}"', 'name="other"', 1),
        suite.replace(f'.enum.{second}"', f'.enum.{first}"', 1),
    ):
        assert not held({**after, path: altered})
    if ordered:
        template, separator, rest = suite.partition("<sort")
        one, two = (f'<variable name="{name}"><locale id="{new}{name}"/></variable>' for name in (first, second))
        for drift in (
            rest.replace("'a'", "'b'"), rest.replace(one + two, two + one),
            rest.replace(f'.enum.{second}"', f'.enum.{first}"'), rest.replace('type="string"', 'type="int"'),
            rest.replace("$" + first, "$" + second),
        ):
            assert not held({**after, path: template + separator + drift})
        assert not held({**after, path: template + rest.split("</sort>")[1]})
    for row in rows:
        assert not held(after, differences=[replace(row, before="Wrong")])
        assert not held(after, differences=[replace(row, after="Wrong")])
        assert not held(after, differences=[replace(row, artifact="elsewhere/" + row.artifact)])
        if row.artifact == path:
            assert not held(after, differences=[replace(row, at=row.at.replace("field[2]", "field[1]"))])
