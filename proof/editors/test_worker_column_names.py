"""The worker's area stays a code beside a client's area label.

Both worker keys tie across the list. Reading either from the client instead can
change the order. HQ compares both Date and Plain as strings, so the order alone
cannot catch a date mistakenly declared on the client. The client's East option
also has different wording on the list and detail. The same goes for the client's
stage, a calculation that reads an existing property and renames its text on
publish. Neither property belongs to the worker.
"""

from dataclasses import replace
from types import SimpleNamespace

import pytest
from lxml import etree

from proof.checks import changes, column_choice_wording, observations
from proof.checks.compare.json_tree import compare_json
from proof.checks.source import compare_sources
from proof.editors import compare, pages
from proof.editors.conftest import write_evidence
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration
from proof.hq.conftest import nova_shaped_upload
from proof.matrix import ops, registry, retain
from proof.matrix.author import READER
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages, case_lists
from proof.matrix.search_worker_pattern import matched_search_read
from proof.observe import casedata

BASE = replace(registry.base("hq-new-app"), configuration=Configuration(privileges={"CLOUDCARE", "USERCASE"}))
NAME = "Client visits"
MENU = "Clients"
STAMP = "2025-12-01T08:00:00.000Z"
WORKER = (("area", "a"), ("seen", "team"))
AREA_LABELS = {"case_short": "Eastern clinic", "case_long": "Riverside clinic"}
STAGE_LABELS = {"case_short": "Active on list", "case_long": "Active on file"}
DATABASE = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, WORKER, (
    *(casedata.CaseRecord(
        key, "client", name, casedata.USER_ID, STAMP, STAMP, None,
        (("area", area), ("seen", seen), ("_stage", "Pending" if key == "client-c" else "a")),
    ) for key, name, area, seen in (
        ("client-a", "Ana", "a", "red"),
        ("client-b", "Bea", "z", "blue"),
        ("client-c", "Cy", "m", "yellow"),
    )),
    # Core's restore carries this record. For both served clients HQ creates
    # the worker's actual record on account creation and supplies its own ID.
    casedata.CaseRecord(
        casedata.USERCASE_ID, casedata.USERCASE_TYPE, casedata.USERNAME, casedata.USER_ID,
        STAMP, STAMP, None, (("hq_user_id", casedata.USER_ID), *WORKER),
    ),
))
BY_LABEL = [
    ("client-b", ["Bea", "a", "team", AREA_LABELS["case_short"], "blue", STAGE_LABELS["case_short"]]),
    ("client-c", ["Cy", "a", "team", "Middle", "yellow", "Pending"]),
    ("client-a", ["Ana", "a", "team", "West", "red", STAGE_LABELS["case_short"]]),
]


def _overrides(menu):
    from corehq.apps.app_manager import id_strings

    # HQ's app_strings.py::_create_module_details_app_strings indexes the saved
    # columns before deriving each key from the current expression and item.
    overrides = {}
    for view, detail in (("case_short", menu.case_details.short), ("case_long", menu.case_details.long)):
        _, _, _, area, _, stage = detail.get_columns()
        for column, item, labels in ((area, area.enum[2], AREA_LABELS), (stage, stage.enum[0], STAGE_LABELS)):
            key = id_strings.detail_column_enum_variable(menu, view, column, item.key_as_variable)
            overrides[key] = labels[view]
    return overrides


def _author(author):
    from corehq.apps.app_manager.models import MappingItem

    app_id = _pages.new_app(author)
    _pages.rename_app(author, app_id, NAME)
    _pages.turn_web_apps_on(author, app_id)
    _pages.new_case_module(author, app_id, name=MENU, case_type="client")
    _pages.delete_form(author, app_id, 0, 0)
    ops.upload_form_source(author, app_id, 0, 0, case_lists.one_question_source("note", "Visit note"), "visit")
    saved = ops.builder_save(author, app_id, 0, 0)
    assert saved.loaded and saved.saved and not saved.page_errors, saved
    columns = [
        _pages.column("name", "Name"),
        _pages.column("user/area", "Worker area"),
        _pages.column("user/seen", "Worker visit"),
        case_lists._column(
            "if(area='a', $nova_text_0000000000, if(area = 'm', $nova_text_0000000001, "
            "if(area = 'z', $nova_text_0000000002, area)))",
            "Client area", format="translatable-enum", useXpathExpression=True,
            enum=[
                MappingItem(key="nova_text_0000000000", value={"en": "West"}),
                MappingItem(key="nova_text_0000000001", value={"en": "Middle"}),
                MappingItem(key="nova_text_0000000002", value={"en": "East"}),
            ],
        ),
        _pages.column("seen", "Client visit"),
        # A calculation can read this property, but a native choice column
        # cannot store it. Publishing renames the calculation's text.
        case_lists._column(
            "if(_stage = 'a', $nova_text_0000000000, _stage)",
            "Client stage", format="translatable-enum", useXpathExpression=True,
            enum=[MappingItem(key="nova_text_0000000000", value={"en": "Active"})],
        ),
    ]
    _pages.save_case_list(author, app_id, 0, columns=columns, sort_elements=[
        case_lists._sort("user/area", "plain", "ascending", "first"),
        case_lists._sort("user/seen", "date", "descending", "last"),
        case_lists._sort("_cc_calculated_3", "plain", "ascending", "first"),
    ])
    # Only the short screen changes the area key. Both change the stage key.
    columns[3]["field"] = columns[3]["field"].replace("area='a'", "area = 'a'")
    _pages.save_case_detail(author, app_id, 0, columns=columns)
    return app_id


