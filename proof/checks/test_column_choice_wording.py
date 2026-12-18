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
    index = column_choice_wording.WordingIndex(PLACES, column_choice_wording.move_sites(a, b))
    for row in rows:
        assert not column_choice_wording.holds(replace(row, after="Different"), index)
        assert not column_choice_wording.holds(replace(row, check="proof2"), index)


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
    # HQ replaces "few" in a literal even when the field never reads $few.
    a, old = stored(["many", "few"], order=(0, 0), literal="few")
    b, new = stored(current, order=(0, 0), literal="kfew")
    assert len(declare(a, b, (OWNER, old, new))) == 5
    wrong, changed = stored(current, order=(0, 0), literal="few")
    assert not declare(a, wrong, (OWNER, old, changed))


@pytest.mark.parametrize("suffix_only", [False, True])
def test_unreferenced_labels_still_need_their_own_variable_locale_and_text(suffix_only):
    def example(first, other, *, read_other=False):
        field = f"if(_stage = 'a', ${other if read_other else first}, _stage)"
        stem = f"m0.case_short.case_{field.replace('=', '')}_2.enum."
        used, unused = stem + "k" + first, stem + "k" + other
        overrides = {used: "Actif"}
        if suffix_only:
            overrides[unused] = "Autre"
        body = app(field, overrides)
        column(body)["enum"] = [
            {"key": first, "value": {"en": "Active"}}, {"key": other, "value": {"en": "Other"}},
        ]
        files = _one_choice_build(field, used)
        variable = f'<variable name="k{other}"><locale id="{unused}"/></variable>'
        files["suite.xml"] = files["suite.xml"].replace("</xpath>", variable + "</xpath>")
        for lang in ("en", "default", "fr"):
            text = "Autre" if lang == "fr" and suffix_only else "Other"
            files[f"{lang}/app_strings.txt"] += f"{unused}={text}\n"
        return body, files, f"/app/translations/fr/{unused if suffix_only else used}"

    first, other = "nova_text_0000000000", "nova_text_0000000001"
    a, before, old = example(first if suffix_only else "many", "other")
    b, after, new = example(first, other)
    places = (OWNER, old, new)
    source_rows = source.compare_sources("choices", a, b)
    assert len(source_rows) == (3 if suffix_only else 5)
    assert declare(a, b, places) == source_rows
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == (10 if suffix_only else 22) and held == rows
    assert not _next_publish(a, b, before, after, places[:2])[1]
    different, _, destination = example(first, other, read_other=True)
    assert not declare(a, different, (OWNER, old, destination))
    for lang in ("en", "fr"):
        path = f"{lang}/app_strings.txt"
        wrong = after[path].replace("Other", "Changed").replace("Autre", "Changed")
        assert not _next_publish(a, b, before, {**after, path: wrong}, places)[1]
    xml = after["suite.xml"]
    for wrong in (
        xml.replace(f'name="k{other}"', f'name="k{first}"', 1),
        xml.replace(f".enum.k{other}", f".enum.k{first}", 1),
        xml.replace(f"$k{first}", f"$k{other}"),
    ):
        assert not _next_publish(a, b, before, {**after, "suite.xml": wrong}, places)[1]
    column(b)["enum"][1]["value"]["en"] = "Different"
    assert not declare(a, b, places)
    column(b)["enum"][1]["value"]["en"] = "Other"
    column(b)["enum"].pop()
    assert not declare(a, b, places)


