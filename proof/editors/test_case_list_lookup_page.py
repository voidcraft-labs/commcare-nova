"""What HQ's current Case List editor offers and will save for an Android lookup."""

from __future__ import annotations

import json
from urllib.parse import parse_qsl

import pytest

from proof.editors import pages
from proof.editors.conftest import write_evidence
from proof.editors.hq import HQAnswers, editor_build
from proof.editors.test_gated_pages import CUSTOM_TILE, TILE, _offered
from proof.editors.test_hq_own_registration_alert import _hq
from proof.editors.test_hq_own_settings_page import _case_list_app
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration

ACTION = "org.nova.proof.CASE_LOOKUP"
WORKER = "instance('commcaresession')/session/context/username"
WORKER_EXTRAS = [
    {"key": "worker", "value": WORKER},
    {"key": "greeting", "value": f"concat('Hi ', {WORKER})"},
    {"key": "shout", "value": "upper-case('hello')"},
    {"key": "badge", "value": f"translate({WORKER}, 'aeiou', 'AEIOU')"},
    {"key": "length", "value": f"string-length({WORKER})"},
    {"key": "nearest", "value": "round(1.5)"},
]
WORKER_LOOKUP = Configuration(privileges={"CLOUDCARE"}, flags={"CASE_LIST_LOOKUP", TILE, CUSTOM_TILE})
NOVA_SESSION_COLUMN = "substr(instance('commcaresession')/session/context/userid, 0, 0)"
SESSION_CHANGE = "lookup-session-column-added"
LOOKUP = {
    "lookup_enabled": True,
    "lookup_autolaunch": False,
    "lookup_action": ACTION,
    "lookup_name": "Find a visit",
    "lookup_extras": [
        {"key": "visit_mode", "value": "'followup'"},
        {"key": "visit_limit", "value": "1 + 2"},
    ],
    "lookup_responses": [{"key": "first"}, {"key": "second"}],
    "lookup_display_results": True,
    "lookup_field_header": "Match",
    "lookup_field_template": "@case_id",
}


def _lookup_case_list(
    state, editor_driver, *, name=LOOKUP["lookup_name"], icon=None, extras=None,
    result_heading=LOOKUP["lookup_field_header"], result_template=LOOKUP["lookup_field_template"], responses=None,
    action=ACTION,
):
    app_id = _case_list_app(state, editor_driver)
    module = operations.held_app(state, app_id).modules[0]
    lookup = {**LOOKUP, "lookup_name": name, "lookup_action": action, "lookup_field_template": result_template}
    if result_heading is None:
        del lookup["lookup_field_header"]
    else:
        lookup["lookup_field_header"] = result_heading
    if extras is not None:
        lookup["lookup_extras"] = extras
    if responses is not None:
        lookup["lookup_responses"] = responses
    if icon is not None:
        lookup["lookup_image"] = icon
    _hq(
        state,
        "edit_module_detail_screens",
        app_id,
        module.unique_id,
        data=[
            ("type", json.dumps("case")),
            ("multi_select", json.dumps(False)),
            ("auto_select", json.dumps(False)),
            ("short", json.dumps([column.to_json() for column in module.case_details.short.columns])),
            ("case_list_lookup", json.dumps(lookup)),
        ],
    )
    held = operations.held_app(state, app_id).modules[0].case_details.short
    # CommCare HQ holds an empty name as no name.
    assert held.lookup_enabled and held.lookup_action == action and (held.lookup_name or "") == name
    assert held.lookup_extras == lookup["lookup_extras"]
    assert held.lookup_responses == lookup["lookup_responses"]
    assert held.lookup_field_header == ({} if result_heading is None else {"en": result_heading})
    assert held.lookup_field_template == result_template
    return app_id, module.unique_id