def _check_hq(menu, stage):
    for screen in (menu.case_details.short, menu.case_details.long):
        name, area, seen, label, visit, status = screen.columns
        assert [(c.field, c.format, c.useXpathExpression) for c in (name, area, seen, visit)] == [
            ("name", "plain", False), ("user/area", "plain", False),
            ("user/seen", "plain", False), ("seen", "plain", False),
        ]
        assert not area.enum and not seen.enum
        assert label.useXpathExpression and label.format == "translatable-enum"
        assert [row.value["en"] for row in label.enum] == ["West", "Middle", "East"]
        assert status.useXpathExpression and status.format == "translatable-enum"
        [item] = status.enum
        assert item.value["en"] == "Active" and f"${item.key}" in status.field
        assert (item.key == "nova_text_0000000000") == (stage == "source")
    assert [(s.field, s.type, s.direction) for s in menu.case_details.short.sort_elements] == [
        ("user/area", "plain", "ascending"),
        ("user/seen", "date" if stage == "source" else "plain", "descending"),
        ("_cc_calculated_3", "plain", "descending" if stage == "edited" else "ascending"),
    ]


def _check_read(doc, stage):
    [module] = doc["moduleOrder"]
    columns = doc["modules"][module]["caseListConfig"]["columns"]
    *native, status = columns
    assert status["kind"] == "calculated" and [p["label"] for p in status["texts"]] == ["Active"]
    assert [(c["kind"], c["field"], c.get("readFrom"), c.get("sort")) for c in native] == [
        ("plain", "case_name", None, None),
        ("plain", "area", "worker-record", {"direction": "asc", "priority": 0}),
        ("plain", "seen", "worker-record", {"direction": "desc", "priority": 1}),
        ("plain", "area", None, {"direction": "desc" if stage == "edited" else "asc", "priority": 2}),
        ("plain", "seen", None, None),
    ]
    assert all("showChoice" not in c for c in columns)
    [client] = [case for case in doc["caseTypes"] if case["name"] == "client"]
    properties = {p["name"]: p for p in client["properties"]}
    assert "data_type" not in properties["seen"]
    assert properties["area"]["data_type"] == "single_select"
    assert properties["area"]["options"] == [
        {"value": value, "label": {"parts": [{"kind": "text", "text": label}]}}
        for value, label in (("a", "West"), ("m", "Middle"), ("z", "East"))
    ]
    wording = [entry["value"] for entry in doc["localization"]["generatedSourceWording"].values()]
    for label in (*AREA_LABELS.values(), *STAGE_LABELS.values()):
        assert wording.count(label) == 1, wording
    return module, columns[3]


def _check_worker(release):
    from corehq.form_processor.models import CommCareCase

    assert release.usercase_id
    worker = CommCareCase.objects.get_case(release.usercase_id, release.domain)
    assert worker.case_json["hq_user_id"] == release.worker.user_id == DATABASE.user_id
    assert {key: worker.case_json[key] for key, _ in WORKER} == dict(WORKER)