def test_the_site_keeps_the_full_calculation_once_per_screen_even_with_many_overrides(monkeypatch):
    count = 80

    def stored(start):
        keys = [f"case_text_{i:032x}" for i in range(start, start + count)]
        field = "concat(" + ", ".join("$" + key for key in keys) + ")"
        body = app(field, {f"m0.case_short.case_{field}_2.enum.k{key}": "Actif" for key in keys})
        column(body)["enum"] = [{"key": key, "value": {"en": "Active"}} for key in keys]
        return body, field

    (a, original), (b, emitted) = stored(0), stored(count)
    a["translations"]["en"] = dict.fromkeys(a["translations"]["fr"], "")
    sites = column_choice_wording.move_sites(a, b)
    evidence = json.dumps(sites.as_json()["column_choice_wording"])
    assert evidence.count(original) == evidence.count(emitted) == 2  # field and locale stem
    assert evidence.count("Actif") == 2 * count  # both raw values per override

    # Each full locale key contains the whole calculation. Count those escapes and the
    # variable lookups, including index construction, across every changed and unused key.
    rows = source.compare_sources("choices", a, b)
    assert len(rows) == 4 * count + 1  # field, reminted keys, two French paths, one empty English path
    places = (OWNER, *(f"/app/translations/fr/{key}" for body in (a, b) for key in body["translations"]["fr"]))
    unused = tuple(f"/app/translations/en/{key}" for key in a["translations"]["en"])
    document = SimpleNamespace(hq_authored=True, first_publish_places=(
        (CHANGE, places), (changes.UNUSED_TRANSLATIONS, unused),
    ))
    escapes = variables = 0
    escape, variable = column_choice_wording.pointer_token, column_choice_wording._variable

    def counted_escape(key):
        nonlocal escapes
        if ".enum." in key:
            escapes += 1
        return escape(key)

    def counted_variable(key):
        nonlocal variables
        variables += 1
        return variable(key)

    monkeypatch.setattr(column_choice_wording, "pointer_token", counted_escape)
    monkeypatch.setattr(column_choice_wording, "_variable", counted_variable)
    assert changes.declared(document, "source", rows, sites=sites) == (rows, {CHANGE, changes.UNUSED_TRANSLATIONS})
    assert escapes <= 4 * count
    assert variables <= 4 * count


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


@pytest.mark.parametrize("field,formula", [
    ("village", "village"),
    ("parent/village", "instance('casedb')/casedb/case[@case_id = current()/index/parent]/village"),
    ("user/step/name", "instance('casedb')/casedb/case[@case_type = 'commcare-user']"
                       "[hq_user_id = instance('commcaresession')/session/context/userid]/case_name"),
])
def test_property_translatable_text_keeps_its_own_case_read_and_labels(field, formula):
    def example(raw, key, calculated):
        locale = f"m0.case_short.case_{raw.replace('=', '')}_2.enum.k{key}"
        body = app(raw, {}, {locale: "Northern"})
        column(body).update(useXpathExpression=calculated,
                            enum=[{"key": key, "value": {"en": "North", "fr": "Actif"}}])
        return body, locale, "/app/translations/en/" + locale.replace("/", "~1")

    piece = "case_text_" + "a" * 32
    a, old, origin = example(field, "north", False)
    b, new, destination = example(formula, piece, True)
    places = (OWNER, origin, destination)
    # The locale keeps the raw path, while HQ substitutes into its property XPath.
    native = formula.replace(" = ", "=")
    before = _one_choice_build(native, old, english="Northern")
    after = _one_choice_build(formula, new, english="Northern")
    moved = declare(a, b, places)
    assert {d.at for d in moved if d.at.startswith("/translations/")} == {origin[4:], destination[4:]}, moved
    # The flag belongs to the column conversion, independently of its translation overrides.
    compared = source.compare_sources("choices", a, b)
    flags = [d for d in compared if d not in moved]
    without = source.compare_sources("choices", {**a, "translations": {}}, {**b, "translations": {}})
    assert flags and flags == [d for d in without if d.at.endswith("/useXpathExpression")]
    if "/" in field:
        legacy = (changes.LEGACY_RELATED_CASE_TEXT, (OWNER.removesuffix("/field"),))
        document = SimpleNamespace(hq_authored=True, first_publish_places=((CHANGE, places), legacy))
        held, ids = changes.declared(document, "source", compared, sites=column_choice_wording.move_sites(a, b))
        assert held == compared and ids == {CHANGE, changes.LEGACY_RELATED_CASE_TEXT}
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == 10 and held == rows, rows
    assert not declare(a, b, places[:2])
    assert not _next_publish(a, b, before, after, places[1:])[1]

    # Matching text cannot hide a different property or an unrelated sort.
    other, _, changed = example(formula + "_other", piece, True)
    assert not declare(a, other, (OWNER, origin, changed))
    template, sort = before["suite.xml"].split("<sort")
    wrong = template + "<sort" + sort.replace(f'function="{native}"', 'function="other"')
    assert not _next_publish(a, b, {**before, "suite.xml": wrong}, after, places)[1]
    column(b)["useXpathExpression"] = False
    assert not declare(a, b, places)
    if "/" in field:
        column(b)["useXpathExpression"] = True
        for body in (a, b):
            body["modules"][0]["search_config"] = {"properties": [{"name": "stage"}]}
        assert not declare(a, b, places)


