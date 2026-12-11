"""The captured source pair can reconcile only the same native query and unchanged wording."""

from dataclasses import replace

from proof.checks import changes, formplayer_places, served
from proof.checks.differences import Difference


OLD, NEW, TITLE = "g", "group_header_0", "Find a client"
OLD_LOCALE, NEW_LOCALE = (f"search_property.m0.{key}" for key in (OLD, NEW))
SOURCES = {("0", "0"): (OLD_LOCALE, NEW_LOCALE, "en")}
PLACES = {
    changes.LEGACY_SEARCH_GROUP_WORDING: (
        "/menu/0/search_config/properties/0/group_key",
        f"/app/translations/en/{OLD_LOCALE}",
        f"/app/translations/en/{NEW_LOCALE}",
    ),
}


def _held(rows, sites, places=PLACES):
    register = changes.load()
    return [row for row in rows if changes.holders(row, register, places, sites=sites, siblings=rows)]


def test_build_move_needs_the_right_group_prompt_and_equal_locale_strings():
    request = "/suite/remote-request[1]/session[1]/query[1]"
    family = "/suite/remote-request[*]/session[*]/query[*]"
    suite = "suite.xml"
    rows = [
        Difference("proof2", "search", suite, f"{family}/group[*]/@key", f"{request}/group[1]/@key", "changed", OLD, NEW),
        Difference(
            "proof2", "search", suite, f"{family}/group[*]/display[*]/text[*]/locale[*]/@id",
            f"{request}/group[1]/display[1]/text[1]/locale[1]/@id", "changed", OLD_LOCALE, NEW_LOCALE,
        ),
        Difference(
            "proof2", "search", suite, f"{family}/prompt[*]/@group_key", f"{request}/prompt[1]/@group_key",
            "changed", OLD, NEW,
        ),
        Difference("proof2", "search", "app_strings:en", "/search_property.m*.*", f"/{OLD_LOCALE}", "removed", TITLE, None),
        Difference("proof2", "search", "app_strings:en", "/search_property.m*.*", f"/{NEW_LOCALE}", "added", None, TITLE),
        Difference("proof2", "search", "app_strings:en", "/search_property.m*.*.hint", f"/{OLD_LOCALE}.hint", "removed", "", None),
        Difference("proof2", "search", "app_strings:en", "/search_property.m*.*.hint", f"/{NEW_LOCALE}.hint", "added", None, ""),
    ]
    anchor = (suite, "remote-request[1]")
    prompt = (*anchor, "session[1]", "query[1]", "prompt[1]")
    sites = changes.Sites(
        builds={anchor: ("menu", "0"), prompt: ("menu", "0", "search_config", "properties", "1", "validations", "name")},
        search_groups=SOURCES,
    )
    assert _held(rows, sites) == rows
    assert changes.naming(rows[3], changes.load(), {}) == "unused-translation-keys-removed"
    assert changes.naming(rows[5], changes.load(), {}) == "unused-translation-keys-removed"

    named = [replace(row, artifact=f"profile-id/{row.artifact}") for row in rows]
    named_sites = replace(
        sites, builds={(f"profile-id/{key[0]}", *key[1:]): value for key, value in sites.builds.items()}
    )
    assert _held(named, named_sites) == named
    assert not _held(named, sites)
    assert not _held(rows, named_sites)

    assert not _held(rows, replace(sites, builds={**sites.builds, anchor: ("menu", "1")}))
    assert not _held(rows, replace(sites, search_groups={}))
    assert not _held(rows[1:], sites)
    assert not _held(rows[:2] + rows[3:], sites)
    assert _held([*rows[:4], replace(rows[4], after="Different words"), *rows[5:]], sites) == rows[:3]
    duplicate_rows = [*rows[:4], *rows[5:]]
    duplicate = replace(sites, search_group_duplicates={("0", "0"): ("en", TITLE)})
    assert _held(duplicate_rows, duplicate) == duplicate_rows
    dormant = "Dormant words"
    dormant_sites = replace(sites, search_group_duplicates={("0", "0"): ("en", dormant)})
    dormant_rows = [*rows[:4], replace(rows[4], kind="changed", before=dormant), *rows[5:]]
    assert _held(dormant_rows, dormant_sites) == dormant_rows
    wrong_previous = [*dormant_rows[:4], replace(dormant_rows[4], before="Other words"), *dormant_rows[5:]]
    assert wrong_previous[4] not in _held(wrong_previous, dormant_sites)
    altered_duplicate = [*duplicate_rows[:3], replace(duplicate_rows[3], before="Other words"), *duplicate_rows[4:]]
    assert altered_duplicate[3] not in _held(altered_duplicate, duplicate)
    alternate_hint = replace(rows[5], before="Real instructions"), replace(rows[6], after="Real instructions")
    assert _held([*rows[:5], *alternate_hint], sites) == rows[:5]
    assert _held(rows[:4] + rows[5:], sites) == rows[:3]
    assert not _held(rows, sites, {changes.LEGACY_SEARCH_GROUP_WORDING: ("",)})

    other, other_current = "search_property.m0.south", "search_property.m0.group_header_2"
    combined = {changes.LEGACY_SEARCH_GROUP_WORDING: (
        *PLACES[changes.LEGACY_SEARCH_GROUP_WORDING],
        "/menu/0/search_config/properties/2/group_key",
        f"/app/translations/en/{other}",
        f"/app/translations/en/{other_current}",
    )}
    bad_sites = changes.Sites(
        builds={anchor: ("menu", "0"), prompt: ("menu", "0", "search_config", "properties", "3", "validations", "name")},
        search_groups={**SOURCES, ("0", "2"): (other, other_current, "en")},
    )
    crossed = [
        replace(row, at=row.at.replace("group_header_0", "group_header_2"),
                after={"group_header_0": "group_header_2", NEW_LOCALE: other_current}.get(row.after, row.after))
        for row in rows
    ]
    assert not _held(crossed, bad_sites, combined)