def _fresh_read(name, stage, source, target):
    [fresh] = retain.run_bundle([{
        "id": name, "mode": "first-read", "input": source, "emitApplication": target,
        "holds": [{"key": "app", "pointer": "", "value": None}],
    }])
    assert fresh["kind"] == "read", fresh.get("findings", fresh)
    doc = fresh["document"]["doc"]
    assert doc == {key: value for key, value in fresh["held"][0]["found"].items() if key != "fieldParent"}
    assert doc["appId"] == source["appId"] and fresh["declaration"] == source["declaration"]
    _check_read(doc, stage)
    places = {entry["id"]: entry["places"] for entry in fresh["firstPublishPlaces"]}
    write_evidence(f"{name}-reading", {
        "document": fresh["document"], "changes": fresh["firstPublish"], "places": places,
    })
    # A disabled Search can have its own respelling. Only the source should
    # disclose a change to the comparator on the worker's second sort key.
    assert set(places) == set(fresh["firstPublish"])
    comparisons = [
        path for path in places.get("list-settings-respelled", [])
        if "/sort_elements/" in path and path.endswith("/type")
    ]
    assert comparisons == (["/menu/0/case_details/short/sort_elements/1/type"] if stage == "source" else []), places
    # A fresh import gives the calculated text a new identity even when
    # importing a previous publish. Only the source moves the area label.
    expected, _ = _wording_moves(
        observations.answer_json(source["source"]), fresh["application"], area=stage == "source",
    )
    assert set(places[changes.COLUMN_CHOICE_WORDING]) == expected, places
    return fresh


def _wording_moves(original, published, *, area):
    expected, differences = set(), set()
    moves = [("short", 5, STAGE_LABELS["case_short"]), ("long", 5, STAGE_LABELS["case_long"])]
    if area:
        moves.append(("short", 3, AREA_LABELS["case_short"]))
    for screen, index, label in moves:
        old, new = (
            next(key for key, value in app["translations"]["en"].items() if value == label)
            for app in (original, published)
        )
        assert old != new and old not in published["translations"]["en"]
        owner = f"/0/case_details/{screen}/columns/{index}"
        expected.update((f"/menu{owner}/field", f"/app/translations/en/{old}", f"/app/translations/en/{new}"))
        differences.update((
            (f"/modules{owner}/field", "changed"),
            (f"/translations/en/{old}", "removed"), (f"/translations/en/{new}", "added"),
        ))
        if index == 5:
            differences.add((f"/modules{owner}/enum/0/key", "changed"))
    return expected, differences


def _check_wording_move(name, original, published, claims, builds):
    """Compare the two actual HQ reads and the independently derived keys."""
    expected, differences = _wording_moves(original, published, area=True)
    owners = {entry["id"]: tuple(entry["places"]) for entry in claims}
    places = owners[changes.COLUMN_CHOICE_WORDING]
    assert set(places) == expected, places
    held, ids = changes.declared(
        SimpleNamespace(hq_authored=True, first_publish_places=((changes.COLUMN_CHOICE_WORDING, places),)),
        "source", compare_sources(name, original, published),
        sites=column_choice_wording.move_sites(original, published),
    )
    write_evidence(f"{name}-wording-move", [item.as_json() for item in held])
    assert ids == {changes.COLUMN_CHOICE_WORDING}
    assert {(item.at, item.kind) for item in held} == differences
    if builds is None:
        return
    from proof.checks.compare.build_files import compare_parsed_builds, parse_build_files
    from proof.rules import RULES

    # Compare the actual locale files and both projections of the same
    # calculation. HQ can print a sort even without a default priority.
    saved = column_choice_wording.move_sites(original, published)
    paired = column_choice_wording.build_sites(*builds, saved)
    parsed = [parse_build_files(files, rules=RULES) for files in builds]
    rows = compare_parsed_builds(*parsed, check="proof2", document=name)
    affected = [row for row in rows if (
        (row.artifact == "suite.xml" and row.at.startswith(tuple(
            f"/suite/detail[@id=m0_case_{screen}]/field[{i}]/"
            for screen, i in (("short", 4), ("short", 6), ("long", 6))
        )) and "/xpath[" in row.at)
        or (row.artifact.startswith("app_strings:") and ".enum." in row.at)
    )]
    judged, ids = changes.declared(
        SimpleNamespace(hq_authored=True, first_publish_places=((changes.COLUMN_CHOICE_WORDING, places),)),
        "proof2", affected, sites=changes.merged_sites(saved, paired),
    )
    write_evidence(f"{name}-built-wording", [row.as_json() for row in affected])
    assert ids == {changes.COLUMN_CHOICE_WORDING}
    assert judged == affected, [row.as_json() for row in affected if row not in judged]
    paths = [row.at for row in judged]
    assert any("/sort[" in path and path.endswith("/@id") for path in paths)
    assert any("/template[" in path and path.endswith("/@name") for path in paths)
    assert any(".enum." in path for path in paths)