def test_a_formula_is_not_a_saved_property():
    a, b = app(ORIGINAL, {OLD: "Actif"}), app(PUBLISHED, {NEW: "Actif"})
    column(a)["useXpathExpression"] = False
    assert not declare(a, b)


def test_distance_order_keeps_the_physical_property_and_remints_only_the_label():
    distance = "if(notes = '', 2147483647, round(distance(notes, here())))"

    def example(key):
        locale = f"m0.case_short.case_notes_2.enum.k{key}"
        body = app("notes", {locale: "Actif"})
        column(body)["useXpathExpression"] = False
        column(body)["enum"][0]["key"] = key
        body["modules"][0]["case_details"]["short"]["sort_elements"] = [
            {"field": "notes", "type": "distance", "direction": "ascending", "blanks": "first"},
        ]
        files = _one_choice_build("notes", locale)
        template, sort = files["suite.xml"].split("<sort")
        files["suite.xml"] = (template + '<sort order="1" direction="ascending" blanks="first"'
                              + sort.replace('function="notes"', f'function="{distance}"'))
        return body, files, f"/app/translations/fr/{locale}"

    a, before, old = example("visit")
    b, after, new = example("case_text_" + "a" * 32)
    places = (OWNER, old, new)
    compared = source.compare_sources("choices", a, b)
    assert len(compared) == 3 and declare(a, b, places) == compared, compared
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == 10 and held == rows, rows
    for wrong in (distance.replace("notes", "other"), "notes"):
        altered = {**after, "suite.xml": after["suite.xml"].replace(distance, wrong)}
        assert not _next_publish(a, b, before, altered, places)[1]
    shifted = [{**files, "suite.xml": files["suite.xml"].replace('order="1"', 'order="2"')}
               for files in (before, after)]
    assert not _next_publish(a, b, *shifted, places)[1]
    b["modules"][0]["case_details"]["short"]["sort_elements"][0]["field"] = "other"
    assert not declare(a, b, places)


def _check_registered_rows(rows, *, tabbed):
    register = next(change for change in changes.load() if change.change == CHANGE)
    for row in register.rows:
        if row.check == "proof2" and ("/detail[*]/" in row.path) == tabbed:
            assert any(row.matches(diff) for diff in rows), row


def test_judging_independent_columns_reads_the_evidence_a_bounded_number_of_times():
    menus = range(24)

    def example(field, key, empty=False):
        keys = [key.replace("m0.", f"m{i}.") for i in menus]
        body = app(field, dict.fromkeys(keys, "Actif"), dict.fromkeys(keys, "") if empty else {})
        body["modules"] *= len(menus)
        files = _one_choice_build(field, key)
        for path, content in files.items():
            if path == "suite.xml":
                content = content.removeprefix("<suite>").removesuffix("</suite>")
            files[path] = "".join(content.replace("m0", f"m{i}") for i in menus)
        files["suite.xml"] = "<suite>" + files["suite.xml"] + "</suite>"
        return body, files

    class Counted(dict):
        visits = 0

        def items(self):
            for item in super().items():
                self.visits += 1
                yield item

        def get(self, *args):
            self.visits += 1
            return super().get(*args)

    a, before = example(ORIGINAL, OLD, empty=True)
    b, after = example(PUBLISHED, NEW)
    saved = column_choice_wording.move_sites(a, b)
    sites = changes.merged_sites(saved, column_choice_wording.build_sites(before, after, saved))
    replay = changes.Sites.from_json(json.loads(json.dumps(sites.as_json())))
    records = Counted(replay.column_choice_wording)
    sites = replace(replay, column_choice_wording=records)
    places = tuple(p.replace("/menu/0/", f"/menu/{i}/").replace("m0.", f"m{i}.") for i in menus for p in PLACES)
    unused = tuple(p for i in menus for p in (f"/menu/{i}", f"/app/translations/en/{OLD.replace('m0.', f'm{i}.')}"))
    document = SimpleNamespace(id="choices", hq_authored=True, first_publish_places=(
        (CHANGE, places), (changes.UNUSED_TRANSLATIONS, unused),
    ))
    parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
    rows = {
        "source": source.compare_sources("choices", a, b),
        "proof2": compare_parsed_builds(*parsed, check="proof2", document="choices"),
    }
    assert len(rows["source"]) == 4 * len(menus) and len(rows["proof2"]) == 8 * len(menus)
    for check, observed in rows.items():
        records.visits = 0
        assert changes.declared(document, check, observed, sites=sites)[0] == observed
        # A few complete passes per judgment and a few direct lookups per row.
        assert records.visits <= 4 * len(records) + 5 * len(observed)
    records.visits = 0
    assert not changes.differences(document, rows, readers=(), sites=sites)
    assert records.visits <= 4 * len(records) + 5 * sum(map(len, rows.values()))