def worker_lookup_list(state, driver, *, tile, column_reads_worker):
    """The same lookup on both clients. The only session supplier is an optional calculated cell."""
    app_id, menu_id = _lookup_case_list(state, driver, extras=WORKER_EXTRAS)
    app = operations.held_app(state, app_id)
    app.cloudcare_enabled = True
    short = app.get_module_by_unique_id(menu_id).case_details.short
    [column] = short.columns
    if column_reads_worker:
        column.field = WORKER
        column.useXpathExpression = True
    if tile:
        short.case_tile_template = "custom"
        column.grid_x, column.grid_y, column.width, column.height = 0, 0, 12, 1
    app.save()
    saved = pages.fresh_section_save(driver, state, pages.CASE_LIST, app_id, menu_id)
    assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
    kept = operations.held_app(state, app_id).get_module_by_unique_id(menu_id).case_details.short
    assert kept.lookup_enabled and kept.lookup_extras == WORKER_EXTRAS, kept.to_json()
    [cell] = kept.columns
    assert cell.field == (WORKER if column_reads_worker else "name")
    if tile:
        assert kept.case_tile_template == "custom"
        assert (cell.grid_x, cell.grid_y, cell.width, cell.height) == (0, 0, 12, 1)
    else:
        assert not kept.case_tile_template
    return app_id, menu_id


def worker_lookup_entry(suite, *, generated):
    """Both ways into the detail. No separate menu expression supplies the session."""
    [detail] = suite.xpath("./detail[lookup/extra[@key='worker']]")
    assert [dict(row.attrib) for row in detail.findall("./lookup/extra")] == WORKER_EXTRAS
    hidden = detail.xpath("./field[template/text/xpath/variable/xpath/@function=$expression]",
                          expression=NOVA_SESSION_COLUMN)
    if generated:
        [column] = hidden
        assert column is detail.findall("field")[-1] and not column.xpath("./sort")
        assert column.xpath("./header/@width | ./template/@width") == ["0", "0"]
    else:
        assert not hidden
    [entry] = suite.xpath("./entry[session/datum/@detail-select=$detail]", detail=detail.get("id"))
    [command] = entry.xpath("./command/@id")
    [menu] = suite.xpath("./menu[command/@id=$command]/@id", command=command)
    assert not suite.xpath("./menu[@id=$menu]/instance[@id='commcaresession']", menu=menu)
    return detail, [menu, command], entry.xpath("./instance[@id='commcaresession']/@src")


def _remove_session_column(state, app_id, menu_id, saved):
    """Send the Case List page's own save again with just the last, invisible field removed."""
    fields = dict(parse_qsl(saved.save.body.decode("utf-8"), keep_blank_values=True))
    [name, hidden] = json.loads(fields["short"])
    assert (hidden["field"], hidden["format"]) == (NOVA_SESSION_COLUMN, "invisible")
    fields["short"] = json.dumps([name])
    _hq(state, "edit_module_detail_screens", app_id, menu_id, data=list(fields.items()))
    short = operations.held_app(state, app_id).get_module_by_unique_id(menu_id).case_details.short
    assert [column.field for column in short.columns] == ["name"]
    assert short.lookup_enabled and short.lookup_extras == WORKER_EXTRAS


def _check_session_claim(read, *, missing):
    claims = (json.loads(line) for line in read["claims"].splitlines())
    unloaded = [row for row in claims if row["key"] == "schema:Detail.lookup_extras"
                and row["entry"] == "menus-and-case-lists/lookup-extra-reads-unloaded-session"]
    assert [(row["where"], row["standing"]) for row in unloaded] == (
        [("/modules/0/case_details/short/lookup_extras", "held")] if missing else []
    ), unloaded


