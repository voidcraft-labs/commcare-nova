"""Observe how Web Apps dispatches address answers to Search fields."""

import pytest

from proof.editors import pages
from proof.hq import operations
from proof.observe import casedata
from proof.matrix.search_address_publication import rebuild_reviewed_receivers
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import Session
from proof.webapps.test_search import _menu_requests
from proof.webapps.test_search_geocoder import PLACE, TYPE_ADDRESS, _geocoder_fields


def _same_text_receiver_fields(app):
    _geocoder_fields(app, "text")
    fields = app["modules"][0]["search_config"]["properties"]
    for field in fields:
        if field["name"] in ("village", "client_name"):
            field["receiver_expression"] = "home-region"


def test_search_address_fills_two_text_fields_with_the_same_subscription(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents
):
    document = webapps_documents["hq-search"]
    read = {
        "eval": """() => [...document.querySelectorAll('input[data-receive="home-region"]')]
            .map(input => input.value)"""
    }
    opening = [
        {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
        *steps.open_app("Client search"),
        *steps.choose("Clients"),
        *steps.choose("Followup Form"),
        steps.SCREEN,
        TYPE_ADDRESS,
        {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"}, "within": 8000},
        steps.SETTLE,
    ]

    database = casedata.document_case_database(document)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        with project.released(formplayer_runner, change=_same_text_receiver_fields, database=database) as release:
            run = Session(release, editor_driver).run([*opening, read, *steps.run_search(), steps.SCREEN])

    assert run.page_errors == []
    assert run.value(len(opening)) == ["Upper valley", "Upper valley"]
    sent = [
        entry["inputs"] for request in _menu_requests(run) if request["searched"]
        for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")
    ]
    assert len(sent) == 1
    assert sent[0]["village"] == sent[0]["client_name"] == "Upper valley"


@pytest.mark.parametrize("translation_label", [False, True], ids=["text-label", "translation-label"])
def test_calculated_choice_labels_drive_web_address_selection(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, translation_label,
):
    from proof.observe.search_address import save_search_prompts, set_district_choices

    document = webapps_documents["hq-search"]

    def change(app):
        _geocoder_fields(app, "single")
        field = next(field for field in app["modules"][0]["search_config"]["properties"]
                     if field["name"] == "district")
        field["itemset"].update(
            nodeset="instance('item-list:districts')/districts_list/*",
            label="jr:itext(name)" if translation_label else "name",
            value="id", sort="name",
        )

    read = {
        "eval": """() => {
            const select = document.querySelector('select.query-field[data-receive="home-region"]');
            return {
                choices: Object.fromEntries([...select.options].map(option => [option.value, option.text.trim()])),
                value: select.value,
            };
        }""",
    }
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        set_district_choices(project, [("0", "Upper valley"), ("-1", "Fallback")])
        menu_id = save_search_prompts(project, change)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            opening = [
                {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                TYPE_ADDRESS,
                {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
                 "within": 8000},
                steps.SETTLE,
                read,
            ]
            run = Session(release, editor_driver).run([
                *opening, *steps.type_prompt(0, "Amina"), *steps.run_search(), steps.SCREEN,
            ])
            selected = run.value(len(opening) - 1)
            requests = [list(search.params) for search in release.hq.searches]
    evidence("calculated-address-selection", {"control": selected, "searches": requests, "errors": run.page_errors})
    assert run.page_errors == []
    assert {key: selected["choices"][key] for key in ("0", "-1")} == (
        {"0": "", "-1": ""} if translation_label else
        {"0": "Upper valley", "-1": "Fallback"}
    )
    # The template enumerates the numeric option keys first. The visible
    # Upper valley match is at position 0; a missing match uses -1.
    expected = "-1" if translation_label else "0"
    assert selected["value"] == expected
    [request] = requests
    assert dict(request).get("district", ()) == (expected,)


@pytest.mark.parametrize(("picker", "opens", "receives"), [
    ("home_1", True, True), ("1home", False, False), ("-1home", False, False),
    ("1été", False, False), ("été", True, True),
    # ``#<name>_mapbox`` names the picker's place only as a plain CSS identifier: a dot reads as a class,
    # a space as a descendant (``case-search/address-picker-name-web-apps-cannot-select``).
    ("home.address", False, False), ("home address", False, False),
])
def test_native_web_address_picker_id_boundaries(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, picker, opens, receives,
):
    from proof.matrix.retain import run_bundle
    from proof.matrix.search_address_publication import saved_receiver_source
    from proof.observe.search_address import save_search_prompts

    document = webapps_documents["hq-search"]

    def change(app):
        _geocoder_fields(app, "text")
        fields = app["modules"][0]["search_config"]["properties"]
        next(field for field in fields if field["name"] == "home")["name"] = picker
        next(field for field in fields if field["name"] == "village")["receiver_expression"] = f"{picker}-region"

    opening = [
        {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
        *([TYPE_ADDRESS, {"until": "webapps/choose_address", "arg": {
             "name": PLACE["place_name"], "scope": f'[id="{picker}_mapbox"]',
         }, "within": 8000}, steps.SETTLE] if opens else []),
        {"eval": """() => ({
            address: document.querySelector('[id$="_mapbox"] input')?.value,
            village: document.querySelector('input.query-field[id="Village"]')?.value,
            picked: JSON.parse(sessionStorage.geocoderValues || "{}"),
        })"""},
    ]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu_id = save_search_prompts(project, change)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run(opening)
        if not opens:
            # Nova's reading of the saved source names the field by the class it falls in.
            with saved_receiver_source(project) as (_author, _credential, source):
                [read] = run_bundle([{"id": "unselectable-address-picker", "mode": "first-read", "input": source}])
    answer = run.value(len(opening) - 1)
    evidence("native-address-name", {"answer": answer, "errors": run.page_errors, "dialogs": run.dialogs})
    if not opens:
        assert "address" not in answer and picker not in answer["picked"], answer
        assert read["kind"] == "account", read
        assert {finding["code"] for finding in read["findings"]} == {
            "case-search/address-picker-name-begins-with-a-digit" if picker[0].isdigit()
            else "case-search/address-picker-name-web-apps-cannot-select"
        }, read["findings"]
        return
    assert run.page_errors == []
    assert answer["address"] == answer["picked"][picker] == PLACE["place_name"]
    assert answer["village"] == ("Upper valley" if receives else "")


@pytest.mark.parametrize(("expression", "result"), [
    ("home", "typed value"), ("home||city", "typed value"), ("home||city||region", "typed value"),
    ("absent", "typed value"), ("home-city name", ""), ("home-", ""),
    ("home-école||region-field group", "Upper valley"), ("home-region-", "Upper valley"),
    ("home-geopoint||constructor", " ".join(map(str, reversed(PLACE["geometry"]["coordinates"])))),
], ids=["own-topic", "no-address-token", "three-tokenless", "absent-topic", "space-topic", "blank-token",
        "unicode-alternative", "trailing-suffix", "unreachable-inherited-component"])
def test_editor_keeps_malformed_receiver_and_only_the_matching_topic_fails(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence, expression, result
):
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty

    document = webapps_documents["hq-search"]
    database = casedata.document_case_database(document)
    opening = [
        {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
        *steps.open_app("Client search"),
        *steps.choose("Clients"),
        *steps.choose("Followup Form"),
        steps.SCREEN,
        *steps.fill('input.query-field[id="Village"]', "typed value"),
        TYPE_ADDRESS,
        {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"}, "within": 8000},
        steps.SETTLE,
    ]
    read = {
        "eval": """() => Object.fromEntries([...document.querySelectorAll('input.query-field[data-receive]')]
            .filter(input => input.dataset.receive)
            .map(input => [input.dataset.receive, input.value]))"""
    }

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        source = app.to_json()
        _geocoder_fields(source, "text")
        fields = source["modules"][0]["search_config"]["properties"]
        next(field for field in fields if field["name"] == "client_name")["receiver_expression"] = "home-region"
        next(field for field in fields if field["name"] == "village")["receiver_expression"] = expression
        menu = app.modules[0]
        menu_id = menu.unique_id
        menu.search_config.properties = [CaseSearchProperty.wrap(field) for field in fields]
        app.cloudcare_enabled = source["cloudcare_enabled"]
        app.save()

        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_LIST, project.app_id, menu_id)
        current = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu_id)
        retained = {
            field.name: field.receiver_expression for field in current.search_config.properties
            if field.name in {"client_name", "village"}
        }
        evidence("search-address-malformed-editor", {
            "requested": expression, "status": saved.save.status if saved.save else None,
            "alerts": saved.alerts, "retained": retained,
        })
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        assert retained == {"client_name": "home-region", "village": expression}

        if expression != "home":
            emitted = rebuild_reviewed_receivers(project, {"client_name": "home-region", "village": expression})
            evidence("search-address-reviewed-aliases", emitted)
            # The emitted result also has to survive the native editor again.
            resaved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_LIST, project.app_id, menu_id)
            assert resaved.save and resaved.save.status == 200 and not resaved.refused, resaved.alerts
            current = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu_id)
            assert {
                field.name: field.receiver_expression for field in current.search_config.properties
                if field.receiver_expression
            } == emitted

        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([*opening, read])

    values = run.value(len(opening))
    evidence("search-address-malformed-topic", {"values": values, "pageErrors": run.page_errors})
    assert values == {"home-region": "Upper valley", expression: result}
    if expression == "home":
        assert len(run.page_errors) == 1 and "reading 'split'" in str(run.page_errors[0]), run.page_errors
    else:
        assert run.page_errors == []


@pytest.mark.parametrize("active", [True, False], ids=["published-topic", "unused-topic"])
@pytest.mark.parametrize("widget", ["date", "daterange", "checkbox", "barcode_scan", "address"])
def test_editor_drops_address_receivers_on_widgets_without_a_receiver_setting(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, active, widget,
):
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty

    document = webapps_documents["hq-search"]
    database = casedata.document_case_database(document)
    selector = "home-region" if active else "absent-region"
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        source = app.to_json()
        _geocoder_fields(source, "text")
        fields = source["modules"][0]["search_config"]["properties"]
        name = "district" if widget == "checkbox" else "village"
        field = next(field for field in fields if field["name"] == name)
        field["receiver_expression"] = selector
        if widget in {"address", "barcode_scan"}:
            field["appearance"] = widget
        else:
            field["input_"] = widget
        menu = app.modules[0]
        menu.search_config.properties = [CaseSearchProperty.wrap(field) for field in fields]
        app.cloudcare_enabled = source["cloudcare_enabled"]
        app.save()
        held = operations.held_app(project.unit, project.app_id).get_module(0).search_config.properties
        before_save = next(field for field in held if field.name == name)
        assert before_save.receiver_expression == selector
        result = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu.unique_id)
        assert result.save and result.save.status == 200 and not result.refused, result
        held = operations.held_app(project.unit, project.app_id).get_module(0).search_config.properties
        after_save = next(field for field in held if field.name == name)
        assert (after_save.appearance, after_save.input_) == (before_save.appearance, before_save.input_)
        assert after_save.receiver_expression is None

        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN,
                TYPE_ADDRESS,
                {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
                 "within": 8000},
                steps.SETTLE,
                {"eval": """() => Object.fromEntries([...document.querySelectorAll('input.query-field[data-receive]')]
                    .filter(input => input.dataset.receive).map(input => [input.dataset.receive, input.value]))"""},
                steps.SCREEN,
            ])
    values = run.value(-2)
    evidence("native-address-receiver-widget", {
        "widget": widget, "active": active, "values": values,
        "pageErrors": run.page_errors, "screens": run.screens,
    })
    assert not run.page_errors
    assert selector not in values