def _details_example(field, key, piece, *, tabbed, nodeset=""):
    body = app(field, {key: "Actif"})
    column(body)["enum"][0]["key"] = piece
    details = body["modules"][0]["case_details"]
    detail = details["long"] = details.pop("short")
    detail["display"] = "long"
    files = _one_choice_build(field, key)
    suite = files["suite.xml"]
    if tabbed:
        tab = {"starting_index": 1, "header": {"en": "Village"}}
        detail["tabs"] = [{"starting_index": 0, "header": {"en": "Name"}}, tab]
        if nodeset:
            tab.update(has_nodeset=True, nodeset_case_type="village")
        suite = suite.replace(
            "<field/>",
            '<detail><title><text><locale id="m0.case_long.tab.1.title"/></text></title><field/></detail>'
            f'<detail{nodeset}><title><text><locale id="m0.case_long.tab.2.title"/></text></title>',
        ).replace("</suite>", "</detail></suite>")
    if not nodeset:
        suite = suite.split("<sort")[0] + suite.split("</sort>")[1]
    files["suite.xml"] = suite
    return body, files


@pytest.mark.parametrize("short,long,formula", [
    ("external_id", "external-id", "external_id"),
    ("date-opened", "date_opened", "date_opened"),
    ("parent/name", "parent/case_name", "instance('casedb')/casedb/case[@case_id=current()/index/parent]/case_name"),
])
def test_distance_alias_uses_the_same_walk_and_the_stored_details_word(short, long, formula):
    def example(key, *, results=False):
        old = f"m0.case_long.case_{long}_2.enum.k{key}"
        result = f"m0.case_short.case_{short}_2.enum.k{key}"
        body, files = _details_example(formula, old, key, tabbed=False)
        details = body["modules"][0]["case_details"]
        entry = details["long"]["columns"][1]
        entry.update(field=long, useXpathExpression=False)
        details["short"] = {
            "columns": [{"field": "name"}, {**entry, "field": short}],
            "sort_elements": [{"field": short, "type": "distance"}],
        }
        companion = _one_choice_build(formula, result)
        template, sort = companion["suite.xml"].split("<sort")
        distance = f"if({formula} = '', 2147483647, round(distance({formula}, here())))"
        suite = template + '<sort order="1"' + sort.replace(f'function="{formula}"', f'function="{distance}"')
        files["suite.xml"] = suite.removesuffix("</suite>") + files["suite.xml"].removeprefix("<suite>")
        for language in ("default", "en", "fr"):
            files[f"{language}/app_strings.txt"] += f"{result}=Active\n"
        if results:
            body["translations"]["fr"] = {result: "Actif"}
            files["fr/app_strings.txt"] = f"{old}=Active\n{result}=Actif\n"
            old = result
        return body, files, "/app/translations/fr/" + old.replace("/", "~1")

    a, before, origin = example("visit")
    b, after, target = example("case_text_" + "a" * 32)
    places = (OWNER.replace("short", "long"), origin, target)
    compared = source.compare_sources("choices", a, b)
    assert len(compared) == 4 and declare(a, b, places) == compared, compared
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == 18 and held == rows, rows
    assert not declare(a, b, (OWNER, origin, target))
    x, _, old = example("visit", results=True)
    y, _, new = example("case_text_" + "a" * 32, results=True)
    reverse = (OWNER, old, new)
    assert declare(x, y, reverse) == source.compare_sources("choices", x, y)
    assert not declare(x, y, (places[0], old, new))
    # The peer can certify a reminted key, never a second override without its own owner.
    for peer, active in ((x, a), (y, b)):
        peer["translations"]["fr"].update(active["translations"]["fr"])
    assert not declare(x, y, (*reverse, origin, target))
    assert declare(x, y, (*reverse, *places)) == source.compare_sources("choices", x, y)
    altered = {**before, "suite.xml": before["suite.xml"].replace(f"distance({formula},", "distance(other,")}
    assert not _next_publish(a, b, altered, after, places)[1]
    # HQ joins a sort by the exact stored Results word, before it expands aliases.
    detail = a["modules"][0]["case_details"]["short"]
    detail["sort_elements"][0]["field"] = long
    assert not declare(a, b, places)
    detail["sort_elements"][0]["field"] = short
    results = [body["modules"][0]["case_details"]["short"] for body in (a, b)]
    for result in results:
        result["columns"].append({**result["columns"][1], "field": long})
        result["sort_elements"].append({"field": long, "type": "distance"})
    assert not declare(a, b, places)  # Two distance fields could supply the same label.
    for result in results:
        result["columns"].pop()
        result["sort_elements"].pop()
        result["columns"][1]["header"] = {"en": "Other"}
    assert not declare(a, b, places)
    for result in results:
        result["columns"][1].pop("header")
        result["sort_elements"][0]["field"] = result["columns"][1]["field"] = "other/" + short
    assert not declare(a, b, places)