def publish_worker_lookup(state, driver, app_id, menu_id, *, tile, supplied, label, observe,
                          replace_supplier=False, remove_in_hq=False):
    """Republish an HQ lookup, save in both editors and edit in Nova. Only a newly added column is disclosed.

    For the supplied controls the edit is the first publish. For a missing session we first publish the
    untouched reading. The next publish covers both HQ keeping the generated field and a person removing it.
    """
    from corehq import privileges

    from proof.editors import vellum
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.authoring import Authoring
    from proof.matrix.search_worker_pattern import matched_search_read

    original = operations.held_app(state, app_id).get_module_by_unique_id(menu_id).forms[0]
    author = Authoring(state, {}, label, operation=state.operation, driver=driver)
    with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
        with author.step("lookup-reader"):
            credential = operations.seed_api_user(state, "lookup-opener-reader@example.invalid")

    def capture():
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            answers = retain.app_reads(author, app_id, credential)
            tables, media = retain.project_data_reads(author, app_id, credential)
        return retain.reading_input(answers, tables, media, registry.base("hq-case-lists"), claims="full")

    web_only = tile and not supplied
    declaration = {"runsOnlyOn": "web-apps" if web_only else None, "splitDatetime": False}

    target = {"appId": app_id, "domain": state.domain, "keepDocument": True}

    def read(source, stage, *, repair=False, worker_column=supplied):
        def literal(value):
            return {"kind": "term", "term": {"kind": "literal", "value": value}}

        request = {
            "id": f"{label}-{stage}", "mode": "first-read", "input": source, "emitApplication": target,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }
        # Explicitly requesting Android must fail, even after an unchanged HQ save of a Web Apps tile.
        controls = [{
            **request, "id": f"{label}-{stage}-android",
            "input": {**source, "declaration": {"runsOnlyOn": "android", "splitDatetime": False}},
        }] if web_only else []
        result, *refused = retain.run_bundle([request, *controls])
        write_evidence(request["id"], {"reading": result, "controls": refused})
        assert result["kind"] == "read", result.get("findings") or result
        assert result["declaration"] == declaration, result["declaration"]
        _check_session_claim(result, missing=repair or web_only)
        if web_only:
            [android] = refused
            assert android["kind"] == "declaration-not-offered" and android["offered"] == [declaration], android
        assert result["firstPublish"].count(SESSION_CHANGE) == int(repair), result["firstPublish"]
        places = [change["places"] for change in result["firstPublishPlaces"] if change["id"] == SESSION_CHANGE]
        assert places == ([[
            "/menu/0/case_details/short/columns/1", "/menu/0/case_details/short/lookup_extras",
        ]] if repair else []), places
        doc = result["document"]["doc"]
        assert doc == {key: value for key, value in result["held"][0]["found"].items() if key != "fieldParent"}
        assert doc["appSettings"].get("runsOnlyOn") == declaration["runsOnlyOn"]
        config = doc["modules"][doc["moduleOrder"][0]]["caseListConfig"]
        assert ("tile" in config) == tile
        lookup = config["deviceLookup"]
        assert lookup["action"] == ACTION and not lookup.get("automatic"), lookup
        assert (lookup["label"], lookup["resultHeading"]) == ("Find a visit", "Match"), lookup
        assert lookup["responses"] == ["first", "second"], lookup
        worker, greeting, shout, badge, length, nearest = lookup["extras"]
        username = {"kind": "term", "term": {"kind": "session-context", "field": "username"}}
        assert worker["name"] == "worker" and worker["expression"] == username, worker
        assert greeting["name"] == "greeting" and greeting["formula"] == {
            "kind": "concat", "parts": [literal("Hi "), username],
        }, greeting
        assert shout["name"] == "shout" and shout["formula"] == {
            "kind": "call", "fn": "upper-case", "args": [literal("hello")],
        }, shout
        assert badge["name"] == "badge" and badge["formula"] == {
            "kind": "call", "fn": "translate",
            "args": [username, literal("aeiou"), literal("AEIOU")],
        }, badge
        assert length["name"] == "length" and length["formula"] == {
            "kind": "call", "fn": "string-length", "args": [username],
        }, length
        assert nearest["name"] == "nearest" and nearest["formula"] == {
            "kind": "call", "fn": "round", "args": [literal(1.5)],
        }, nearest
        ids = [extra["uuid"] for extra in lookup["extras"][1:]]
        assert all(ids) and len(set(ids)) == len(ids), lookup
        if not worker_column:
            assert not [column for column in config["columns"] if column["kind"] == "calculated"], config
            listed = [column for column in config["columns"] if not column.get("notOnList")]
            assert [(column["kind"], column["field"]) for column in listed] == [("plain", "case_name")], config
        return result

    def matched(source, stage, document, *, repair=False, mutations=None):
        name = f"{label}-{stage}"
        answer = matched_search_read(
            name, source, document, publish={**target, "mutations": mutations} if mutations else None,
        )
        write_evidence(name, answer)
        _check_session_claim(answer, missing=repair or web_only)
        return answer

    def check_stored(columns, title):
        app = operations.held_app(state, app_id)
        assert app.cloudcare_enabled
        menu = app.get_module_by_unique_id(menu_id)
        [current] = menu.forms
        assert (current.unique_id, current.xmlns, current.name["en"]) == (original.unique_id, original.xmlns, title)
        kept = menu.case_details.short
        assert kept.lookup_enabled and kept.lookup_extras == WORKER_EXTRAS
        assert kept.lookup_action == ACTION and not kept.lookup_autolaunch
        assert kept.lookup_name == "Find a visit" and kept.lookup_field_header == {"en": "Match"}
        assert kept.lookup_responses == LOOKUP["lookup_responses"]
        assert [(column.field, column.format) for column in kept.columns] == columns
        if tile:
            [cell] = kept.columns
            assert kept.case_tile_template == "custom"
            assert (cell.grid_x, cell.grid_y, cell.width, cell.height) == (0, 0, 12, 1)
        else:
            assert not kept.case_tile_template

    def publish(application, stage, title, *, generated):
        stored = application["modules"][0]["case_details"]
        assert stored["short"]["lookup_extras"] == WORKER_EXTRAS, stored["short"]
        columns = [(column["field"], column["format"]) for column in stored["short"]["columns"]]
        if generated:
            assert columns == [("name", "plain"), (NOVA_SESSION_COLUMN, "invisible")], columns
        else:
            assert columns == [(WORKER if supplied else "name", "plain")], columns
        assert not any(column["field"] == NOVA_SESSION_COLUMN for column in stored["long"]["columns"])
        with author.step(stage):
            sent = operations.apply_upload(state, nova_shaped_upload(application, application["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"] and sent.response["app_id"] == app_id, sent
        check_stored(columns, title)
        saved = pages.fresh_section_save(driver, state, pages.CASE_LIST, app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        reopened = vellum.fresh_open_and_save(driver, state, app_id, original.unique_id)
        assert reopened.loaded and reopened.saved and not reopened.page_errors, reopened
        check_stored(columns, title)
        observe(stage, generated)
        return saved

    source = capture()
    generated = not supplied and not tile
    first = read(source, "source-review", repair=generated)
    adopted = first["document"]
    doc = adopted["doc"]
    if not supplied:
        saved = publish(first["application"], "first-publish", original.name["en"], generated=generated)
        source = capture()
        source["appId"] = f"{doc['appId']}-published"
        read(source, "published-review")
        if remove_in_hq:
            matched(source, "before-removal", adopted)
            _remove_session_column(state, app_id, menu_id, saved)
            source = capture()
            source["appId"] = f"{doc['appId']}-removed"
            read(source, "removed-review", repair=True)

    [menu] = doc["moduleOrder"]
    [form] = doc["formOrder"][menu]
    title = "Confirm the result"
    mutations = [{"kind": "renameForm", "uuid": form, "newId": title}]
    if replace_supplier:
        config = doc["modules"][menu]["caseListConfig"]
        [worker] = [column["uuid"] for column in config["columns"] if column["kind"] == "calculated"]
        mutations += [
            {"kind": "addColumn", "moduleUuid": menu, "afterInList": None, "afterInDetail": None,
             "column": {"uuid": "fe1d733c-197e-41ed-aa61-962c51fa3efe", "kind": "plain",
                        "field": "case_name", "header": "Name"}},
            {"kind": "removeColumn", "moduleUuid": menu, "uuid": worker},
        ]
    edited = matched(source, "nova-edit", adopted, repair=remove_in_hq, mutations=mutations)
    assert edited["document"]["doc"]["formOrder"][menu] == [form]
    publish(edited["application"], "edited-publish", title, generated=replace_supplier or generated)
    final = capture()
    final["appId"] = f"{doc['appId']}-edited"
    read(final, "edited-review", worker_column=supplied and not replace_supplier)
    matched(final, "edited-matched", edited["document"])


@pytest.mark.parametrize("flag", [None, "CASE_LIST_LOOKUP", "BIOMETRIC_INTEGRATION"])
def test_the_current_case_list_editor_offers_lookup_under_either_flag(hq, editor_driver, flag):
    configuration = Configuration(privileges={"CLOUDCARE"}, flags={flag} if flag else set())
    with hq_check(configuration) as (state, _):
        app_id, module_id = _lookup_case_list(state, editor_driver)
        control = 'input[data-bind="checked: lookup_enabled"]'
        offered = _offered(editor_driver, state, app_id, module_id, {"lookup": control})
        assert offered == {"lookup": flag is not None, "always": True}
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        fields = dict(parse_qsl((saved.save.body or b"").decode("utf-8"), keep_blank_values=True))
        payload = fields.get("case_list_lookup")
        if flag is None:
            assert payload is None
            posted = None
        else:
            posted = json.loads(payload)
            assert {key: posted[key] for key in LOOKUP} == LOOKUP
        detail = operations.held_app(state, app_id).modules[0].case_details.short
        held = detail.to_json()
        assert all(held[key] == value for key, value in LOOKUP.items() if key != "lookup_field_header")
        assert held["lookup_field_header"]["en"] == "Match"
        write_evidence(f"case-list-lookup-editor-{flag}", {"offered": offered, "posted": posted})


def test_the_current_case_list_editor_keeps_the_uploaded_lookup_icon(hq, editor_driver):
    from contextlib import nullcontext

    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    icon = "jr://file/commcare/image/case-lookup.png"
    configuration = Configuration(privileges={"CLOUDCARE"}, flags={"CASE_LIST_LOOKUP"})
    with hq_check(configuration) as (state, _):
        app_id, module_id = _lookup_case_list(state, editor_driver, icon=icon)
        authoring = Authoring(state, {}, "case-lookup-icon", operation=lambda *_: nullcontext())
        _pages.upload_picture(authoring, app_id, icon)
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        fields = dict(parse_qsl((saved.save.body or b"").decode("utf-8"), keep_blank_values=True))
        assert json.loads(fields["case_list_lookup"])["lookup_image"] == icon
        held = operations.held_app(state, app_id).modules[0].case_details.short
        assert held.lookup_image == icon


def test_the_current_editor_requires_a_lookup_button_name(hq, editor_driver):
    from django.urls import reverse

    configuration = Configuration(privileges={"CLOUDCARE"}, flags={"CASE_LIST_LOOKUP"})
    with hq_check(configuration) as (state, _):
        app_id, module_id = _lookup_case_list(state, editor_driver, name="")
        page = pages.CASE_LIST
        path = reverse(page.view, args=[state.domain, app_id, module_id])
        save_path = reverse(page.save, args=[state.domain, app_id, module_id])
        editor_build()
        answers = HQAnswers(state)
        action, selector = page.arm
        run = editor_driver.run(
            [
                {"goto": path},
                {"until": "pages/ready", "arg": {"bar": page.bar}},
                {"until": "pages/armed", "arg": {"action": action, "selector": selector, "bar": page.bar}},
                {"click": f"{page.bar} > .btn:not(.disabled)"},
                {
                    "waitFor": "() => { const help = document.querySelector("
                    "'input[data-bind=\"value: lookup_name\"] + .help-block');"
                    " return help && help.getClientRects().length > 0; }"
                },
                {"settle": True},
            ],
            answer=answers,
        )
        answers.check()
        assert not run["pageErrors"], run["pageErrors"]
        assert not any(exchange.method == "POST" and exchange.path == save_path for exchange in answers.exchanges)
        assert operations.held_app(state, app_id).modules[0].case_details.short.lookup_name is None


def test_a_fallback_confidence_heading_builds_as_its_explicit_translation(hq, editor_driver, core_runner):
    """The added translation key changes the stored source without changing the built heading."""
    from django.urls import resolve
    from lxml import etree

    from proof.checks.source import compare_sources
    from proof.editors import compare
    from proof.hq import requests
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    heading = "Confidence"
    configuration = Configuration(privileges={"CLOUDCARE"}, flags={"CASE_LIST_LOOKUP"})
    with hq_check(configuration) as (state, record):
        app_id, module_id = _lookup_case_list(
            state, editor_driver, result_heading=heading,
            extras=[{"key": "visit_mode", "value": "'followup'"}],
        )
        _pages.set_languages(Authoring(state, {}, "lookup-confidence", operation=state.operation), app_id, ("en", "fr"))
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module_id, cookies={"lang": "en"})
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        source = operations.held_app(state, app_id).to_json()
        assert source["modules"][0]["case_details"]["short"]["lookup_field_header"] == {"en": heading}
        before = compare.build(state, app_id, record)

        fields = dict(parse_qsl(saved.save.body.decode("utf-8"), keep_blank_values=True))
        lookup = json.loads(fields["case_list_lookup"])
        lookup["lookup_field_header"] = heading
        data = [(name, fields[name]) for name in (
            "type", "short", "multi_select", "auto_select", "max_select_value",
        ) if name in fields]
        request = requests.form_post(
            state, saved.save_path, [*data, ("case_list_lookup", json.dumps(lookup))], lang="fr",
        )
        view = resolve(saved.save_path)
        response = view.func(request, *view.args, **view.kwargs)
        assert response.status_code == 200, response.content
        published = operations.held_app(state, app_id).to_json()
        assert published["modules"][0]["case_details"]["short"]["lookup_field_header"] == {"en": heading, "fr": heading}
        after = compare.build(state, app_id, record, version=before.app.version)

        key = "case_lists.m0.callout.header"
        app = operations.held_app(state, app_id)
        app.set_translations("en", {**app.translations.get("en", {}), key: "Match score"})
        app.save()
        saved_override = pages.fresh_section_save(
            editor_driver, state, pages.CASE_LIST, app_id, module_id, cookies={"lang": "en"},
        )
        assert saved_override.save and saved_override.save.status == 200 and not saved_override.refused
        app = operations.held_app(state, app_id)
        assert dict(app.get_module(0).case_details.short.lookup_field_header) == {"en": heading, "fr": heading}
        assert app.translations["en"][key] == "Match score"
        override = compare.build(state, app_id, record, version=before.app.version)
        assert compare._parsed("en/app_strings.txt", override.files["en/app_strings.txt"])[key] == "Match score"
        assert compare._parsed("fr/app_strings.txt", override.files["fr/app_strings.txt"])[key] == heading

    differences = [
        item.as_json() for item in compare_sources("lookup-confidence", source, published)
        if "/lookup_field_header" in item.at
    ]
    suite = etree.fromstring(before.files["suite.xml"])
    (locale,) = suite.findall(".//lookup/field/header/text/locale")
    key = locale.get("id")
    assert key
    built = {
        label: {
            lang: compare._parsed(f"{lang}/app_strings.txt", build.files[f"{lang}/app_strings.txt"])[key]
            for lang in ("default", "en", "fr")
        }
        for label, build in (("fallback", before), ("explicit", after))
    }
    build_differences = compare.differences(before.files, after.files)
    restore = compare.case_restore([("lookup-juniper", "visit", "Juniper", {})])
    traces = [compare.core_trace(core_runner, build, restore) for build in (before, after)]
    write_evidence("lookup-confidence-heading-respelled", {
        "sourceDifferences": differences,
        "localeKey": key,
        "headings": built,
        "buildDifferences": build_differences,
        "coreDifference": compare.first_difference(*traces),
        "listedCases": [sorted(compare.listed_cases(trace)) for trace in traces],
    })
    assert [(item["at"], item["kind"], item["before"], item["after"]) for item in differences] == [
        ("/modules/0/case_details/short/lookup_field_header/fr", "added", None, heading),
    ]
    assert all(text == heading for headings in built.values() for text in headings.values())
    assert build_differences == []
    assert compare.first_difference(*traces) is None
    assert all(compare.listed_cases(trace) == {"lookup-juniper"} for trace in traces)


def test_the_lookup_icon_can_move_to_another_path_for_the_same_image(hq, editor_driver, core_runner):
    """Both paths are real HQ media, and the Case List save keeps the exact new lookup image path."""
    from lxml import etree

    from proof.checks.compare.xml_tree import compare_xml
    from proof.checks.source import compare_sources
    from proof.editors import compare
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages

    alias = "jr://file/commcare/image/visit-lookup.png"
    kept = "jr://file/commcare/image/lookup.png"
    configuration = Configuration(privileges={"CLOUDCARE"}, flags={"CASE_LIST_LOOKUP"})
    with hq_check(configuration) as (state, record):
        app_id, module_id = _lookup_case_list(
            state, editor_driver, icon=alias,
            extras=[{"key": "visit_mode", "value": "'followup'"}],
        )
        authoring = Authoring(state, {}, "lookup-icon-path", operation=state.operation)
        _pages.upload_picture(authoring, app_id, kept)
        _pages.attach_media(authoring, app_id, alias, like=kept)
        _pages.save_menu_media(authoring, app_id, 0, image=kept)
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_LIST, app_id, module_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        source = operations.app_source(state, app_id)
        before = compare.build(state, app_id, record)

        fields = dict(parse_qsl(saved.save.body.decode("utf-8"), keep_blank_values=True))
        lookup = json.loads(fields["case_list_lookup"])
        assert lookup["lookup_image"] == alias
        lookup["lookup_image"] = kept
        data = [(name, fields[name]) for name in (
            "type", "short", "multi_select", "auto_select", "max_select_value",
        ) if name in fields]
        _hq(
            state, "edit_module_detail_screens", app_id, module_id,
            data=[*data, ("case_list_lookup", json.dumps(lookup))],
        )
        published = operations.app_source(state, app_id)
        after = compare.build(state, app_id, record, version=before.app.version)

    diff = [
        item.as_json() for item in compare_sources("lookup-icon-path", source, published)
        if item.at.endswith("/lookup_image")
    ]
    suites = [build.files["suite.xml"] for build in (before, after)]
    built = [etree.fromstring(suite).find(".//lookup").get("image") for suite in suites]
    suite_diff = [
        item.as_json() for item in compare_xml(*suites, check="proof2", document="lookup-icon-path", artifact="suite.xml")
        if "lookup" in item.at
    ]
    restore = compare.case_restore([("lookup-juniper", "visit", "Juniper", {})])
    traces = [compare.core_trace(core_runner, build, restore) for build in (before, after)]
    write_evidence("lookup-icon-source-path", {
        "sourceDifferences": diff,
        "suiteDifferences": suite_diff,
        "buildDifferences": compare.differences(before.files, after.files),
        "coreDifference": compare.first_difference(*traces),
        "listedCases": [sorted(compare.listed_cases(trace)) for trace in traces],
    })
    assert [(item["at"], item["before"], item["after"]) for item in diff] == [
        ("/modules/0/case_details/short/lookup_image", alias, kept),
    ]
    assert built == [alias, kept]
    assert compare.first_difference(*traces) is None
    assert all(compare.listed_cases(trace) == {"lookup-juniper"} for trace in traces)