@pytest.mark.parametrize(("matched", "excluded"), [
    (True, True), (False, True), (True, False),
], ids=["matched-excluded", "unmatched-excluded", "matched-direct-filter"])
def test_hidden_address_receiver_survives_editor_save_and_supplies_the_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, matched, excluded,
):
    from dataclasses import replace

    from corehq.apps.app_manager.models import CaseSearchProperty

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        menu = app.modules[0]
        source = app.to_json()
        _geocoder_fields(source, "text")
        fields = source["modules"][0]["search_config"]["properties"]
        picker_start = "concat('Visit ', 'site ', 'area')"
        next(field for field in fields if field["name"] == "home")["default_value"] = picker_start
        supplier = next(field for field in fields if field["name"] == "village")
        receiver = ("home" if matched else "other") + "-region"
        supplier.update(hidden=True, exclude=excluded, receiver_expression=receiver, default_value="'Opening value'",
                        allow_blank_value=True)
        menu.search_config.properties = [CaseSearchProperty.wrap(field) for field in fields]
        app.cloudcare_enabled = True
        app.save()
        for _ in range(2):
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
            held = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu.unique_id)
            assert next(p for p in held.search_config.properties if p.name == "home").default_value == picker_start
            actual = next(p for p in held.search_config.properties if p.name == "village")
            assert actual.hidden and actual.exclude == excluded and actual.allow_blank_value and actual.receiver_expression == receiver
        assert rebuild_reviewed_receivers(project, {"village": receiver}) == {"village": receiver}
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        final = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu.unique_id)
        picker = next(p for p in final.search_config.properties if p.name == "home")
        assert picker.default_value == picker_start and picker.exclude
        field = next(p for p in final.search_config.properties if p.name == "village")
        assert field.hidden and field.exclude == excluded and field.allow_blank_value and field.receiver_expression == receiver
        database = casedata.document_case_database(document)
        if not excluded:
            fixture = next(case for case in database.cases if case.case_type == "client")
            examples = tuple(replace(fixture, case_id=case_id, name=case_id, properties=(
                ("village", village), ("last_visit", "2025-01-01"),
            )) for case_id, village in (("match-village", "Upper valley"), ("other-village", "Plain")))
            database = replace(database, cases=(*database.cases, *examples))
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                TYPE_ADDRESS, {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
                               "within": 8000}, steps.SETTLE, *steps.run_search(), steps.SCREEN,
            ])
            requests = [entry["inputs"] for req in _menu_requests(run) if req["searched"]
                        for entry in req["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            evidence("hidden-address-receiver", {"requests": requests, "screens": run.screens})
            assert run.page_errors == [] and run.dialogs == [], (run.page_errors, run.dialogs)
            assert requests == [{"village": "Upper valley" if matched else "Opening value"}], requests

            if not excluded:
                case_ids = [row["id"] for row in run.screens[-1]["list"]["rows"]]
                assert case_ids == ["row-match-village"], case_ids


def test_automatic_search_reads_the_address_start_and_manual_search_uses_its_receiver(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty, DefaultCaseSearchProperty

    document = webapps_documents["hq-search"]
    beginning = "concat('Visit ', 'site ', 'area')"
    picker = "instance('search-input:results')/input/field[@name = 'home']"
    predicate = f"""if({picker} = 'Visit site area', "case_name = 'Amina'", 'match-all()')"""
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        menu = app.modules[0]
        source = app.to_json()
        _geocoder_fields(source, "text")
        fields = source["modules"][0]["search_config"]["properties"]
        next(f for f in fields if f["name"] == "home")["default_value"] = beginning
        next(f for f in fields if f["name"] == "village")["receiver_expression"] = "home-region"
        menu.search_config.properties = [CaseSearchProperty.wrap(f) for f in fields]
        menu.search_config.default_search = True
        menu.search_config.default_properties = [DefaultCaseSearchProperty.wrap({
            "property": "_xpath_query", "defaultValue": predicate,
        })]
        app.cloudcare_enabled = True
        app.save()
        for stage in ("hq", "nova"):
            if stage == "nova":
                rebuild_reviewed_receivers(project, {"village": "home-region"})
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            held = operations.held_app(project.unit, project.app_id).modules[0]
            assert held.search_config.default_search
            assert next(f for f in held.search_config.properties if f.name == "home").default_value == beginning
            with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
                opening = [
                    {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    steps.SCREEN,
                ]
                run = Session(release, editor_driver).run([
                    *opening, TYPE_ADDRESS,
                    {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
                     "within": 8000}, steps.SETTLE, *steps.run_search(), steps.SCREEN,
                ])
                requests = _menu_requests(run)
                searches = [dict(search.params) for search in release.hq.searches]
            evidence(f"address-start-automatic-and-manual-{stage}", {
                "hqSearches": searches, "requests": requests, "screens": run.screens, "errors": run.page_errors,
            })
            assert not run.page_errors and not run.dialogs
            assert any(request["searched"] and not request["queryData"] for request in requests), requests
            manual = [item["inputs"] for request in requests if request["searched"]
                      for item in request["queryData"].values() if isinstance(item, dict) and item.get("execute")]
            assert manual == [{"village": "Upper valley"}], manual
            assert len(searches) == 2 and "case_name = 'Amina'" in searches[0]["_xpath_query"], searches
            assert "match-all()" in searches[1]["_xpath_query"] and all("home" not in q for q in searches), searches


@pytest.mark.parametrize(("topic", "value_after", "another_picker"), [
    ("1st_home", None, False), ("café", "Upper valley", False), ("home-area", "Typed by worker", False),
    ("-", "Typed by worker", False), ("home", "Upper valley", True),
], ids=["digit-led", "unicode", "hyphenated", "single-hyphen", "receiver-equals-another-picker"])
def test_the_address_receives_only_the_topic_web_apps_subscribes_to(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, topic, value_after, another_picker,
):
    from proof.matrix.registry import load_variants
    from proof.matrix.retain import run_bundle
    from proof.matrix.search_address_publication import saved_receiver_source
    from proof.observe.search_address import save_search_prompts

    receiver = "absent-region" if topic == "-" else f"{topic}-region"

    def configure(app):
        _geocoder_fields(app, "text")
        fields = app["modules"][0]["search_config"]["properties"]
        address = next(field for field in fields if field["name"] == "home")
        if value_after is None:
            witness = next(row for row in load_variants() if row.id == "hq-search/digit-led-address-picker-does-not-mount")
            address.update(witness.change["value"])
            assert address["name"] == topic
        else:
            address["name"] = topic
        next(field for field in fields if field["name"] == "village")["receiver_expression"] = receiver
        if another_picker:
            fields.insert(1, {**address, "name": receiver, "label": {"en": "Another address"}})

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu_id = save_search_prompts(project, configure)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        held = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu_id)
        assert any(field.name == topic and field.appearance == "address" for field in held.search_config.properties)
        assert next(field for field in held.search_config.properties if field.name == "village").receiver_expression == receiver

        database = casedata.document_case_database(document)
        opening = [
            {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
            *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
            *steps.fill('input.query-field[id="Village"]', "Typed by worker"),
        ]
        if value_after is None:
            # HQ builds the saved prompt, but the unescaped CSS ID is not
            # a valid selector for the Mapbox widget.
            state = {"eval": """() => ({
                target: !!document.getElementById('1st_home_mapbox'),
                picker: !!document.querySelector('[id$=_mapbox] input.mapboxgl-ctrl-geocoder--input'),
            })"""}
            with project.released(formplayer_runner, database=database) as release:
                run = Session(release, editor_driver).run([*opening, state])
            observed = run.value(len(opening))
            evidence("address-topic-key-unavailable", {"topic": topic, "widget": observed})
            assert observed == {"target": True, "picker": False}
            with saved_receiver_source(project) as (_author, _credential, source):
                [read] = run_bundle([{
                    "id": "unavailable-address-picker", "mode": "first-read", "input": source,
                }])
            assert read["kind"] == "account", read
            assert {finding["code"] for finding in read["findings"]} == {
                "case-search/address-picker-name-begins-with-a-digit"
            }
            return
        receivers = rebuild_reviewed_receivers(project, {"village": receiver}, evidence=evidence)
        assert receivers == {"village": receiver}
        reopened = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        opening.extend([
            TYPE_ADDRESS,
            {"until": "webapps/choose_address",
             "arg": {"name": PLACE["place_name"], "scope": f'[id="{topic}_mapbox"]'}, "within": 8000},
            steps.SETTLE,
        ])
        read = {"eval": """() => document.querySelector('input.query-field[id="Village"]').value"""}
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([*opening, read])
        observed = run.value(len(opening))
        evidence("address-topic-key", {"topic": topic, "receiver": observed, "pageErrors": run.page_errors})
        assert run.page_errors == []
        assert observed == value_after


def test_hidden_picker_survives_hq_save_and_nova_publication(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from proof.observe.search_address import save_search_prompts

    document = webapps_documents["hq-search"]
    default = "concat('18 ', 'Visit ', 'Road')"

    def configure(app):
        _geocoder_fields(app, "text")
        fields = app["modules"][0]["search_config"]["properties"]
        next(field for field in fields if field["name"] == "home").update(
            hidden=True, default_value=default,
        )

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu = save_search_prompts(project, configure)

        def save():
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            module = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu)
            [picker] = [field for field in module.search_config.properties if field.name == "home"]
            assert picker.hidden and picker.appearance == "address" and picker.default_value == default

        def worker(label):
            with project.released(formplayer_runner, database=casedata.document_case_database(document), label=label) as release:
                inspect = {"eval": """() => {
                    const holder = document.getElementById('home_mapbox');
                    return { hidden: Boolean(holder?.closest('.d-none')),
                             village: Boolean(document.querySelector('input.query-field[id="Village"]')) };
                }"""}
                opening = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form")]
                run = Session(release, editor_driver).run([*opening, inspect, *steps.run_search(), steps.SCREEN])
            assert not run.page_errors and not run.dialogs
            assert run.value(len(opening)) == {"hidden": True, "village": True}
            sent = [entry["inputs"] for request in _menu_requests(run) if request["searched"]
                    for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
            assert sent == [{}], sent
            evidence(f"hidden-address-picker-{label}", {"inputs": sent, "screens": run.screens})

        save()
        worker("source")
        assert rebuild_reviewed_receivers(project, {"village": "home-us_state||city"}, evidence=evidence) == {
            "village": "home-us_state||city",
        }
        save()
        worker("reopened")


@pytest.mark.parametrize(
    ("expression", "office_picker", "from_home", "from_office"),
    [
        ("home office-region", "office", "Upper valley", "Upper valley"),
        ("home.namespace office-region", "office", "Upper valley", "Upper valley"),
        ("home.namespace-region", "office", "Upper valley", "typed again"),
        ("home absent-region", "office", "Upper valley", "typed again"),
        ("home mouseenter.neighborhood-region", "mouseover", "Upper valley", "Upper valley"),
    ],
    ids=["two-pickers", "namespaced-and-plain", "one-namespaced-picker", "picker-and-unused-topic", "event-alias"],
)
def test_address_receiver_uses_all_published_events_in_the_saved_subscription(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, expression, office_picker, from_home, from_office,
):
    """A saved receive topic can be an event list, with native jQuery namespaces."""
    from dataclasses import replace

    from lxml import etree

    from corehq.form_processor.models import CommCareCase

    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.search_address import save_search_prompts

    def change(app):
        _geocoder_fields(app, "text")
        prompts = app["modules"][0]["search_config"]["properties"]
        address = next(prompt for prompt in prompts if prompt["name"] == "home")
        prompts.insert(1, {**address, "name": office_picker, "label": {"en": "Office address"}})
        village = next(prompt for prompt in prompts if prompt["name"] == "village")
        village["receiver_expression"] = expression

    def choose(picker):
        selector = f"#{picker}_mapbox"
        return [
            {"eval": TYPE_ADDRESS["eval"].replace("[id$=_mapbox]", selector)},
            {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": selector},
             "within": 8000},
            steps.SETTLE,
        ]

    read = {"eval": """() => document.querySelector('input.query-field[id="Village"]').value"""}
    document = webapps_documents["hq-search"]
    seed = casedata.document_case_database(document)
    source = next(case for case in seed.cases if case.case_type == "client")
    selected, unrelated = (
        replace(
            source, case_id=case_id, name=village, owner_id=seed.user_id,
            properties=(("village", village), ("district", "d1"), ("last_visit", "2025-01-01")),
            indices=(),
        )
        for case_id, village in (("shared-address-client", "Upper valley"), ("other-client", "Lower valley"))
    )
    database = replace(seed, cases=(selected, unrelated))
    base = registry.base("hq-search")
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, base.id, editor_driver, project.unit.operation)
        _pages.save_case_actions(author, project.app_id, 0, 1, updates={"visit_note": "/data/visit_note"})
        menu = save_search_prompts(project, change)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        stored = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu)
        assert next(prompt.receiver_expression for prompt in stored.search_config.properties
                    if prompt.name == "village") == expression

        def observe(stage):
            opening = [
                {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                *steps.open_app("Client search"),
                *steps.choose("Clients"),
                *steps.choose("Followup Form"),
                steps.SCREEN,
                *choose("home"),
            ]
            after_home = [read, *steps.fill('input.query-field[id="Village"]', "typed again"), *choose(office_picker)]
            actions = [*opening, *after_home, read, *steps.run_search(), *steps.arrive(any_screen=True), steps.SCREEN]
            should_submit = from_office == "Upper valley"
            answer = f"Verified the Upper valley visit in {stage}"
            if should_submit:
                actions.extend([
                    *steps.select_case(selected.case_id), *steps.arrive(form=True), steps.SCREEN,
                    *steps.answer("0", answer), *steps.submit_form(),
                ])
            with project.released(formplayer_runner, database=database, label=stage) as release:
                with release.run("follow up after filling Search from either address"):
                    run = Session(release, editor_driver)._run(actions, release.acting, deadline=45)
                    effects = {}
                    if should_submit:
                        [response] = run.answered("submit-all")
                        assert response.json()["status"] == "success", response.json()
                        [submission] = release.hq.submissions
                        posted = etree.fromstring(submission.instance)
                        assert posted.findtext(".//{*}case/{*}update/{*}visit_note") == answer
                        effects = {
                            case.case_id: CommCareCase.objects.get_case(case.case_id, release.domain).case_json.get("visit_note")
                            for case in (selected, unrelated)
                        }
            evidence(f"address-event-list-{stage}", {
                "selector": expression, "outcomes": run.outcomes, "pageErrors": run.page_errors,
                "screens": run.screens, "effects": effects,
            })
            if should_submit:
                result, form = run.screens[-2:]
                assert [row["id"] for row in result["list"]["rows"]] == [f"row-{selected.case_id}"]
                assert form["form"]["questions"][0]["label"] == (
                    "How did the visit go?" if stage == "hq" else "Record the visit for the linked case"
                )
                assert effects == {selected.case_id: answer, unrelated.case_id: None}
            assert not run.page_errors, run.page_errors
            assert not any(outcome.get("missed") for outcome in run.outcomes), run.outcomes
            assert run.value(len(opening)) == from_home
            assert run.value(len(opening) + len(after_home)) == from_office
            [sent] = [row["inputs"] for request in _menu_requests(run) if request["searched"]
                      for row in request["queryData"].values() if isinstance(row, dict) and row.get("execute")]
            assert sent["village"] == from_office

        observe("hq")
        later_review = republish_linked_form(
            author, base, project.app_id, 0, 1, "/data/visit_note", "address-event-list",
            capture_source=lambda source: evidence("address-event-list-reader-source", source),
        )
        reopened = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
        stored = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu)
        assert next(prompt.receiver_expression for prompt in stored.search_config.properties
                    if prompt.name == "village") == expression
        observe("nova-published-and-reopened")
        later_review()


@pytest.mark.parametrize(
    ("selector", "outcome"),
    [
        pytest.param("home office", "missing-component", id="two-live-topics-without-a-component"),
        pytest.param("home.namespace", "missing-component", id="live-namespaced-topic-without-a-component"),
        pytest.param("absent nobody", "dormant", id="two-dormant-topics-without-a-component"),
        pytest.param("absent.namespace", "dormant", id="dormant-namespaced-topic-without-a-component"),
        pytest.param("   ", "dormant", id="whitespace-only-topics"),
        pytest.param("absent.one nobody-constructor", "dormant", id="dormant-reserved-component"),
        pytest.param('absent.one nobody-region"x', "dormant", id="dormant-quoted-selector"),
        pytest.param("records:lookup-region", "dormant", id="dormant-punctuated-event"),
        pytest.param("instance('casedb')/casedb/case/@case_id", "dormant", id="dormant-event-spelled-like-xpath"),
        pytest.param("home discarded-region\\x", "selector-misses", id="escaped-receiver-selector"),
        pytest.param('home discarded-region"x', "invalid-selector", id="quoted-receiver-selector"),
    ],
)
def test_address_receiver_distinguishes_dormant_subscriptions_from_worker_failures(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, selector, outcome,
):
    from proof.observe.search_address import save_search_prompts

    def configure(app):
        _geocoder_fields(app, "text")
        prompts = app["modules"][0]["search_config"]["properties"]
        home = next(prompt for prompt in prompts if prompt["name"] == "home")
        prompts.insert(1, {**home, "name": "office", "label": {"en": "Office address"}})
        village = next(prompt for prompt in prompts if prompt["name"] == "village")
        village["receiver_expression"] = selector

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu = save_search_prompts(project, configure)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        module = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu)
        assert next(prompt.receiver_expression for prompt in module.search_config.properties
                    if prompt.name == "village") == selector
        check = {"eval": """() => {
            const input = document.querySelector('input.query-field[id="Village"]');
            return { selector: input?.dataset.receive, value: input?.value };
        }"""}
        opening = [
            {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
            *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
            *steps.fill('input.query-field[id="Village"]', "Before the address"),
            check,
            TYPE_ADDRESS,
            {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
             "within": 8000},
            steps.SETTLE,
        ]
        def observe(stage):
            with project.released(formplayer_runner, database=casedata.document_case_database(document), label=stage) as release:
                run = Session(release, editor_driver).run([*opening, check, *steps.run_search(), steps.SCREEN])
            evidence(f"address-subscription-worker-boundary-{stage}", {
                "requested": selector, "expected": outcome, "outcomes": run.outcomes, "errors": run.page_errors,
            })
            assert run.value(len(opening)) == {"selector": selector, "value": "Before the address"}
            if outcome == "dormant":
                assert not run.page_errors
                [sent] = [row["inputs"] for request in _menu_requests(run) if request["searched"]
                          for row in request["queryData"].values() if isinstance(row, dict) and row.get("execute")]
                assert sent["village"] == "Before the address"
            else:
                [error] = run.page_errors
                reason = {
                    "missing-component": "reading 'split'",
                    "selector-misses": "reading 'multiple'",
                    "invalid-selector": "unrecognized expression",
                }[outcome]
                assert reason in str(error), error

        observe("hq")
        if outcome == "dormant":
            from proof.editors.test_first_advanced_parent_write import republish_linked_form
            from proof.matrix import registry
            from proof.matrix.authoring import Authoring

            base = registry.base("hq-search")
            author = Authoring(project.unit, {}, base.id, editor_driver, project.unit.operation)
            later_review = republish_linked_form(
                author, base, project.app_id, 0, 1, "/data/visit_note", "dormant-address-subscription",
            )
            reopened = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened
            stored = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu)
            assert next(prompt.receiver_expression for prompt in stored.search_config.properties
                        if prompt.name == "village") == selector
            observe("nova-published-and-reopened")
            later_review()


@pytest.mark.parametrize(
    "event",
    [
        pytest.param("unused", id="ordinary-unused-event"),
        pytest.param("textchange", id="textchange-hook"),
        pytest.param("hastext", id="hastext-hook"),
        pytest.param("notext", id="notext-hook"),
        pytest.param("mousewheel", id="mousewheel-hook"),
    ],
)
def test_search_subscription_runs_the_event_setup_before_any_picker_is_used(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, event,
):
    from proof.observe.search_address import save_search_prompts

    selector = f"home {event}-region"

    def configure(app):
        _geocoder_fields(app, "text")
        prompts = app["modules"][0]["search_config"]["properties"]
        village = next(prompt for prompt in prompts if prompt["name"] == "village")
        village["receiver_expression"] = selector

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu = save_search_prompts(project, configure)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        stored = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu)
        assert next(prompt.receiver_expression for prompt in stored.search_config.properties
                    if prompt.name == "village") == selector
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                steps.SETTLE, steps.SCREEN,
            ])
    evidence("address-subscription-setup", {
        "selector": selector, "screens": run.screens, "pageErrors": run.page_errors,
        "outcomes": run.outcomes,
    })
    assert not any(outcome.get("missed") for outcome in run.outcomes), run.outcomes
    worker = run.screens[-1]
    rows = {row["id"] for row in worker.get("list", {}).get("rows", [])}
    if event == "unused":
        assert worker["breadcrumbs"][-1] == "Followup Form", worker
        assert {"row-home", "row-village"} <= rows, worker
    else:
        # The Web Apps navigation error handler keeps the previous menu on
        # screen after the Search view's constructor fails.
        assert worker["breadcrumbs"][-1] == "Clients", worker
        assert not rows and worker["route"]["selections"] == ["0", "1"], worker