def _matched_read(name, stage, source, adopted, target):
    before = adopted["doc"]
    module, label = _check_read(before, stage)
    # Apply the builder edit only after HQ has reopened and saved both screens.
    publish = target
    if stage == "saved":
        publish = {**target, "mutations": [{
            "kind": "updateColumn", "moduleUuid": module, "uuid": label["uuid"],
            "sortPatch": {"direction": "desc", "priority": 2},
        }]}
    matched = matched_search_read(f"{name}-matched", source, adopted, publish=publish)
    # Matching a prior publish keeps its text identities on both screens,
    # including when the sort is edited. No active label changes key again.
    # The update overlay leaves an unchanged map to HQ. The next build
    # checks all four labels on the saved app after the edit.
    assert "translations" not in matched["application"]
    after = matched["document"]["doc"]
    changes = compare_json(before, after, check="proof6", document=name, artifact="document.json")
    write_evidence(f"{name}-matched", {
        "document": matched["document"], "differences": matched["differences"],
        "edit": [change.as_json() for change in changes],
    })
    expected = [(f"/modules/{module}/caseListConfig/columns/3/sort/direction", "asc", "desc")]
    assert [(c.at, c.before, c.after) for c in changes] == (expected if stage == "saved" else [])
    _check_read(after, "edited" if stage == "saved" else stage)
    return matched


def _journey(author, reader, observe, *, builds=None):
    from corehq import privileges
    from proof.hq.seams import also_granted, api_rate_limits

    unit = author.state
    app_id = _author(author)
    menu = operations.held_app(unit, app_id).get_module(0)
    menu_id = menu.unique_id
    form_id, xmlns = menu.get_form(0).unique_id, menu.get_form(0).xmlns
    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
        with author.step("worker-column-reader"):
            credential = operations.seed_api_user(unit, READER, edit_locations=True)

    adopted = None
    original = claims = None
    target = {"appId": app_id, "domain": unit.domain, "keepDocument": True}
    for stage in ("source", "published", "saved", "edited"):
        name = f"worker-columns-{reader}-{stage}"
        if stage == "edited":
            # The order must change on upload, before either editor can rewrite it.
            _check_hq(operations.held_app(unit, app_id).get_module(0), stage)
            assert observe(app_id, f"{name}-before-save") == BY_LABEL[::-1]
        if stage != "published":
            for page in (pages.CASE_LIST, pages.CASE_DETAIL):
                saved = pages.fresh_section_save(author.driver, unit, page, app_id, menu_id)
                assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
                assert not saved.run["pageErrors"], saved.run["pageErrors"]
        if stage == "source":
            saved_menu = operations.held_app(unit, app_id).get_module(0)
            _pages.save_ui_translations(author, app_id, {"en": _overrides(saved_menu)})
        app = operations.held_app(unit, app_id)
        [held] = app.get_modules()
        [form] = held.forms
        assert (held.unique_id, form.unique_id, form.xmlns) == (menu_id, form_id, xmlns)
        _check_hq(held, stage)
        for key, label in _overrides(held).items():
            assert app.translations["en"][key] == label
        rows = observe(app_id, name)
        assert rows == (BY_LABEL[::-1] if stage == "edited" else BY_LABEL)

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            answers = retain.app_reads(author, app_id, credential)
            project, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(answers, project, media, BASE, claims="full")
        # A second builder importing this HQ app gets independent identities.
        if stage != "source":
            source["appId"] = name
        write_evidence(f"{name}-source", source)
        fresh = _fresh_read(name, stage, source, target)
        if stage == "source":
            original = observations.answer_json(source["source"])
            claims = fresh["firstPublishPlaces"]
        elif stage == "published":
            _check_wording_move(name, original, observations.answer_json(source["source"]), claims, builds)
        if adopted is None:
            assert stage == "source"
            outgoing = fresh
        else:
            independent = fresh["document"]["doc"]
            assert independent["appId"] != adopted["doc"]["appId"]
            assert independent["moduleOrder"] != adopted["doc"]["moduleOrder"]
            outgoing = _matched_read(name, stage, source, adopted, target)
        if stage not in ("source", "saved"):
            continue
        app = outgoing["application"]
        with author.step(f"publish-{name}"):
            sent = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert sent.status == 200 and sent.response["success"] and sent.response["app_id"] == app_id, sent
        adopted = outgoing["document"]