def test_bilingual_dormant_key_removal_requires_the_same_owned_heading():
    from copy import deepcopy

    from proof.checks.source import compare_sources

    before = {
        "langs": ["en", "es"],
        "build_langs": ["en", "es"],
        "translation_strategy": "select-known",
        "translations": {"en": {OLD_LOCALE: TITLE, NEW_LOCALE: "Dormant"}, "es": {NEW_LOCALE: "Otros datos"}},
        "modules": [{
            "search_config": {
                "properties": [
                    {"is_group": True, "name": OLD, "group_key": OLD, "label": {"en": "Details"}},
                    {"name": "name", "group_key": OLD},
                ],
            },
        }],
    }
    after = deepcopy(before)
    after["translations"] = {"en": {NEW_LOCALE: TITLE}}
    heading, member = after["modules"][0]["search_config"]["properties"]
    heading.update(name=NEW, group_key=NEW, label={"en": "Details", "es": "Details"})
    member["group_key"] = NEW
    changes_id = changes.LEGACY_SEARCH_GROUP_WORDING
    removed_path = f"/app/translations/es/{NEW_LOCALE}"
    places = {changes_id: (*PLACES[changes_id], removed_path)}
    rows = compare_sources("search", before, after)
    removed, = [row for row in rows if row.path == changes.SEARCH_GROUP_WORDING_REMOVED_DORMANT_PATH]
    assert removed in _held(rows, changes.NO_SITES, places)
    assert removed not in _held(rows, changes.NO_SITES, PLACES)
    without_heading_change = [row for row in rows if row.at != "/modules/0/search_config/properties/0/name"]
    assert removed not in _held(without_heading_change, changes.NO_SITES, places)
    after["translations"]["es"] = {NEW_LOCALE: "Different wording"}
    assert not any(
        row.path == changes.SEARCH_GROUP_WORDING_REMOVED_DORMANT_PATH
        for row in compare_sources("search", before, after)
    )