@pytest.mark.parametrize("tabbed,remint", [(False, False), (True, False), (True, True)])
def test_filter_columns_count_in_saved_keys_but_never_in_built_details_fields(tabbed, remint):
    published = "nova_text_0000000000"
    saved = "active" if remint else published
    field = PUBLISHED.replace(published, saved)
    new = NEW.replace("case_short", "case_long")
    old = new.replace("_2.enum.", "_3.enum.").replace(published, saved)
    a, before = _details_example(field, old, saved, tabbed=tabbed)
    b, after = _details_example(PUBLISHED, new, published, tabbed=tabbed)
    detail = a["modules"][0]["case_details"]["long"]
    detail["columns"].insert(1, {"model": "case", "field": "dob", "format": "filter"})
    if tabbed:
        detail["tabs"][1]["starting_index"] = 2
    owner = "/menu/0/case_details/long/columns/2/field"
    places = (owner, f"/app/translations/fr/{old}", f"/app/translations/fr/{new}")
    # The stored arrays differ at this index. Only the two translations belong to the wording move.
    accepted = declare(a, b, places)
    assert {(row.at, row.kind) for row in accepted} == {
        (f"/translations/fr/{old}", "removed"), (f"/translations/fr/{new}", "added"),
    }
    if remint:
        index = column_choice_wording.WordingIndex(places, column_choice_wording.move_sites(a, b))
        for leaf, x, y in (("field", field, PUBLISHED), ("enum/0/key", saved, published)):
            stale = replace(accepted[0], at=f"/modules/0/case_details/long/columns/2/{leaf}",
                            kind="changed", before=x, after=y)
            assert not column_choice_wording.holds(stale, index)
    rows, held = _next_publish(a, b, before, after, places)
    assert len(rows) == 7 + 2 * remint and held == rows
    wrong_owner = (owner.replace("/2/", "/1/"), *places[1:])
    assert not _next_publish(a, b, before, after, wrong_owner)[1]
    shifted = before["suite.xml"].replace("<field><template>", "<field/><field><template>")
    assert not _next_publish(a, b, {**before, "suite.xml": shifted}, after, places)[1]
    if tabbed:
        tabs = detail.pop("tabs")
        assert not declare(a, b, places)
        detail["tabs"] = tabs
    detail["columns"][1]["format"] = "plain"
    assert not declare(a, b, places)


def _notes_key(i, option="a"):
    return f"m0.case_long.case_notes_{i}.enum.k{option}"


