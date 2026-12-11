"""The Web Apps query screen broadcasts a selected address to its configured fields."""

import pytest

from proof.editors import pages
from proof.hq import operations
from proof.matrix.registry import load_variants
from proof.observe import casedata
from proof.observe.search_address import (
    address_default_database,
    built_address_default,
    enable_address_search,
    save_address_default,
)
from proof.webapps import hq as webapps_hq
from proof.webapps import steps
from proof.webapps.session import SMALL_SCREEN, Session
from proof.webapps.test_question_display import ADDRESS
from proof.webapps.test_search import _menu_requests

PLACE = {
    **ADDRESS,
    "place_name": "18 Visit Road, Example Town, Upper valley",
    "context": [*ADDRESS["context"], {"id": "region.proof-valley", "text": "Upper valley"}],
}


# Each pair is the value and label on a real HQ fixture row, before Web Apps
# constructs its display dictionary. The final two columns are the selection
# after an address match and after clearing the picker.
ADDRESS_LOOKUP_CASES = {
    "single-positional": ((("0", "Plain"), ("1", "Upper valley")), ("Upper valley", "1"), ""),
    "single-duplicate": ((("shared", "Plain"), ("shared", "Upper valley")), ("", None), ""),
    "single-sparse": ((("0", "Plain"), ("2", "Upper valley")), ("", None), ""),
    "single-wrong-key": ((("1", "Plain"), ("2", "Upper valley")), ("Plain", "1"), ""),
    "single-clear-key": ((("-1", "Plain"), ("1", "Upper valley")), ("", None), "Plain"),
    "single-ambiguous": ((("4", "Upper valley"), ("5", "Upper valley")), ("", None), ""),
    "duplicate-key": ((("shared", "Plain"), ("shared", "Upper valley")), ("Upper valley", "shared"), "Upper valley"),
}


SERVICE_CASES = ("service-projectdb", "service-elasticsearch")


def _address_service(project, mode):
    from proof.hq.project_search import install_project_searches
    from proof.hq import operations

    service = {"id": 63, "version": 1, "name": "Address directory",
               "parameters": [{"name": "district", "type": "text"}]}
    if mode == "service-projectdb":
        service["sql"] = "SELECT case_id, case_name FROM visit WHERE prop__district = :district"
    else:
        service.update(case_type="visit", properties=[{"name": "district", "data_type": "plain"}],
                       query={"type": "all", "children": [{"type": "component", "field": "district",
                              "operator": "equals", "inputs": {"value": {"type": "parameter", "value": "district"}}}]})
    with project.unit.operation("address-directory", mode.encode()), project.unit.app_save():
        install_project_searches(project.unit, [service])
        app = operations.held_app(project.unit, project.app_id)
        app.modules[0].search_config.case_search_endpoint_id = service["id"]
        app.modules[0].search_config.default_properties = []
        app.save()
    return str(service["id"])


def _geocoder_fields(app, mode):
    app["cloudcare_enabled"] = True
    fields = app["modules"][0]["search_config"]["properties"]
    village = next(field for field in fields if field["name"] == "village")
    district = next(field for field in fields if field["name"] == "district")
    if mode in ("text", "combined"):
        village["receiver_expression"] = "home-us_state||city"
    if mode == "receiver-suffix":
        village["receiver_expression"] = "home-city-extra"
    if mode == "canonical-city":
        village["receiver_expression"] = "home-city"
    if mode in ("lookup", "combined", "single") or mode in ADDRESS_LOOKUP_CASES or mode in SERVICE_CASES:
        district["receiver_expression"] = "home-region"
        district["input_"] = "select1" if mode.startswith("single") else "select"
    fields.insert(0, {
        "doc_type": "CaseSearchProperty", "name": "home",
        "label": {"en": "Find an address"}, "appearance": "address",
        "exclude": True,
    })