def test_hq_keeps_worker_and_client_columns(hq, editor_driver, core_runner):
    from proof.editors.test_mapping_keys import _listed

    with hq_check(BASE.configuration) as (unit, record):
        builds = []

        def observe(app_id, name):
            built = compare.build(unit, app_id, record)
            assert not built.errors, built.errors
            if len(builds) < 2:
                builds.append({p: value for p, value in built.files.items()
                               if p == "suite.xml" or p.endswith("/app_strings.txt")})
            suite = etree.fromstring(built.files["suite.xml"])
            strings = compare._parsed("en/app_strings.txt", built.files["en/app_strings.txt"])
            for view, label in AREA_LABELS.items():
                keys = suite.xpath(
                    "./detail[@id=$detail]/field[4]/template//variable/locale/@id", detail=f"m0_{view}",
                )
                assert sorted(strings[key] for key in keys) == sorted(["West", "Middle", label]), (view, keys)
                [stage_key] = suite.xpath(
                    "./detail[@id=$detail]/field[6]/template//variable/locale/@id", detail=f"m0_{view}",
                )
                assert strings[stage_key] == STAGE_LABELS[view], (view, stage_key)
            sorts = suite.xpath("./detail[@id='m0_case_short']/field/sort")
            # HQ gives Client stage a comparison value too, without
            # assigning it a position in the default ordering.
            assert sorts[-1] in suite.xpath("./detail[@id='m0_case_short']/field[6]/sort")
            assert [(s.get("order"), s.get("type")) for s in sorts] == [
                ("1", "string"), ("2", "string"), ("3", "string"), (None, "string"),
            ]
            admitted, rows = _listed(core_runner, built, casedata.restore(DATABASE, unit.domain))
            write_evidence(name, {"admitted": admitted, "rows": rows})
            assert admitted
            for row in rows:
                assert row["sortFields"][1:4] == ["a", "team", row["fields"][3]], row
            return [(row["caseId"], row["fields"]) for row in rows]

        _journey(Authoring(unit, {}, BASE.id, editor_driver, unit.operation), "core", observe, builds=builds)


@pytest.mark.reader("webapps")
def test_web_apps_keeps_worker_and_client_columns(hq, editor_driver, formplayer_runner):
    from proof.formplayer.hq import serve
    from proof.webapps import steps
    from proof.webapps.session import Session

    with hq_check(BASE.configuration) as (unit, _):
        def observe(app_id, name):
            with serve(unit, None, app_id, runner=formplayer_runner, database=DATABASE, label=name) as release:
                _check_worker(release)
                run = Session(release, editor_driver).run([
                    *steps.open_app(NAME), *steps.choose(MENU), steps.SCREEN,
                    *steps.click("#menu-region [id='row-client-b']"), steps.SCREEN,
                ])
                write_evidence(name, run.screens)
                assert not run.page_errors and not run.dialogs, run
                listed, selected = run.screens
                assert {"header": "Client area", "value": AREA_LABELS["case_long"]} in selected["detail"]["rows"]
                assert {"header": "Worker area", "value": "a"} in selected["detail"]["rows"]
                assert {"header": "Worker visit", "value": "team"} in selected["detail"]["rows"]
                assert {"header": "Client visit", "value": "blue"} in selected["detail"]["rows"]
                assert {"header": "Client stage", "value": STAGE_LABELS["case_long"]} in selected["detail"]["rows"]
                return [(row["id"].removeprefix("row-"), [cell["text"] for cell in row["cells"]])
                        for row in listed["list"]["rows"]]

        _journey(Authoring(unit, {}, BASE.id, editor_driver, unit.operation), "webapps", observe)


@pytest.mark.reader("android")
def test_android_keeps_worker_and_client_columns(hq, editor_driver):
    from proof.android import observe as android
    from proof.android.test_case_lists import _list, _texts
    from proof.formplayer.hq import serve

    with hq_check(BASE.configuration) as (unit, _):
        def observe(app_id, name):
            with serve(unit, None, app_id, database=DATABASE, label=name) as release:
                _check_worker(release)
                listed = _list(release, android.release_archive(release), name, "m0-f0", [])
                write_evidence(name, listed)
                # The command walk taps the first row, which changes when the sort reverses.
                [tab] = listed["detail"]["tabs"]
                area, visit = {
                    "client-b": (AREA_LABELS["case_long"], "blue"), "client-a": ("West", "red"),
                }[listed["order"][0]]
                assert "a" in tab["fields"][1]["texts"], tab
                assert "team" in tab["fields"][2]["texts"], tab
                assert area in tab["fields"][3]["texts"], tab
                assert visit in tab["fields"][4]["texts"], tab
                assert STAGE_LABELS["case_long"] in tab["fields"][5]["texts"], tab
                return list(zip(listed["order"], map(_texts, listed["rows"]), strict=True))

        _journey(Authoring(unit, {}, BASE.id, editor_driver, unit.operation), "android", observe)