def _shifted_notes(overrides, *, second_option=False):
    def example(start):
        columns = [{"field": "name"}]
        if start == 3:
            columns.append({"model": "case", "format": "filter", "field": "dob"})
        translations, general, french = {}, [], []
        fields = ["<field/>"]
        for i, override in enumerate(overrides):
            locale = _notes_key(i + start)
            if override:
                translations[locale] = override
            label = f"Option {i}"
            columns.append({
                "model": "case", "field": "notes", "format": "enum", "header": {"en": f"Notes {i}"},
                "enum": [{"key": "a", "value": {"en": label}}],
            })
            general.append(f"{locale}={label}\n")
            french.append(f"{locale}={override or label}\n")
            choices = "if(selected(notes, 'a'), $ka, '')"
            variables = f'<variable name="ka"><locale id="{locale}"/></variable>'
            if i == 1 and second_option:
                other = _notes_key(i + start, "b")
                columns[-1]["enum"].append({"key": "b", "value": {"en": "Other"}})
                general.append(f"{other}=Other\n")
                french.append(f"{other}=Other\n")
                choices += ", if(selected(notes, 'b'), $kb, '')"
                variables += f'<variable name="kb"><locale id="{other}"/></variable>'
            expression = rf"replace(join(' ', {choices}), '\s+', ' ')"
            fields.append(f'<field><template><text><xpath function="{expression}">{variables}</xpath>'
                          '</text></template></field>')
        body = {
            "langs": ["en", "fr"], "translations": {"fr": translations},
            "modules": [{"case_details": {"long": {"columns": columns}}}],
        }
        return body, {
            "suite.xml": '<suite><detail id="m0_case_long">' + "".join(fields) + "</detail></suite>",
            "default/app_strings.txt": "".join(general), "fr/app_strings.txt": "".join(french),
        }

    a, before = example(3)
    b, after = example(2)
    places = set()
    for i, override in enumerate(overrides):
        if override:
            places.add(f"/menu/0/case_details/long/columns/{i + 2}/field")
            places.update(f"/app/translations/fr/{_notes_key(n)}" for n in (i + 2, i + 3))
    return a, b, before, after, tuple(sorted(places))


@pytest.mark.parametrize("overrides", [
    ("First", "Second"), ("Same", "Same"), ("First", None), (None, "Second"),
    tuple(f"Wording {i}" for i in range(24)),
], ids=["distinct", "same", "ordinary-last", "ordinary-first", "many"])
def test_a_filter_can_shift_a_chain_of_overlapping_choice_keys(overrides):
    a, b, before, after, places = _shifted_notes(overrides)
    key = _notes_key
    source_rows = [row for row in source.compare_sources("choices", a, b) if row.at.startswith("/translations/")]
    assert source_rows and declare(a, b, places) == source_rows
    rows, held = _next_publish(a, b, before, after, places)
    assert held == rows
    assert sum(row.artifact == "suite.xml" for row in rows) == len(overrides)
    assert any(row.at == f"/{key(3)}" and row.kind == "changed" and row.artifact == "app_strings:default"
               for row in rows)
    assert any(row.at == f"/{key(3)}" and row.artifact == "app_strings:fr" for row in rows) == (
        overrides[0] != overrides[1]
    )
    if len(overrides) == 2:
        for missing in places:
            incomplete = tuple(p for p in places if p != missing)
            assert not declare(a, b, incomplete)
            assert not _next_publish(a, b, before, after, incomplete)[1]
        if all(overrides):
            # Even if the old and incoming wording match, this assignment was never removed.
            removed = replace(source_rows[0], at=f"/translations/fr/{key(3)}",
                              kind="removed", before=overrides[0], after=None)
            index = column_choice_wording.WordingIndex(places, column_choice_wording.move_sites(a, b))
            assert not column_choice_wording.holds(removed, index)
        # The incoming field and every language have to account for the value replacing the old one.
        for path, wrong in (
            ("suite.xml", after["suite.xml"].replace(key(3), key(2))),
            ("default/app_strings.txt", after["default/app_strings.txt"].replace("Option 1", "Different")),
            ("fr/app_strings.txt", after["fr/app_strings.txt"].replace(f"{key(3)}=", f"{key(3)}=Different ")),
        ):
            assert not _next_publish(a, b, before, {**after, path: wrong}, places)[1]
        if overrides[1] is None:
            b["translations"]["fr"][key(3)] = overrides[0]
            assert not declare(a, b, places)
            assert not _next_publish(a, b, before, after, places)[1]


