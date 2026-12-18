"""A moved ID mapping must still bind the right rule to its own wording in each HQ build."""

import json
from dataclasses import replace
from types import SimpleNamespace

import pytest
from lxml import etree

from proof.checks import changes, column_choice_wording as wording, observations, source
from proof.checks.compare.build_files import compare_parsed_builds, parse_build_files
from proof.checks.compare.xml_tree import parse_xml
from proof.checks.differences import pointer_token
from proof.rules import RULES

CHANGE = changes.COLUMN_CHOICE_WORDING
OLD = "m0.case_long.case_notes_3.enum.ka"
NEW = "m0.case_long.case_notes_2.enum.ka"
OWNER = "/menu/0/case_details/long/columns/2/field"
ACTIVE = "Notes from the visit"
DORMANT = "Retired wording"
PLACES = (OWNER, f"/app/translations/en/{OLD}", f"/app/translations/en/{NEW}")


def _held(rows, check, sites, places):
    document = SimpleNamespace(hq_authored=True, first_publish_places=((CHANGE, tuple(places)),))
    # Replay the evidence in the same shape as a later review of the run.
    replay = changes.Sites.from_json(json.loads(json.dumps(sites.as_json())))
    return changes.declared(document, check, rows, sites=replay)[0]


def _author(author):
    from corehq.apps.app_manager.models import MappingItem

    from proof.matrix import ops
    from proof.matrix.bases import _pages, case_lists

    app_id = _pages.new_app(author)
    _pages.rename_app(author, app_id, "Visits")
    _pages.new_case_module(author, app_id, name="Clients", case_type="client")
    _pages.delete_form(author, app_id, 0, 0)
    ops.upload_form_source(author, app_id, 0, 0, case_lists.one_question_source("note", "Visit note"), "visit")
    saved = ops.builder_save(author, app_id, 0, 0)
    assert saved.loaded and saved.saved and not saved.page_errors, saved

    def mapping(field, header, key="a"):
        return case_lists._column(
            field, header, format="enum" if key == "a" else "conditional-enum",
            enum=[MappingItem(key=key, value={"en": "Alpha"}), MappingItem(key="z", value={"en": "Zulu"})],
        )

    name = _pages.column("name", "Name")
    rule = mapping("stage", "Client stage", ". = 'a'")
    _pages.save_case_list(author, app_id, 0, columns=[name, rule, mapping("user/step/area", "Worker area")])
    _pages.save_case_detail(author, app_id, 0, columns=[
        name, _pages.column("dob", "Date", format="filter"), mapping("notes", "Visit notes"),
    ])
    key = MappingItem(key=". = 'a'").key_as_variable
    moves = [
        (OWNER, OLD, NEW, ACTIVE),
        ("/menu/0/case_details/short/columns/1/field", f"m0.case_short.case_stage_2.enum.{key}",
         "m0.case_short.case_stage_2.enum.ka", "Early visit"),
        ("/menu/0/case_details/short/columns/2/field", "m0.case_short.case_user/step/area_3.enum.ka",
         "m0.case_short.case_user/area_3.enum.ka", "Local area"),
    ]
    translations = {before: text for _, before, _, text in moves}
    _pages.save_ui_translations(author, app_id, {"en": {**translations, NEW: DORMANT}})
    return app_id, moves