@pytest.mark.parametrize("variant_name", [
    "address-picker-with-stored-default",
    "address-picker-with-a-calculated-default",
    "address-picker-with-a-session-derived-default",
    "address-picker-with-a-worker-id-default",
    "address-picker-with-a-device-id-default",
    "address-picker-with-an-app-version-default",
    "address-picker-with-a-clock-drift-default",
    "address-picker-with-a-three-part-saved-default",
])
def test_saved_address_default_stays_out_of_signed_web_search(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, variant_name
):
    document = webapps_documents["hq-search"]
    variant = next(row for row in load_variants() if row.id == f"hq-search/{variant_name}")
    expected_default = variant.change["value"]["default_value"]
    address = {
        "eval": """() => document.querySelector('#village_mapbox input.mapboxgl-ctrl-geocoder--input')?.value"""
    }
    opening = [
        {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
        *steps.open_app("Client search"),
        *steps.choose("Clients"),
        *steps.choose("Followup Form"),
        steps.SCREEN,
    ]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu_id = save_address_default(project, variant.change)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_LIST, project.app_id, menu_id)
        menu = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu_id)
        field = next(field for field in menu.search_config.properties if field.name == "village")
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        assert (field.appearance, field.exclude, field.default_value) == ("address", False, expected_default)
        assert field.receiver_expression in (None, "")

        with project.released(formplayer_runner, database=address_default_database(document)) as release:
            built = built_address_default(release.archive(), expected_default)
            run = Session(release, editor_driver).run([
                *opening, address, TYPE_ADDRESS,
                {"until": "webapps/choose_address",
                 "arg": {"name": PLACE["place_name"], "scope": "#village_mapbox"}, "within": 8000},
                steps.SETTLE, address, *steps.type_prompt(0, "Amina"), *steps.run_search(), steps.SCREEN,
            ])
            requests = [
                entry["inputs"] for request in _menu_requests(run) if request["searched"]
                for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")
            ]
            hq_searches = [dict(search.params) for search in release.hq.searches]
    initial, selected = run.value(len(opening)), run.value(len(opening) + 4)
    evidence(variant_name, {
        "hqSave": saved.save.status, "built": built, "initial": initial,
        "selected": selected, "workerSubmitted": requests, "hqSearch": hq_searches,
        "pageErrors": run.page_errors,
    })
    assert run.page_errors == []
    assert initial == "" and selected == PLACE["place_name"]
    assert requests == [{"client_name": "Amina"}], requests
    assert any("case_name = 'Amina'" in search.get("_xpath_query", []) for search in hq_searches), hq_searches
    assert hq_searches and all("village" not in search and "Old address" not in str(search) for search in hq_searches), hq_searches


def test_case_list_editor_keeps_search_address_receivers_after_reopening(
    hq, core_runner, editor_driver, webapps_documents, evidence
):
    from corehq.apps.app_manager.models.case_search import CaseSearchProperty

    document = webapps_documents["hq-search"]

    def fields_in(module):
        return [
            (field.name, field.appearance, field.input_, field.receiver_expression)
            for field in module.search_config.properties
            if field.name in {"home", "district", "village"}
        ]

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        app = operations.held_app(project.unit, project.app_id)
        source = app.to_json()
        _geocoder_fields(source, "combined")
        menu = app.modules[0]
        menu_id = menu.unique_id
        menu.search_config.properties = [
            CaseSearchProperty.wrap(field) for field in source["modules"][0]["search_config"]["properties"]
        ]
        app.save()
        before = fields_in(menu)
        assert before[0][:2] == ("home", "address")
        assert ("village", None, None, "home-us_state||city") in before
        assert ("district", None, "select", "home-region") in before
        saves = []
        for _ in range(2):
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_LIST, project.app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            current = operations.held_app(project.unit, project.app_id).get_module_by_unique_id(menu_id)
            saves.append(fields_in(current))
    evidence("search-address-case-list-resave", {"before": before, "saves": saves})
    assert saves == [before, before]


RECEIVERS = {
    "eval": """() => {
        const city = document.querySelector('input.query-field[id="Village"]');
        const choices = [...document.querySelectorAll('select.query-field')];
        if (!city || choices.length !== 1) throw Error("The expected Village and District controls are missing");
        const [district] = choices;
        return {
            city: city.value,
            district: district.selectedOptions[0]?.textContent.trim() || "",
            districtValue: district.value,
            districtChoices: [...district.options].map(option => [option.value, option.text.trim()]),
            address: JSON.parse(sessionStorage.geocoderValues || "{}").home || null,
            addressDisplayed: document.querySelector('#home_mapbox input')?.value || "",
            suggestions: [...document.querySelectorAll('#home_mapbox ul.suggestions li')].map(li => li.textContent.trim()),
            lookups: performance.getEntriesByType('resource')
                .filter(entry => entry.name.includes('/geocoding/'))
                .map(entry => new URL(entry.name).pathname),
            fields: [...document.querySelectorAll('.query-field')].map(field => ({
                tag: field.tagName, id: field.id, receiver: field.dataset.receive || null,
            })),
        };
    }"""
}
TYPE_ADDRESS = {
    "eval": """() => {
        const input = document.querySelector('[id$=_mapbox] input.mapboxgl-ctrl-geocoder--input');
        if (!input) throw Error("Search does not offer an address input");
        input.focus();
        input.value = "Visit Road";
        input.dispatchEvent(new KeyboardEvent("keydown", {key:"d", bubbles:true}));
    }"""
}
CLEAR_ADDRESS = {
    "eval": """() => {
        const geocoder = document.querySelector('[id$=_mapbox] .mapboxgl-ctrl-geocoder');
        geocoder.dispatchEvent(new MouseEvent("mouseenter"));
        const clear = geocoder.querySelector(".mapboxgl-ctrl-geocoder--button");
        if (!clear.getClientRects().length) throw Error("The selected address has no visible clear control");
        clear.click();
    }"""
}