@pytest.mark.parametrize(
    "receiver",
    [
        "formplayer.change_lang-0",
        "formplayer.change_lang-length",
        "formplayer.change_lang-region",
        "formplayer.another_event-0",
    ],
)
def test_search_receiver_stays_dormant_when_the_worker_changes_language(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, receiver,
):
    """Keep the saved subscriptions and observe whether native language navigation invokes them."""
    from proof.observe.search_address import save_search_prompts

    def configure(app):
        _geocoder_fields(app, "text")
        village = next(prompt for prompt in app["modules"][0]["search_config"]["properties"]
                       if prompt["name"] == "village")
        village["receiver_expression"] = receiver
        client = next(prompt for prompt in app["modules"][0]["search_config"]["properties"]
                      if prompt["name"] == "client_name")
        client["receiver_expression"] = "home-region"

    document = webapps_documents["hq-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        app.langs = ["en", "fr"]
        app.build_langs = ["en", "fr"]
        app.save()
        menu = save_search_prompts(project, configure)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        module = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu)
        assert next(prompt.receiver_expression for prompt in module.search_config.properties
                    if prompt.name == "village") == receiver
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run([
                {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                *steps.fill('input.query-field[id="Village"]', "Before switching"),
                {"eval": """() => {
                    window.novaObservedLanguageReceiver = [];
                    const prototype = HTMLInputElement.prototype;
                    const value = Object.getOwnPropertyDescriptor(prototype, 'value');
                    Object.defineProperty(prototype, 'value', {
                        ...value,
                        set(next) {
                            value.set.call(this, next);
                            if (this.dataset.receive) {
                                window.novaObservedLanguageReceiver.push([this.dataset.receive, value.get.call(this)]);
                            }
                        },
                    });
                }"""},
                TYPE_ADDRESS,
                {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
                 "within": 8000},
                steps.SETTLE,
                *steps.choose_language("fr", steps.arrive(any_screen=True)),
                steps.SCREEN,
                {"eval": "() => window.novaObservedLanguageReceiver"},
            ])
    navigations = [(exchange.request_json() or {}).get("locale") for exchange in run.answered("navigate_menu")]
    writes = run.value(-1)
    evidence(f"language-event-search-receiver-{receiver}", {
        "receiver": receiver, "locales": navigations, "errors": run.page_errors,
        "outcomes": run.outcomes, "screens": run.screens, "receiverWrites": writes,
    })
    assert not run.page_errors and not any(outcome.get("missed") for outcome in run.outcomes)
    assert navigations[-1] == "fr"
    assert ("home-region", "Upper valley") in [tuple(write) for write in writes]
    assert [value for event, value in writes if event == receiver] == []