@pytest.mark.parametrize("tail", [(), ("Third", "Fourth")], ids=["one", "several"])
def test_a_reused_empty_key_needs_its_exact_disclosure_and_the_incoming_fields_removal(tail):
    a, b, before, after, places = _shifted_notes((None, "Second", *tail))
    empty, incoming = _notes_key(3), _notes_key(4 + len(tail))
    a["translations"]["fr"][empty] = ""
    unused = changes.UNUSED_TRANSLATIONS
    pointer = f"/app/translations/fr/{empty}"
    exact = (pointer, "/menu/0")
    first = SimpleNamespace(id="choices", hq_authored=True, first_publish_places=((CHANGE, places), (unused, exact)))
    next_read = SimpleNamespace(
        id="choices", kind="corpus", next_publish=(CHANGE, unused),
        column_choice_wording_places=places, unused_translation_key_places=exact,
    )
    source_rows = [row for row in source.compare_sources("choices", a, b) if row.at.startswith("/translations/")]
    changed, = [row for row in source_rows if f"/app{row.at}" == pointer]
    assert (changed.kind, changed.before, changed.after) == ("changed", "", "Second")
    assert [row.at for row in source_rows if row.kind == "removed"] == [f"/translations/fr/{incoming}"]
    parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
    rows = compare_parsed_builds(*parsed, check="proof2", document="choices")
    removed, = [row for row in rows if row.kind == "removed" and row.artifact == "app_strings:fr"]
    assert removed.at == f"/{incoming}"

    def evidence(files):
        saved = column_choice_wording.move_sites(a, b)
        sites = changes.merged_sites(saved, column_choice_wording.build_sites(before, files, saved))
        return changes.Sites.from_json(json.loads(json.dumps(sites.as_json())))

    sites = evidence(after)
    for document in (first, next_read):
        assert changes.declared(document, "proof2", [removed], sites=sites) == ([removed], {CHANGE, unused})
        others = [row for row in rows if row != removed]
        assert changes.declared(document, "proof2", others, sites=sites) == (others, {CHANGE})
        assert changes.declared(document, "proof2", rows, sites=sites)[0] == rows
        checked = {"proof1": [], "proof2": rows, "proof3": []}
        if document is first:
            checked["source"] = source_rows
        assert not changes.differences(document, checked, readers=(), sites=sites)
    for wrong in (("/menu/0",), (pointer.replace(empty, incoming),), (pointer.replace("/fr/", "/en/"),)):
        next_read.unused_translation_key_places = wrong
        assert not changes.declared(next_read, "proof2", [removed], sites=sites)[0]
    next_read.unused_translation_key_places = exact
    wrong = {**after, "suite.xml": after["suite.xml"].replace(empty, incoming)}
    assert not changes.declared(next_read, "proof2", [removed], sites=evidence(wrong))[0]
    del a["translations"]["fr"][empty]
    assert changes.declared(next_read, "proof2", [removed], sites=evidence(after)) == ([removed], {CHANGE})


@pytest.mark.parametrize("position,code", [(3, "en"), (4, "fr")], ids=["preceding", "last"])
def test_empty_wording_survives_as_evidence_when_an_ordinary_mapping_inherits_the_key(position, code):
    a, b, before, after, places = _shifted_notes(("First", None))
    a["translations"].setdefault(code, {})[_notes_key(position)] = ""
    for files in (before, after):
        files["en/app_strings.txt"] = files["default/app_strings.txt"]
    unused = changes.UNUSED_TRANSLATIONS
    pointer = f"/app/translations/{code}/{_notes_key(position)}"
    document = SimpleNamespace(
        id="choices", kind="corpus", next_publish=(CHANGE, unused), column_choice_wording_places=places,
        unused_translation_key_places=(pointer, "/menu/0"),
    )
    saved = column_choice_wording.move_sites(a, b)
    sites = changes.merged_sites(saved, column_choice_wording.build_sites(before, after, saved))
    parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
    rows = compare_parsed_builds(*parsed, check="proof2", document="choices")
    removed, = [row for row in rows if row.kind == "removed" and row.artifact == f"app_strings:{code}"]
    assert removed.at == f"/{_notes_key(4)}" and removed.before == "Option 1"
    assert changes.declared(document, "proof2", [removed], sites=sites) == ([removed], {CHANGE, unused})
    assert not changes.differences(document, {"proof1": [], "proof2": rows, "proof3": []}, readers=(), sites=sites)
    document.unused_translation_key_places = ("/menu/0",)
    assert not changes.declared(document, "proof2", [removed], sites=sites)[0]