@pytest.mark.parametrize(
    ("viewport", "mode"),
    [(None, "text"), (SMALL_SCREEN, "text"), (None, "lookup"), (None, "combined"), (None, "single"),
     (None, "receiver-suffix"), (None, "canonical-city"), *((None, mode) for mode in (*ADDRESS_LOOKUP_CASES, *SERVICE_CASES))],
    ids=["desktop-text", "phone-text", "lookup", "combined", "single", "receiver-suffix", "canonical-city", *ADDRESS_LOOKUP_CASES, *SERVICE_CASES],
)
def test_address_query_sends_ordered_fallback_and_lookup_value_without_the_address(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence, viewport, mode
):
    document = webapps_documents["hq-search"]
    opening = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN]
    select = [
        TYPE_ADDRESS,
        {"until": "webapps/choose_address",
         "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"}, "within": 8000},
        RECEIVERS,
        steps.SETTLE,
        RECEIVERS,
    ]

    database = casedata.document_case_database(document)
    clear_and_choose = [CLEAR_ADDRESS, steps.SETTLE, RECEIVERS, *select] if viewport is None else []
    def configure(config):
        from dataclasses import replace
        enabled = enable_address_search(config)
        if mode not in SERVICE_CASES:
            return enabled
        return replace(enabled, flags=enabled.flags | {"CASE_SEARCH_ENDPOINTS", "PROJECT_DB"})

    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        from dataclasses import replace
        from proof.matrix.search_address_publication import rebuild_reviewed_receivers
        from proof.observe.search_address import save_search_prompts, set_district_choices

        endpoint_id = None
        if mode in SERVICE_CASES:
            endpoint_id = _address_service(project, mode)
            template = next(case for case in database.cases if case.case_type == "client")
            visits = tuple(replace(template, case_type="visit", case_id=case_id, name=case_id,
                                   properties=(("district", code),))
                           for case_id, code in (("matching-visit", "d1"), ("other-visit", "d2")))
            database = replace(database, cases=(*database.cases, *visits))
        if mode in ADDRESS_LOOKUP_CASES:
            set_district_choices(project, ADDRESS_LOOKUP_CASES[mode][0])
        change = lambda app: _geocoder_fields(app, mode)
        if mode in ADDRESS_LOOKUP_CASES or mode == "single":
            menu_id = save_search_prompts(project, change)
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            rebuild_reviewed_receivers(project, {"district": "home-region"}, evidence=evidence)
            reopened = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
            change = None
        if mode in SERVICE_CASES:
            menu_id = save_search_prompts(project, change)
            saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            change = None
        with project.released(
            formplayer_runner, change=change, database=database
        ) as release:
            if endpoint_id:
                release.hq.capture_search_fixtures = True
            run = Session(release, editor_driver).run([
                {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                *opening, RECEIVERS, *select, *clear_and_choose, *steps.run_search(), steps.SCREEN,
            ], viewport=viewport)
            if endpoint_id:
                from lxml import etree
                sent, = release.hq.searches
                assert sent.values("x_commcare_endpoint_id") == (endpoint_id,) and sent.values("home") == (), sent
                assert sent.values("district") == ("d1",) and sent.fixture, sent
                results = etree.fromstring(sent.fixture).xpath("case/@case_id")
                evidence("address-directory-result", {"provider": mode, "parameters": sent.params, "cases": results})
                assert results == ["matching-visit"], results
    before = 1 + len(opening)
    initial, picked, filled = run.value(before), run.value(before + 3), run.value(before + 5)
    cleared = run.value(before + 8) if viewport is None else None
    actual = [
        entry["inputs"] for request in _menu_requests(run) if request["searched"]
        for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")
    ]
    evidence("search-address-broadcast", {
        "initial": initial, "picked": picked, "filled": filled, "cleared": cleared, "submitted": actual,
    })
    assert run.page_errors == []
    assert filled["address"] == PLACE["place_name"], filled
    expected = {}
    if mode in ("text", "combined", "receiver-suffix", "canonical-city"):
        assert filled["city"] == "Example Town", filled
        expected["village"] = "Example Town"
    if mode in ("lookup", "combined", "single") or mode in ADDRESS_LOOKUP_CASES or mode in SERVICE_CASES:
        assert any(label == "Upper valley" for _, label in initial["districtChoices"]), initial
        if mode in ADDRESS_LOOKUP_CASES:
            wanted_label, wanted_value = ADDRESS_LOOKUP_CASES[mode][1]
            assert filled["district"] == wanted_label, filled
            if wanted_value is not None:
                expected["district"] = wanted_value
        elif mode == "single":
            assert filled["district"] == "", filled
        else:
            assert filled["district"] == "Upper valley", filled
            expected["district"] = "d1"
    if cleared:
        assert cleared["city"] == ""
        assert cleared["district"] == (ADDRESS_LOOKUP_CASES[mode][2] if mode in ADDRESS_LOOKUP_CASES else filled["district"])
    assert actual == [expected], actual

# query.js::updateReceiver selects every element that shares the subscription.
# The first widget and the labels on all member widgets affect the value.
@pytest.mark.parametrize(("first", "second", "same_labels", "picked", "cleared", "subscriptions"), [
    ("text", "select1", True, ("Upper valley", ""), ("", ""), "shared"),
    ("select", "text", True, ("", "Upper valley"), ("", ""), "shared"),
    ("select1", "select1", True, ("", ""), ("", ""), "shared"),
    ("select1", "select", False, ("1", "1"), ("", ""), "shared"),
    ("select", "select1", False, ("1", "1"), ("1", "1"), "shared"),
    ("select", "select", True, ("", ""), ("", ""), "shared"),
    ("select1", "select1", True, ("1", "1"), ("", ""), "separate"),
    ("select", "select1", True, ("", "1"), ("", ""), "unmatched"),
    ("select1", "select1", True, ("1", "1"), ("", ""), "fallback"),
    ("select1", "select", True, ("", "1"), ("", "1"), "missing"),
], ids=["text-first", "text-last", "same-singles", "single-first", "multiple-first", "same-multiples", "separate-suffixes", "unmatched-choice", "available-fallback", "absent-components"])
@pytest.mark.parametrize("republished", [False, True], ids=["original", "republished"])
def test_shared_address_receivers_keep_each_displayed_and_submitted_value(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, first, second, same_labels, picked, cleared, subscriptions, republished,
):
    from copy import deepcopy
    from proof.matrix.search_address_publication import rebuild_reviewed_receivers
    from proof.observe.search_address import save_search_prompts, set_district_choices
    document = webapps_documents["hq-search"]
    selectors = dict.fromkeys(("village", "district"), "home-region")
    if subscriptions == "separate":
        selectors = {"village": "home-region-primary", "district": "home-region-secondary"}
    elif subscriptions == "unmatched":
        selectors["village"] = "home||city||region"
    elif subscriptions == "fallback":
        selectors = {"village": "home-service_zone||region", "district": "home-region||service_zone"}
    elif subscriptions == "missing":
        selectors["village"] = "home-service_zone||delivery_zone"
    def change(app):
        _geocoder_fields(app, "combined")
        fields = app["modules"][0]["search_config"]["properties"]
        itemset = next(f["itemset"] for f in fields if f["name"] == "district")
        for i, (name, widget) in enumerate((("village", first), ("district", second))):
            field = next(f for f in fields if f["name"] == name)
            field["receiver_expression"] = selectors[name]
            field["input_"] = None if widget == "text" else widget
            field["appearance"] = None
            if widget != "text":
                field["itemset"] = deepcopy(itemset)
                if i and not same_labels:
                    field["itemset"]["label"] = "id"
            else:
                field.pop("itemset", None)
    observed = {"eval": """() => [...document.querySelectorAll('.query-field[data-receive]')].filter(el => el.dataset.receive).map(el => ({
        tag: el.tagName, value: el.value, choices: [...(el.options || [])].map(o => [o.value, o.text.trim()]),
        multiple: !!el.multiple
    }))"""}
    def values(run, at):
        return tuple(row["value"] for row in run.value(at))
    opening = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN]
    choose = [TYPE_ADDRESS, {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
                              "within": 8000}, steps.SETTLE, observed]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        set_district_choices(project, (("0", "Plain"), ("1", "Upper valley")))
        menu = save_search_prompts(project, change)
        save = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert save.save and save.save.status == 200 and not save.refused, save.alerts
        if republished:
            rebuild_reviewed_receivers(project, selectors, evidence=evidence)
            reopened = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run([
                {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}}, *opening, observed,
                *choose, CLEAR_ADDRESS, steps.SETTLE, observed, *choose, *steps.run_search(), steps.SCREEN,
            ])
    at = len(opening) + 1
    sent = [row["inputs"] for req in _menu_requests(run) if req["searched"]
            for row in req["queryData"].values() if isinstance(row, dict) and row.get("execute")]
    evidence("shared-address-options", {"initial": run.value(at), "picked": run.value(at + len(choose)),
                                       "cleared": run.value(at + len(choose) + 3), "sent": sent})
    assert not run.page_errors, run.page_errors
    assert values(run, at + len(choose)) == picked
    assert values(run, at + len(choose) + 3) == cleared
    assert sent == [{k: v for k, v in zip(("village", "district"), picked) if v}], sent