def test_dormant_search_heading_keys_need_equal_profile_text_and_each_language_place():
    from copy import deepcopy

    from proof.checks.source import compare_sources

    before = {
        "langs": ["en", "es", "fr", "it"],
        "build_langs": ["en", "es", "fr", "it"],
        "build_profiles": {"french": {"langs": ["fr", "es"]}},
        "translation_strategy": "select-known",
        "translations": {
            "en": {OLD_LOCALE: TITLE},
            "fr": {NEW_LOCALE: "Ancien mot"},
            "it": {NEW_LOCALE: "Vecchia frase"},
        },
        "modules": [{"search_config": {"properties": [
            {"is_group": True, "name": OLD, "group_key": OLD, "label": {"en": "Details", "es": "Detalles"}},
            {"name": "name", "group_key": OLD},
        ]}}],
    }
    after = deepcopy(before)
    after["translations"] = {"en": {NEW_LOCALE: TITLE}}
    group, member = after["modules"][0]["search_config"]["properties"]
    group.update(name=NEW, group_key=NEW)
    member["group_key"] = NEW
    rows = compare_sources("search", before, after)
    dormant = [row for row in rows if row.path == changes.SEARCH_GROUP_WORDING_REMOVED_DORMANT_PATH]
    assert len(dormant) == 2
    change = changes.LEGACY_SEARCH_GROUP_WORDING
    places = {change: (*PLACES[change], *(f"/app{row.at}" for row in dormant))}
    assert all(row in _held(rows, changes.NO_SITES, places) for row in dormant)
    assert all(row not in _held(rows, changes.NO_SITES, PLACES) for row in dormant)
    group["label"]["fr"] = "Details"
    assert not any(row.path == changes.SEARCH_GROUP_WORDING_REMOVED_DORMANT_PATH
                   for row in compare_sources("search", before, after))

def _query(group, title, *, command="search_command.m0", nested=False):
    answer = {
        "type": "query", "queryKey": command + "_results",
        "displays": [{"key": "name", "groupKey": group}],
        "groupHeaders": {group: title},
    }
    response = {"type": "entities", "queryResponse": answer} if nested else answer
    return {"runs": [{"steps": [{"response": response}]}]}


def _compared(before, after):
    rows = served.formplayer_differences(before, after, check="proof3", document="search", artifact="formplayer@B")
    sites = changes.merged_sites(
        changes.Sites(search_groups=SOURCES),
        changes.Sites(served=formplayer_places.locations(
            [row for row in rows if row.kind != "added"], before, {}, before=True,
        )),
        changes.Sites(served=formplayer_places.locations(
            [row for row in rows if row.kind != "removed"], after, {},
        )),
    )
    return rows, sites


def test_formplayer_move_needs_the_same_query_id_heading_text_and_prompt_membership():
    for nested in (False, True):
        before, after = (_query(group, TITLE, nested=nested) for group in (OLD, NEW))
        rows, sites = _compared(before, after)
        assert len(rows) == 3 and _held(rows, sites) == rows
        assert not _held([row for row in rows if row.kind != "removed"], sites)
        assert not _held([row for row in rows if row.kind != "changed"], sites)
        assert not _held(*_compared(before, _query(NEW, "Different words", nested=nested)))
        assert not _held(*_compared(before, _query(NEW, TITLE, command="search_command.m1", nested=nested)))
        assert not _held(*_compared(
            _query(OLD, TITLE, command="search_command.m1", nested=nested),
            _query(NEW, TITLE, command="search_command.m1", nested=nested),
        ))

def test_same_text_cannot_move_a_heading_to_another_groups_key_in_the_same_query():
    second, second_new = "south", "group_header_2"
    group = {"search_property.m0." + key for key in (second, second_new)}
    both = {changes.LEGACY_SEARCH_GROUP_WORDING: (
        *PLACES[changes.LEGACY_SEARCH_GROUP_WORDING],
        "/menu/0/search_config/properties/2/group_key",
        *(f"/app/translations/en/{key}" for key in sorted(group)),
    )}
    sources = {**SOURCES, ("0", "2"): (
        "search_property.m0." + second, "search_property.m0." + second_new, "en",
    )}
    rows, sites = _compared(_query(OLD, TITLE), _query(second_new, TITLE))
    assert len(rows) == 3 and not _held(rows, replace(sites, search_groups=sources), both)

    rows, sites = _compared(_query(second, TITLE), _query(second_new, TITLE))
    assert len(rows) == 3 and _held(rows, replace(sites, search_groups=sources), both) == rows