@pytest.mark.parametrize("assignment", ["empty", "dormant"])
def test_an_unused_option_on_a_linked_column_keeps_its_own_removal(assignment):
    a, b, before, after, places = _shifted_notes(("First", None), second_option=True)
    old, new = _notes_key(4, "b"), _notes_key(3, "b")
    key = old if assignment == "empty" else new
    a["translations"]["fr"][key] = "" if assignment == "empty" else "Retired"
    if assignment == "dormant":
        before["fr/app_strings.txt"] += f"{key}=Retired\n"
    unused = changes.UNUSED_TRANSLATIONS
    pointer = f"/app/translations/fr/{key}"
    document = SimpleNamespace(
        id="choices", kind="corpus", next_publish=(CHANGE, unused), column_choice_wording_places=places,
        unused_translation_key_places=(pointer, "/menu/0"),
    )
    saved = column_choice_wording.move_sites(a, b)
    sites = changes.merged_sites(saved, column_choice_wording.build_sites(before, after, saved))
    parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
    rows = compare_parsed_builds(*parsed, check="proof2", document="choices")
    removed = {row.at: row for row in rows if row.kind == "removed" and row.artifact == "app_strings:fr"}
    shared, separate = removed[f"/{_notes_key(4)}"], removed[f"/{old}"]
    assert changes.declared(document, "proof2", [shared], sites=sites) == ([shared], {CHANGE})
    assert changes.declared(document, "proof2", [separate], sites=sites) == ([separate], {CHANGE, unused})
    assert not changes.differences(document, {"proof1": [], "proof2": rows, "proof3": []}, readers=(), sites=sites)
    document.column_choice_wording_places = tuple(p for p in places if not p.startswith("/menu/"))
    assert not changes.declared(document, "proof2", [separate], sites=sites)[0]
    document.column_choice_wording_places = places
    document.unused_translation_key_places = (pointer.replace(".kb", ".ka"), "/menu/0")
    assert not changes.declared(document, "proof2", [separate], sites=sites)[0]


@pytest.mark.parametrize("records", [False, True])
def test_the_second_details_tab_owns_its_first_field_and_only_a_records_tab_can_sort_it(records):
    nodeset = (" nodeset=\"instance('casedb')/casedb/case[@case_type='village']"
               "[index/parent=current()/@case_id][@status='open']\"") if records else ""

    first, second = "active", "nova_text_0000000000"
    old = OLD.replace("case_short", "case_long").replace(second, first)
    new = NEW.replace("case_short", "case_long")
    a, before = _details_example(ORIGINAL.replace(second, first), old, first, tabbed=True, nodeset=nodeset)
    b, after = _details_example(PUBLISHED, new, second, tabbed=True, nodeset=nodeset)
    places = (OWNER.replace("short", "long"), f"/app/translations/fr/{old}", f"/app/translations/fr/{new}")
    rows, held = _next_publish(a, b, before, after, places)
    suite = [row for row in rows if row.artifact == "suite.xml"]
    assert len(suite) == 3 * (1 + records)
    assert all(row.at.startswith("/suite/detail[@id=m0_case_long]/detail[2]/field[1]/") for row in suite)
    assert held == rows, json.dumps([changes.Row(row.check, "*suite.xml", row.path, row.kind).as_json()
                                     for row in suite])
    xml = after["suite.xml"]
    for wrong in (
        xml.replace(".tab.2.title", ".tab.1.title"),
        xml.replace("<field><template>", "<field/><field><template>"),
        xml.replace('id="m0_case_long"', 'id="m0_search_long"'),
    ):
        assert not _next_publish(a, b, before, {**after, "suite.xml": wrong}, places)[1]
    if records:
        _check_registered_rows(rows, tabbed=True)
        template, sort = xml.split("<sort")
        for wrong in (sort.replace(new, old), sort.replace("'a'", "'b'"), sort.replace("string", "int")):
            assert not _next_publish(a, b, before, {**after, "suite.xml": template + "<sort" + wrong}, places)[1]
        no_sort = template + sort.split("</sort>")[1]
        assert not _next_publish(a, b, before, {**after, "suite.xml": no_sort}, places)[1]
        # A sort on an ordinary tab cannot borrow permission from another tab.
        for body in (a, b):
            first_tab, second_tab = body["modules"][0]["case_details"]["long"]["tabs"]
            first_tab.update(has_nodeset=True, nodeset_case_type=second_tab.pop("nodeset_case_type"))
            second_tab["has_nodeset"] = False
        for files in (before, after):
            files["suite.xml"] = files["suite.xml"].replace(nodeset, "").replace("<detail>", f"<detail{nodeset}>", 1)
        assert not _next_publish(a, b, before, after, places)[1]
    b["modules"][0]["case_details"]["long"]["tabs"][1]["starting_index"] = 0
    assert not _next_publish(a, b, before, after, places)[1]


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
        _check_registered_rows(rows, tabbed=False)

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