@pytest.mark.parametrize("receiver_offers_blank", [False, True])
def test_address_blank_switch_and_its_receiver_in_signed_web_apps(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, receiver_offers_blank,
):
    """Record the native checkbox state and the exact Search request it produces."""
    from proof.matrix.search_address_publication import rebuild_reviewed_receivers
    from proof.observe.search_address import save_search_prompts
    from proof.webapps.test_search import BLANK_BOX

    document = webapps_documents["hq-search"]

    def change(app):
        _geocoder_fields(app, "text")
        prompts = app["modules"][0]["search_config"]["properties"]
        next(field for field in prompts if field["name"] == "home")["allow_blank_value"] = True
        next(field for field in prompts if field["name"] == "village")["allow_blank_value"] = receiver_offers_blank

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu_id = save_search_prompts(project, change)
        save = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert save.save and save.save.status == 200 and not save.refused, save.alerts
        rebuild_reviewed_receivers(project, {"village": "home-us_state||city"}, evidence=evidence)
        reopened = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
        app = operations.held_app(project.unit, project.app_id)
        fields = {field.name: field for field in app.get_module_by_unique_id(menu_id).search_config.properties}
        assert fields["home"].appearance == "address" and fields["home"].allow_blank_value
        assert fields["village"].allow_blank_value == receiver_offers_blank
        assert fields["village"].receiver_expression == "home-us_state||city"

        opening = [
            {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
            *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
            steps.SCREEN, TYPE_ADDRESS,
            {"until": "webapps/choose_address",
             "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"}, "within": 8000},
        ]
        tick = steps.click("input#home_allow_blank")
        recorded = {"eval": BLANK_BOX}
        with project.released(formplayer_runner, database=address_default_database(document)) as release:
            run = Session(release, editor_driver).run([
                *opening, recorded, *tick, recorded, *steps.run_search(), steps.SCREEN,
            ])
    before, after = run.value(len(opening)), run.value(len(opening) + 1 + len(tick))
    submitted = [entry["inputs"] for request in _menu_requests(run) if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("address-blank-switch", {"receiverHasCheckbox": receiver_offers_blank,
                                      "before": before, "after": after, "submitted": submitted})
    assert not run.page_errors
    assert next(checked for key, _, checked in before if key == "home_allow_blank") is False
    assert next(checked for key, _, checked in after if key == "home_allow_blank") is True
    assert submitted == [{"village": "Example Town"}]
    if receiver_offers_blank:
        assert next(checked for key, _, checked in after if key == "village_allow_blank") is False


@pytest.mark.parametrize("receiver", ["home-city", "home-unavailable"], ids=["component", "missing-component"])
def test_address_blank_reaches_a_text_receiver_after_its_validation_repaints(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, receiver,
):
    from proof.observe.search_address import save_search_prompts

    document = webapps_documents["hq-search"]

    def change(app):
        _geocoder_fields(app, "text")
        fields = {field["name"]: field for field in app["modules"][0]["search_config"]["properties"]}
        fields["home"]["allow_blank_value"] = True
        fields["village"].update(
            allow_blank_value=True, receiver_expression=receiver,
            required={"doc_type": "Assertion", "test": "true()", "text": {"en": "Enter a village or include blank villages."}},
        )

    observe = {"eval": "() => document.querySelector('#village_allow_blank')?.checked"}
    opening = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN]
    tick = steps.click("input#home_allow_blank")
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu = save_search_prompts(project, change)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        with project.released(formplayer_runner, database=address_default_database(document)) as release:
            run = Session(release, editor_driver).run([
                *opening, *tick, observe, *steps.run_search(), steps.SETTLE, observe,
                steps.SCREEN,
                {"mark": True}, *steps.fill('input.query-field[id="Village"]', "Example Town"),
                {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
                steps.SETTLE, *steps.run_search(), steps.SCREEN,
            ])
    start = len(opening) + len(tick)
    checked = [run.value(start), run.value(start + 2 + len(steps.run_search()))]
    requests = _menu_requests(run)
    evidence("validation-repaints-text-receiver", {"checked": checked, "requests": requests, "screens": run.screens})
    assert not run.page_errors and not run.dialogs, (run.page_errors, run.dialogs)
    assert checked == [False, True]
    assert run.screens[1]["alerts"] == ["Please check the following fields:Village"]
    submitted = [entry["inputs"] for request in requests if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    assert submitted == [{"village": "#,#Example Town"}], submitted


@pytest.mark.parametrize("has_appearance", [False, True], ids=["legacy-input", "both-spellings"])
def test_nova_publishes_the_legacy_address_as_the_same_hq_widget(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, has_appearance,
):
    from corehq import privileges
    from proof.hq import redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.search_address import save_search_prompts

    document = webapps_documents["hq-search"]

    def change(app):
        _geocoder_fields(app, "text")
        prompts = app["modules"][0]["search_config"]["properties"]
        home = next(field for field in prompts if field["name"] == "home")
        home["input_"] = "address"
        if not has_appearance:
            del home["appearance"]

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu_id = save_search_prompts(project, change)

        def worker_widget():
            with project.released(formplayer_runner, database=address_default_database(document)) as release:
                opening = [
                    {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
                    *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
                    steps.SCREEN, TYPE_ADDRESS,
                    {"until": "webapps/choose_address",
                     "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"}, "within": 8000},
                    steps.SETTLE,
                    {"eval": """() => document.querySelector('input.query-field[id="Village"]').value"""},
                ]
                run = Session(release, editor_driver).run(opening)
            assert not run.page_errors and not run.dialogs
            return run.value(len(opening) - 1)

        before = worker_widget()
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("legacy-address:api"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)
            answers = retain.app_reads(author, app_id, credential)
            project_data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
            (result,) = retain.run_bundle([{
                "id": "legacy-address-source", "mode": "first-read", "input": source,
                "holds": [{"key": "app", "pointer": "", "value": None}],
                "emitApplication": {"appId": app_id, "domain": unit.domain},
            }])
        assert result["kind"] == "read", result.get("findings")
        payload = result["application"]
        props = payload["modules"][0]["search_config"]["properties"]
        [emitted] = [field for field in props if field["name"] == "home"]
        assert emitted["appearance"] == "address" and not emitted.get("input_")
        with author.step("normalize-legacy-address"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
        assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        app = operations.held_app(project.unit, project.app_id)
        home = next(field for field in app.get_module_by_unique_id(menu_id).search_config.properties
                    if field.name == "home")
        after = worker_widget()
        evidence("legacy-address-widget", {"appearance": home.appearance, "input": home.input_,
                                           "before": before, "after": after})
        assert before == after == "Example Town"
        assert not home.input_
        assert home.appearance == "address"


LEGACY_ADDRESS_REFUSALS = (
    "legacy-address-input-on-a-digit-led-name",
    "legacy-address-input-with-a-required-check",
    "legacy-address-input-beside-a-barcode-appearance",
)


@pytest.mark.parametrize("variant_name", LEGACY_ADDRESS_REFUSALS)
def test_hq_editor_turns_a_legacy_address_input_nova_cannot_respell_into_another_field(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, variant_name,
):
    """A legacy ``input_: address`` whose field Nova cannot publish with the address appearance.

    HQ builds the stored input as the address widget whatever the appearance
    (``remote_requests.py::build_query_prompts``), but the Case Search editor
    shows only the appearance (``case_claim.js::_getAppearance``) and saves no
    ``input_`` beside any appearance but a choice, checkbox or date
    (``views/modules.py::_update_search_properties``). The ordinary field moves
    to the address appearance (``test_nova_publishes_the_legacy_address_as_the_same_hq_widget``);
    these do not: the appearance blanks a check, keeps the barcode reader, or
    names a widget Web Apps cannot find (``hq-search/digit-led-address-picker-does-not-mount``).
    So no spelling Nova could publish is one the editor keeps, and the editor's
    next save leaves a field with no address widget.
    """
    from proof.matrix.retain import run_bundle
    from proof.matrix.search_address_publication import saved_receiver_source
    from proof.observe.search_address import save_search_prompts

    row = next(row for row in load_variants() if row.id == f"hq-search/{variant_name}")
    value = row.change["value"]
    name = value["name"]

    def change(app):
        app["cloudcare_enabled"] = True
        app["modules"][0]["search_config"]["properties"][1] = dict(value)

    document = webapps_documents["hq-search"]
    widget = {"eval": f"""() => ({{
        target: !!document.getElementById({name + "_mapbox"!r}),
        picker: !!document.querySelector('[id$=_mapbox] input.mapboxgl-ctrl-geocoder--input'),
    }})"""}
    opening = [*steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN]

    def worker_widget(project):
        with project.released(formplayer_runner, database=casedata.document_case_database(document)) as release:
            run = Session(release, editor_driver).run([*opening, widget])
        assert not run.dialogs, run.dialogs
        return run.value(len(opening)), run.page_errors

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        menu_id = save_search_prompts(project, change)
        stored = next(field for field in operations.held_app(project.unit, project.app_id)
                      .get_module_by_unique_id(menu_id).search_config.properties if field.name == name)
        assert stored.input_ == "address" and stored.appearance == value.get("appearance")
        with saved_receiver_source(project) as (_author, _credential, source):
            [read] = run_bundle([{"id": f"{variant_name}-source", "mode": "first-read", "input": source}])
        assert read["kind"] == "account", read
        assert {finding["code"] for finding in read["findings"]} == {
            "case-search/legacy-address-input-without-address-appearance",
        }, read["findings"]
        before = worker_widget(project) if variant_name.endswith("digit-led-name") else None

        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        kept = next(field for field in operations.held_app(project.unit, project.app_id)
                    .get_module_by_unique_id(menu_id).search_config.properties if field.name == name)
        after = worker_widget(project)
        evidence(variant_name, {
            "stored": stored.to_json(), "findings": read["findings"], "before": before,
            "editorSave": kept.to_json(), "after": after,
        })
    # The stored input is the address widget HQ builds; the editor's save
    # keeps the field and its other settings, but no address input.
    assert not kept.input_, kept.to_json()
    assert (kept.appearance or None) == value.get("appearance"), kept.to_json()
    if "required" in value:
        assert kept.required.test == value["required"]["test"], kept.to_json()
    assert after[0]["picker"] is False, after
    if before is not None:
        # HQ builds the digit-led address input, and Web Apps cannot mount it.
        assert before[0] == {"target": True, "picker": False}, before


@pytest.mark.parametrize("clear_before", [False, True], ids=["picked", "cleared-picker"])
def test_address_blank_checkbox_surfaces_when_lookup_receiver_refreshes(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, clear_before,
):
    from proof.observe.search_address import save_search_prompts, set_district_choices

    document = webapps_documents["hq-search"]

    def change(app):
        _geocoder_fields(app, "single")
        prompts = app["modules"][0]["search_config"]["properties"]
        for field in prompts:
            if field["name"] in ("home", "district"):
                field["allow_blank_value"] = True

    observe = {"eval": """() => ({
        name: document.querySelector('#home_mapbox input')?.value,
        picker: document.getElementById('home_allow_blank').checked,
        district: document.getElementById('district_allow_blank').checked,
    })"""}
    opening = [
        {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"),
        steps.SCREEN, TYPE_ADDRESS,
        {"until": "webapps/choose_address",
         "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"}, "within": 8000},
        steps.SETTLE,
        *([CLEAR_ADDRESS, steps.SETTLE] if clear_before else []),
    ]
    tick = steps.click("input#home_allow_blank")
    refresh = [
        {"mark": True}, *steps.fill('input.query-field[id="Village"]', "Example Town"),
        {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
        steps.SETTLE,
    ]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        set_district_choices(project, (("0", "Plain"), ("1", "Upper valley")))
        menu_id = save_search_prompts(project, change)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        with project.released(formplayer_runner, database=address_default_database(document)) as release:
            run = Session(release, editor_driver).run([
                *opening, observe, *tick, observe, *refresh, observe,
                *steps.run_search(), steps.SCREEN,
            ])
    start = len(opening)
    before, ticked, refreshed = (run.value(index) for index in
                                 (start, start + 1 + len(tick), start + 2 + len(tick) + len(refresh)))
    submitted = [entry["inputs"] for request in _menu_requests(run) if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("address-checkbox-refreshed-choice", {
        "before": before, "ticked": ticked, "refreshed": refreshed, "submitted": submitted,
    })
    assert not run.page_errors
    assert before == {"name": "" if clear_before else PLACE["place_name"], "picker": False, "district": False}
    assert ticked == {"name": PLACE["place_name"], "picker": True, "district": False}
    assert refreshed == {"name": PLACE["place_name"], "picker": True, "district": True}
    assert submitted == [{"district": "" if clear_before else "#,#1", "village": "Example Town"}]


def _owner_service(project, mode):
    """A project search (``case_search_endpoint_id``) whose one parameter is ``owner_id``, for the menu's search."""
    from proof.hq import operations
    from proof.hq.project_search import install_project_searches

    service = {"id": 64, "version": 1, "name": "Owner directory",
               "parameters": [{"name": "owner_id", "type": "text"}]}
    if mode == "service-projectdb":
        # A project database search takes no parameter its query leaves out (``UserSQL._clean_parameters``), and
        # the request also sends the village the worker typed.
        service["parameters"].append({"name": "village", "type": "text"})
        service["sql"] = ("SELECT case_id, case_name FROM visit"
                          " WHERE prop__district = :owner_id OR case_name = :village")
    else:
        service.update(case_type="visit", properties=[{"name": "district", "data_type": "plain"}],
                       query={"type": "all", "children": [{"type": "component", "field": "district",
                              "operator": "equals", "inputs": {"value": {"type": "parameter", "value": "owner_id"}}}]})
    with project.unit.operation("owner-directory", mode.encode()), project.unit.app_save():
        install_project_searches(project.unit, [service])
        app = operations.held_app(project.unit, project.app_id)
        app.modules[0].search_config.case_search_endpoint_id = service["id"]
        app.modules[0].search_config.default_properties = []
        app.save()
    return str(service["id"])


@pytest.mark.parametrize("search", ["menu", *SERVICE_CASES])
@pytest.mark.parametrize("widget", ["text", "select1"], ids=["text-owner", "choice-owner"])
def test_address_blank_reaches_a_hidden_owner_only_when_its_choices_redraw(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, widget, search,
):
    """A hidden ``owner_id`` prompt an address picker fills, with ``allow_blank_value`` on both. The picker's box
    ticks the model of each prompt whose receive topic is the picker's name (``query.js::toggleBlankSearch``), and
    the request sends what each prompt's own drawn box shows (``getEncodedValue``). A prompt with choices draws again
    after each answer Formplayer checks (``notifyFieldChange``); a hidden text prompt never does. So the text owner
    sends the filled value alone and HQ searches, while the choice owner sends a blank before it and HQ refuses a
    second value beside an owner (``SearchCriteria._validate_multiple_terms``). A project search's request passes the
    same check first (``extract_search_request_config`` validates every value before the service is chosen), so the
    owner parameter of either kind of project search answers the same."""
    from copy import deepcopy
    from dataclasses import replace

    from proof.formplayer.hq import SEARCHES
    from proof.observe.search_address import set_district_choices

    document = webapps_documents["hq-search"]

    def configure(config):
        enabled = enable_address_search(config)
        if search == "menu":
            return enabled
        return replace(enabled, flags=enabled.flags | {"CASE_SEARCH_ENDPOINTS", "PROJECT_DB"})

    def change(app):
        _geocoder_fields(app, "owner")
        fields = app["modules"][0]["search_config"]["properties"]
        next(field for field in fields if field["name"] == "home")["allow_blank_value"] = True
        owner = {
            "doc_type": "CaseSearchProperty", "name": "owner_id", "label": {"en": "Owner"},
            "hidden": True, "allow_blank_value": True, "receiver_expression": "home-region",
        }
        if widget != "text":
            district = next(field for field in fields if field["name"] == "district")
            owner.update(input_=widget, itemset=deepcopy(district["itemset"]))
        fields.append(owner)

    observe = {"eval": "() => document.getElementById('owner_id_allow_blank')?.checked ?? null"}
    opening = [
        {"geocoderFixture": {"query": "Visit Road", "feature": PLACE}},
        *steps.open_app("Client search"), *steps.choose("Clients"), *steps.choose("Followup Form"), steps.SCREEN,
    ]
    tick = steps.click("input#home_allow_blank")
    pick = [
        TYPE_ADDRESS,
        {"until": "webapps/choose_address", "arg": {"name": PLACE["place_name"], "scope": "#home_mapbox"},
         "within": 8000},
        steps.SETTLE,
    ]
    refresh = [
        {"mark": True}, *steps.fill('input.query-field[id="Village"]', "Example Town"),
        {"awaitRequest": {"method": "POST", "pathname": steps.NAVIGATE}, "sinceMark": True},
        steps.SETTLE,
    ]
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        set_district_choices(project, (("0", "Plain"), ("1", "Upper valley")))
        endpoint_id = None if search == "menu" else _owner_service(project, search)
        with project.released(formplayer_runner, change=change, database=address_default_database(document)) as release:
            run = Session(release, editor_driver).run([
                *opening, *tick, *pick, *refresh, observe, *steps.run_search(), steps.SCREEN,
            ])
            searched = [(asked.status, asked.refusal, asked.raised, asked.error)
                        for asked in release.hq.exchanges if asked.url_name in SEARCHES]
            sent = [asked.values("owner_id") for asked in release.hq.searches]
            endpoints = [asked.values("x_commcare_endpoint_id") for asked in release.hq.searches]
    checked = run.value(len(opening) + len(tick) + len(pick) + len(refresh))
    submitted = [entry["inputs"] for request in _menu_requests(run) if request["searched"]
                 for entry in request["queryData"].values() if isinstance(entry, dict) and entry.get("execute")]
    evidence("hidden-owner-blank", {
        "widget": widget, "search": search, "checked": checked, "submitted": submitted, "sent": sent,
        "endpoints": endpoints, "searched": searched, "pageErrors": run.page_errors, "screens": run.screens,
    })
    assert endpoints == [() if endpoint_id is None else (endpoint_id,)] * len(sent), endpoints
    if widget == "text":
        assert not run.page_errors, run.page_errors
        assert checked is False
        assert submitted == [{"owner_id": "Upper valley", "village": "Example Town"}], submitted
        assert sent == [("Upper valley",)], sent
        assert [status for status, *_ in searched] == [200], searched
    else:
        assert checked is True
        assert submitted == [{"owner_id": "#,#1", "village": "Example Town"}], submitted
        assert sent == [("", "1")], sent
        assert searched and all(status != 200 for status, *_ in searched), searched
        assert all("Multiple values are only supported for simple text and range searches"
                   in f"{refusal}{error}" for _, refusal, _, error in searched), searched