def test_published_mapping_labels_follow_the_saved_screen_and_rule(hq, editor_driver):
    """Check two real HQ source reads and builds, including a stale value at the new position."""
    from corehq import privileges

    from proof.editors import compare
    from proof.hq import operations, redis as hq_redis
    from proof.hq.check import hq_check
    from proof.hq.configuration import Configuration
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.search_worker_pattern import matched_search_read

    base = replace(registry.base("hq-new-app"), configuration=Configuration(privileges={"CLOUDCARE", "USERCASE"}))
    with hq_check(base.configuration) as (unit, record):
        author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
        app_id, moves = _author(author)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("mapping-reader"):
                credential = operations.seed_api_user(unit, READER, edit_locations=True)

        def observe():
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            files = {p: value for p, value in built.files.items() if p == "suite.xml" or p.endswith("/app_strings.txt")}
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            return retain.reading_input(answers, project, media, base, claims="full"), files

        original, before = observe()
        target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
        [fresh] = retain.run_bundle([{
            "id": "mapping-labels", "mode": "first-read", "input": original, "emitApplication": target,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert fresh["kind"] == "read", fresh.get("findings", fresh)
        places = {entry["id"]: entry["places"] for entry in fresh["firstPublishPlaces"]}
        expected = {owner for owner, *_ in moves}
        expected.update(f"/app/translations/en/{pointer_token(key)}" for _, x, y, _ in moves for key in (x, y))
        assert set(places.get(CHANGE, [])) == expected, places
        app = fresh["application"]
        with author.step("publish-mappings"):
            sent = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"] and sent.response["app_id"] == app_id, sent
        published, after = observe()
        matched_search_read("mapping-labels-saved", published, fresh["document"])
        _check_comparisons(original, published, before, after, moves, places[CHANGE])


def _check_comparisons(original, published, before, after, moves, places):
    a, b = (observations.answer_json(read["source"]) for read in (original, published))
    assert a["translations"]["en"][NEW] == DORMANT
    for _, old, new, text in moves:
        assert a["translations"]["en"][old] == b["translations"]["en"][new] == text
        assert old not in b["translations"]["en"]
    saved = wording.move_sites(a, b)
    sites = changes.merged_sites(saved, wording.build_sites(before, after, saved))
    key_path = "/modules/0/case_details/short/columns/1/enum/0/key"
    source_rows = [row for row in source.compare_sources("mapping-labels", a, b)
                   if row.at == key_path or (row.at.startswith("/translations/") and ".enum." in row.at)]
    expected = {p.removeprefix("/app") for p in places if p.startswith("/app/")}
    assert {row.at for row in source_rows} == {key_path, *expected}
    parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
    builds = compare_parsed_builds(*parsed, check="proof2", document="mapping-labels")
    built_rows = [row for row in builds if (
        (row.artifact.startswith("app_strings:") and ".enum." in row.at)
        or (row.artifact == "suite.xml" and row.at.startswith("/suite/detail[") and "/xpath[" in row.at)
    )]
    sorts = [row for row in built_rows if row.at.endswith("/sort[1]/text[1]/xpath[1]/@function")]
    assert len(sorts) == 1, [row.as_json() for row in built_rows]
    for _, old, new, text in moves:
        assert any(row.at.endswith("/locale[1]/@id") and row.before == old and row.after == new
                   for row in built_rows), [row.as_json() for row in built_rows]
        assert any(row.artifact == "app_strings:en" and row.at == f"/{pointer_token(new)}" and row.after == text
                   and row.before == (DORMANT if new == NEW else None) for row in built_rows), built_rows
    unheld = []
    for check, rows in (("source", source_rows), ("proof2", built_rows)):
        accepted = _held(rows, check, sites, places)
        unheld.extend(row.as_json() for row in rows if row not in accepted)
    assert not unheld, json.dumps(unheld, indent=2)

    # A correct template and unchanged strings cannot excuse a changed first-match sort.
    suite = parse_xml(after["suite.xml"])
    [comparison] = suite.xpath("./detail[@id='m0_case_short']/field[2]/sort/text/xpath")
    comparison.set("function", "if(stage = 'z', $ka, $kz)")
    wrong = {**after, "suite.xml": etree.tostring(suite)}
    damaged = changes.merged_sites(saved, wording.build_sites(before, wrong, saved))
    assert not _held(sorts, "proof2", damaged, places)
    # The same property with a different comparison value cannot justify reminting a key.
    b["modules"][0]["case_details"]["short"]["columns"][1]["enum"][0]["key"] = "b"
    old = "m0.case_short.case_stage_2.enum.ka"
    new = "m0.case_short.case_stage_2.enum.kb"
    translations = b["translations"]["en"]
    translations[new] = translations.pop(old)
    disclosed = [p.replace(old, new) for p in places]
    key = next(row for row in source.compare_sources("changed", a, b) if row.at == key_path)
    assert not _held([key], "source", wording.move_sites(a, b), disclosed)


def _notes(columns, translations):
    return {
        "langs": ["en"], "translations": {"en": translations},
        "modules": [{"case_details": {"long": {"columns": [{"field": "name"}, *columns]}}}],
    }


def test_the_unused_destination_is_never_itself_evidence_of_a_move():
    mapping = {"model": "case", "field": "notes", "format": "enum",
               "enum": [{"key": "a", "value": {"en": "Alpha"}}]}
    saved = [{"field": "dob", "format": "filter"}, mapping]
    a = _notes(saved, {OLD: ACTIVE, NEW: DORMANT})
    b = _notes([mapping], {NEW: ACTIVE})
    rows = source.compare_sources("mapping", a, b)
    sites = wording.move_sites(a, b)
    approved = _held(rows, "source", sites, PLACES)
    assert {(row.at, row.kind) for row in approved} == {
        (f"/translations/en/{OLD}", "removed"), (f"/translations/en/{NEW}", "changed"),
    }
    for missing in PLACES:
        assert not _held(rows, "source", sites, set(PLACES) - {missing})
    for left, right in (
        (_notes(saved, {NEW: DORMANT}), _notes([mapping], {})),
        (a, _notes([mapping], {NEW: DORMANT})),
        (a, _notes([mapping], {OLD: ACTIVE, NEW: ACTIVE})),
        (_notes([{"field": "dob", "format": "plain"}, mapping], {OLD: ACTIVE, NEW: DORMANT}), b),
    ):
        observed = source.compare_sources("mapping", left, right)
        assert not _held(observed, "source", wording.move_sites(left, right), PLACES)


@pytest.mark.parametrize("replacement", [
    {"field": "other"}, {"format": "conditional-enum"}, {"model": "product"}, {"useXpathExpression": True},
    {"enum": [{"key": "a", "value": {"en": "Other"}}]}, {"enum": [{"key": "z", "value": {"en": "Alpha"}}]},
])
def test_the_same_override_cannot_mask_a_different_mapping(replacement):
    mapping = {"model": "case", "field": "notes", "format": "enum",
               "enum": [{"key": "a", "value": {"en": "Alpha"}}]}
    a = _notes([{"field": "dob", "format": "filter"}, mapping], {OLD: ACTIVE})
    published = {**mapping, **replacement}
    target = f"m0.case_long.case_{published['field']}_2.enum.k{published['enum'][0]['key']}"
    b = _notes([published], {target: ACTIVE})
    rows = source.compare_sources("mapping", a, b)
    places = [p.replace(NEW, target) for p in PLACES]
    assert not _held(rows, "source", wording.move_sites(a, b), places)


def _linked_copy(domain, field, search, filtered):
    """Let HQ generate the templates and variable ids. Only the ordinary screen has an override."""
    from corehq.apps.app_manager.detail_screen import get_column_generator
    from corehq.apps.app_manager.models import Application, CaseSearchProperty, DetailColumn, MappingItem, Module

    # ApplicationBase.wrap fills an empty build spec from HQ's build configuration.
    # On the raw new_app object, the registry flag alone cannot meet the 2.53 gate.
    app = Application.wrap(Application.new_app(domain, "Visits").to_json())
    assert app.supports_data_registry, app.build_spec.to_json()
    menu = app.add_module(Module.new_module("Clients", "en"))
    menu.search_config.properties = [CaseSearchProperty(name="notes", label={"en": "Notes"})]
    for key, value in search.items():
        setattr(menu.search_config, key, value)
    columns = menu.case_details.long.columns
    if filtered:
        columns.append(DetailColumn(model="case", field="dob", format="filter"))
    columns.append(DetailColumn(
        model="case", field=field, format="enum", enum=[MappingItem(key="a", value={"en": "Alpha"})],
    ))
    suite, strings, translations = etree.Element("suite"), {}, {}
    for name, detail, enabled in menu.get_details():
        if not enabled or name not in ("case_long", "search_long"):
            continue
        *_, option = detail.get_columns()
        template = get_column_generator(app, menu, detail, option, detail_type=name).template.node
        body = etree.SubElement(suite, "detail", id=f"m0_{name}")
        etree.SubElement(body, "field")
        etree.SubElement(body, "field").append(template)
        [locale] = template.xpath("text/xpath/variable/locale/@id")
        if name == "case_long":
            translations[locale] = ACTIVE
        strings[locale] = translations.get(locale, "Alpha")
    saved = _notes([column.to_json() for column in columns[1:]], translations)
    saved["modules"][0]["search_config"] = menu.search_config.to_json()
    files = {"suite.xml": etree.tostring(suite), "en/app_strings.txt": "".join(f"{k}={v}\n" for k, v in strings.items())}
    return saved, files


def test_every_copy_of_a_moved_mapping_reads_the_same_case_as_the_saved_column(hq):
    """Changing only Search's data source must also invalidate the move on ordinary Details."""
    from proof.hq.check import hq_check
    from proof.hq.configuration import Configuration

    local, results = "instance('casedb')/casedb", "instance('results')/results"
    inline = {"inline_search": True, "auto_launch": True}
    cases = [
        ("parent/notes", {}, "search", results, local),
        ("parent/notes", {"data_registry": "", "data_registry_workflow": "load_case"}, "case", local, results),
        ("parent/notes", {"data_registry": "visits", "data_registry_workflow": "load_case"}, "case", results, local),
        ("parent/notes", inline, "case", "instance('results:inline')/results", local),
        ("parent/notes", {**inline, "instance_name": "east"}, "case", "instance('results:east')/results:east", local),
        ("parent/#owner_name", {}, "search", results, local),
        ("#owner_name", {}, "case", "current()/@owner_id", "current()/@case_id"),
        ("user/#owner_name", {}, "search", local, results),
    ]
    failures = []
    with hq_check(Configuration(case_search_enabled=True, flags={"DATA_REGISTRY"})) as (unit, _):
        for field, search, target, expected, other in cases:
            a, before = _linked_copy(unit.domain, field, search, True)
            b, after = _linked_copy(unit.domain, field, search, False)
            places = (OWNER, *(f"/app/translations/en/{pointer_token(k)}" for app in (a, b)
                               for k in app["translations"]["en"]))
            saved = wording.move_sites(a, b)
            parsed = [parse_build_files(files, rules=RULES) for files in (before, after)]
            rows = compare_parsed_builds(*parsed, check="proof2", document="linked")
            sites = changes.merged_sites(saved, wording.build_sites(before, after, saved))
            held = _held(rows, "proof2", sites, places)

            suite = parse_xml(after["suite.xml"])
            [display] = suite.xpath(f"./detail[@id='m0_{target}_long']/field[2]/template/text/xpath")
            expression = display.get("function")
            display.set("function", expression.replace(expected, other))
            wrong = {**after, "suite.xml": etree.tostring(suite)}
            damaged = changes.merged_sites(saved, wording.build_sites(before, wrong, saved))
            accepted_corruption = _held(rows, "proof2", damaged, places)
            if not rows or held != rows or expected not in expression or accepted_corruption:
                failures.append({
                    "field": field, "search": search, "target": target, "expected": expected,
                    "templates": {
                        side: {
                            detail.get("id"): detail.xpath("field/template/text/xpath/@function")
                            for detail in parse_xml(files["suite.xml"]).findall("detail")
                        } for side, files in (("before", before), ("after", after))
                    },
                    "unheld": [row.as_json() for row in rows if row not in held],
                    "accepted_corruption": [row.as_json() for row in accepted_corruption],
                })
    if failures:
        pytest.fail(json.dumps(failures, indent=2))
