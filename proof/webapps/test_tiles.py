"""How Web Apps lays out a custom tile, for Nova's export and for the app a Case List save leaves.

- **Finding 42 and defect 14's tile part** (``targeted-custom-tile``). HQ's
  Case List page writes ``left``, ``start`` and ``medium`` into every tile
  cell that holds none, and HQ's build carries all three into the suite.
  Nova now writes all three into every cell, so the save changes none.
  Contract: over the released build of Nova's export and the released build
  after HQ's own Case List page saved the same app, the client run in the
  lane's Chromium against Formplayer gives every cell the same layout:
  ``text-align`` and ``justify-self`` ``left``, ``align-self`` ``start``,
  and the browser's medium (16px), from the style element the client
  writes (``menus/views.js::buildCellLayout``, ``getValidFieldAlignment``)
  under HQ's stylesheets. Plausible failures: a client that drops the style
  (every cell would compute to the stylesheet's own size, 12px), a page
  with no stylesheet, a save that never reached the stored app (the saved
  release's columns are checked), or a second release that ran the first's
  install (the two build ids differ).

- **The corrected tile clause** (``targeted-tile-hidden-order``). A tile
  list's order rules on two columns hidden from Results, neither of which
  is on the tile, are sort rows with no stored column, for which HQ's build
  appends a zero-width field it does not style. Contract, over the released
  build with the document's cases, ranked by hand so the first rule's order
  is the reverse of the names': the rows follow the first rule, each row
  lays out the two placed cells and no other, and a search for a value only
  the first hidden column holds finds its case alone. Plausible failures: a
  carrier the client draws as a cell, a list ordered by the names (the
  default), and a search that never reads the carrier.

- **A grouped tile list's cards under a filter**
  (``targeted-tile-group-filter``). Formplayer filters, sorts and then
  groups (``EntityScreenHelper.java::initEntities``), and the client keeps
  one model a group, the first, which draws the card's heading and is the
  model a tap names (``views.js::CaseTileGroupedListView.initialize``,
  ``CaseView.attributes``). Contract, over the released build with the
  restore's cases served: before the search the list holds three cards,
  Ada's, Ben's and Eve's, headed Nurse Amani, Nurse Chiku and Nurse Imani;
  after a search for ``Referred`` it holds two, Ben's and then Cal's, headed
  Nurse Chiku and Nurse Baraka, the second holding Cal's row alone.
  Plausible failures: a client that kept each group's own first case (the
  second card would be Ada's, under Nurse Amani), groups left in their
  unfiltered order, and a search that never reached Formplayer (three cards
  after it).
"""

from __future__ import annotations

from dataclasses import replace

import pytest

from proof.editors import pages
from proof.observe import casedata
from proof.webapps import hq as webapps_hq
from proof.webapps import static, steps
from proof.webapps.session import Session

DOCUMENT = "targeted-custom-tile"
TO_THE_LIST = steps.path(steps.open_app("Visit tiles"), steps.choose("Visits"), steps.choose("Record visit"))
LAID_OUT = ("textAlign", "justifySelf", "alignSelf", "fontSize")


def _tile_columns(release):
    return release.doc["modules"][0]["case_details"]["short"]["columns"]


def test_web_apps_lays_a_tile_out_alike_before_and_after_the_save(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    # Under both tile flags the Case List save keeps a custom tile (defect 12), so the saved app still shows one.
    with webapps_hq.project(webapps_documents[DOCUMENT], "maximum") as project:
        observed = {}
        saves = {"nova": (), "saved": ((pages.CASE_LIST, project.module_id(0)),)}
        for name, made in saves.items():
            with project.released(formplayer_runner, saves=made, driver=editor_driver, label=name) as release:
                run = Session(release, editor_driver).run([*TO_THE_LIST, steps.SCREEN])
                answered = run.answered("navigate_menu")[-1].json()
                observed[name] = {
                    "build": release.build_id,
                    "stored": [
                        [column.get("horizontal_align"), column.get("vertical_align"), column.get("font_size")]
                        for column in _tile_columns(release)
                    ],
                    "formplayer": [
                        [style["horizontalAlign"], style["verticalAlign"], tile["fontSize"]]
                        for style, tile in zip(answered["styles"], answered["tiles"], strict=True)
                    ],
                    "list": run.screens[0]["list"],
                    "stylesheets": sorted(static.unhashed(path) for path, _ in run.statics if path.endswith(".css")),
                    "pageErrors": run.page_errors,
                }
        evidence("tile-cells", observed)
        nova, saved = observed["nova"], observed["saved"]

        # The two releases are two apps to Formplayer, and the save reached the stored app and the suite.
        assert nova["build"] != saved["build"]
        for side in (nova, saved):
            assert side["stored"] == [["left", "start", "medium"]] * 3
            assert side["formplayer"] == [["left", "start", "medium"]] * 3
            assert side["pageErrors"] == []
        # Both pages were laid out under HQ's own stylesheets, the Web Apps one among them.
        assert nova["stylesheets"] == saved["stylesheets"]
        assert any("formplayer-webapp" in path for path in nova["stylesheets"])

        assert nova["list"]["tiles"] is True and len(nova["list"]["cells"]) == 3
        # Every cell left, left, start, at the browser's medium, before the save and after it.
        for side in (nova, saved):
            assert [[cell[key] for key in LAID_OUT] for cell in side["list"]["cells"]] == [
                ["left", "left", "start", "16px"]
            ] * 3
        # And the whole list is the same.
        assert nova["list"] == saved["list"]
        assert [row["id"] for row in nova["list"]["rows"]] == ["row-visit-2", "row-visit-3", "row-visit-1"]


HIDDEN_ORDER = "targeted-tile-hidden-order"
# The first rule's values, set by hand so its order (Chausiku, Baraka, Amina) is the reverse of the names'; the
# served worker owns every case, so the second rule, the owner, ties throughout.
RANKS = {"targeted-amina-visit": "zulu", "targeted-baraka-visit": "mike", "targeted-chausiku-visit": "alpha"}
PLACED = {
    "row-targeted-amina-visit": ["Amina", "Riverside"],
    "row-targeted-baraka-visit": ["Baraka", "Hilltop"],
    "row-targeted-chausiku-visit": ["Chausiku", "Lakeside"],
}


def _ranked(database):
    """The cases with ``rank`` set as ``RANKS`` says."""
    return replace(
        database,
        cases=tuple(
            replace(
                case,
                properties=tuple(
                    (name, RANKS[case.case_id] if name == "rank" else value) for name, value in case.properties
                ),
            )
            for case in database.cases
        ),
    )


def _placed(row):
    """The texts of a tile row's cells the browser lays out."""
    return [cell["text"] for cell in row["cells"] if not cell["hidden"]]


def test_web_apps_lays_out_a_tiles_placed_cells_alone_and_orders_and_searches_by_a_hidden_order_rule(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents[HIDDEN_ORDER]
    database = _ranked(casedata.database_of_restore((document.root / "restore.xml").read_bytes()))
    # Under both tile flags HQ's build keeps the custom tile (defect 12).
    with webapps_hq.project(document, "maximum") as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run(
                [
                    *steps.open_app("Visit tile order"),
                    *steps.choose("Visits"),
                    steps.SCREEN,
                    *steps.search_list("zulu"),
                    steps.SCREEN,
                ]
            )
    listed, searched = (screen["list"] for screen in run.screens)
    evidence("tile-hidden-order", {"listed": listed, "zulu": searched})
    assert run.page_errors == []
    assert listed["tiles"] is True
    # The first rule orders the rows.
    assert [row["id"] for row in listed["rows"]] == [
        "row-targeted-chausiku-visit",
        "row-targeted-baraka-visit",
        "row-targeted-amina-visit",
    ]
    # Each row lays out its two placed cells and no other.
    for row in listed["rows"]:
        assert _placed(row) == PLACED[row["id"]], row
    # Only the first hidden column holds zulu, and the search finds Amina's row alone.
    assert [row["id"] for row in searched["rows"]] == ["row-targeted-amina-visit"]
    assert _placed(searched["rows"][0]) == PLACED["row-targeted-amina-visit"]


GROUP_FILTER = "targeted-tile-group-filter"


@pytest.mark.parametrize("column_format", ("invisible", "address"))
def test_web_apps_draws_zero_width_values_only_in_a_grouped_tile_body(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence, column_format
):
    from contextlib import nullcontext

    from corehq import privileges
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.ops import set_json

    document = webapps_documents[GROUP_FILTER]
    base = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    visits = [case for case in base.cases if case.case_type == "visit"]
    raw_values = {
        case.case_id: f"Raw visit value {case.name}" if column_format == "invisible" else f"-1.9 35.{index + 10}"
        for index, case in enumerate(visits)
    }
    database = replace(base, cases=tuple(
        replace(case, properties=tuple(
            (name, raw_values[case.case_id] if name == "outcome" else value)
            for name, value in case.properties
        )) if case.case_id in raw_values else case
        for case in base.cases
    ))
    observed = {}
    with webapps_hq.project(document, "maximum") as project:
        unit = project.unit
        for stage, grouped, raw_row in (("ordinary", False, 1), ("header", True, 0), ("body", True, 1)):
            with (nullcontext() if stage == "body" else unit.fork()):
                authoring = Authoring(unit, {}, f"grouped-width-zero-{stage}", operation=unit.operation)
                held = operations.held_app(unit, project.app_id).modules[0].case_details.short
                columns = {column.field: column.to_json() for column in held.columns}
                # The raw field is the only cell in its row of an otherwise unremarkable tile.
                visible = {**columns["seen_by"], "grid_x": 0, "grid_y": 1 - raw_row, "width": 12}
                raw = {**columns["outcome"], "format": column_format, "grid_x": 0, "grid_y": raw_row, "width": 12}
                set_json(authoring, project.app_id, "/modules/0/case_details/short/columns", [visible, raw])
                if not grouped:
                    set_json(authoring, project.app_id, "/modules/0/case_details/short/case_tile_group", {
                        "doc_type": "CaseTileGroupConfig", "index_identifier": None, "header_rows": 2,
                    })
                with project.released(formplayer_runner, database=database, label=stage) as release:
                    run = Session(release, editor_driver).run([
                        *steps.open_app("Grouped visits"),
                        *steps.choose("Visits"),
                        steps.SCREEN,
                    ])
                    answered = run.answered("navigate_menu")[-1].json()
                    shown = run.screens[0]["list"]
                    observed[stage] = {
                        "groupHeaderRows": answered["groupHeaderRows"],
                        "widthHint": answered["styles"][1]["widthHint"],
                        "displayFormat": answered["styles"][1]["displayFormat"],
                        "storedColumnFormat": _tile_columns(release)[1]["format"],
                        "storedGridY": _tile_columns(release)[1]["grid_y"],
                        "gridY": answered["tiles"][1]["gridY"],
                        "rawData": {entity["id"]: entity["data"][1] for entity in answered["entities"]},
                        "rowIds": [row["id"] for row in shown["rows"]],
                        "rawCells": [
                            cell for row in shown["rows"] for cell in row["cells"]
                            if cell["text"] in raw_values.values()
                        ],
                        "webAppCss": any("formplayer-webapp" in static.unhashed(path)
                                         for path, _ in run.statics if path.endswith(".css")),
                        "pageErrors": run.page_errors,
                    }

                if stage == "body":
                    app_id = project.app_id
                    native = operations.held_app(unit, app_id)
                    identities = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                                  for menu in native.modules]
                    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                        with authoring.step("grouped-width-zero-reader"):
                            credential = operations.seed_api_user(unit, READER, mobile_access=True)
                        responses = retain.app_reads(authoring, app_id, credential)
                        data, media = retain.project_data_reads(authoring, app_id, credential)
                    source = retain.reading_input(responses, data, media, registry.base("hq-case-lists"), claims="full")
                    source["appId"] = f"grouped-width-zero-{column_format}"
                    source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                    request = {"id": "grouped-width-zero-read", "mode": "first-read", "input": source,
                               "holds": [{"key": "app", "pointer": "", "value": None}]}
                    [reading] = retain.run_bundle([request])
                    assert reading["kind"] == "read", reading.get("findings")
                    document_read = reading["held"][0]["found"]
                    module_uuid = document_read["moduleOrder"][0]
                    [emission] = retain.run_bundle([{**request, "id": "grouped-width-zero-edit", "emitApplication": {
                        "appId": app_id, "domain": unit.domain, "mutations": [{
                            "kind": "renameForm", "uuid": document_read["formOrder"][module_uuid][0],
                            "newId": "Review visit details",
                        }],
                    }}])
                    application = emission["application"]
                    with authoring.step("publish-grouped-width-zero"):
                        uploaded = operations.apply_upload(
                            unit, nova_shaped_upload(application, application["name"], app_id=app_id)
                        )
                    assert uploaded.status == 200 and uploaded.response["success"], uploaded
                    republished = operations.held_app(unit, app_id)
                    assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                            for menu in republished.modules] == identities
                    with project.released(formplayer_runner, database=database, driver=editor_driver,
                                          saves=((pages.CASE_LIST, project.module_id(0)),),
                                          label="nova-width-zero") as release:
                        assert _tile_columns(release)[1]["format"] == column_format
                        round_trip = Session(release, editor_driver).run([
                            *steps.open_app("Grouped visits"),
                            *steps.choose("Visits"),
                            steps.SCREEN,
                            *steps.click("#menu-region [id='row-targeted-ada-visit']", within=steps.WITHIN_MS),
                            *steps.click("#select-case", visible=True, within=steps.WITHIN_MS),
                            *steps.choose("Review visit details"),
                            steps.SCREEN,
                        ])
                    evidence(f"tile-width-zero-round-trip-{column_format}", {
                        "source": source, "screens": round_trip.screens,
                        "answers": [response.json() for response in round_trip.answered("navigate_menu")],
                    })
                    assert not round_trip.page_errors and not round_trip.dialogs
                    assert round_trip.screens[-1]["form"]["title"] == "Review visit details"
                    rows = round_trip.screens[0]["list"]["rows"]
                    assert [row["id"] for row in rows] == observed["body"]["rowIds"]
                    assert {cell["text"] for row in rows for cell in row["cells"]
                            if not cell["hidden"] and cell["text"] in raw_values.values()} == set(raw_values.values())

    evidence(f"tile-width-zero-{column_format}", observed)
    for stage, actual in observed.items():
        assert actual["pageErrors"] == [] and actual["webAppCss"], actual
        assert actual["widthHint"] == 0, actual
        assert actual["storedColumnFormat"] == column_format, actual
        assert actual["storedGridY"] == actual["gridY"], actual
        if column_format == "address":
            assert actual["displayFormat"] == "Address", actual
        assert actual["rawData"] == raw_values, actual
        assert actual["groupHeaderRows"] == (-1 if stage == "ordinary" else 1), actual
        assert actual["gridY"] == (0 if stage == "header" else 1), actual
    assert len(observed["ordinary"]["rowIds"]) == len(raw_values)
    assert len(observed["header"]["rowIds"]) == len(observed["body"]["rowIds"]) == 3
    assert {cell["text"] for cell in observed["ordinary"]["rawCells"]} == set(raw_values.values())
    assert {cell["text"] for cell in observed["header"]["rawCells"]} == {
        raw_values[f"targeted-{name}-visit"] for name in ("ada", "ben", "eve")
    }
    assert all(cell["hidden"] for cell in observed["ordinary"]["rawCells"] + observed["header"]["rawCells"])
    assert {cell["text"] for cell in observed["body"]["rawCells"]} == set(raw_values.values())
    assert all(not cell["hidden"] for cell in observed["body"]["rawCells"])



def _card(row):
    """A grouped card's id and its cells' texts, the heading's first (``tile_grouped_item.html``)."""
    return row["id"], [cell["text"] for cell in row["cells"] if not cell["hidden"]]


def test_web_apps_makes_a_grouped_tiles_cards_from_the_rows_a_search_leaves(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    document = webapps_documents[GROUP_FILTER]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    # Under both tile flags HQ's build keeps the custom tile (defect 12).
    with webapps_hq.project(document, "maximum") as project:
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run(
                [
                    *steps.open_app("Grouped visits"),
                    *steps.choose("Visits"),
                    steps.SCREEN,
                    *steps.search_list("Referred"),
                    steps.SCREEN,
                ]
            )
    listed, searched = (screen["list"] for screen in run.screens)
    evidence("tile-group-filter", {"listed": listed, "referred": searched})
    assert run.page_errors == []
    assert listed["tiles"] is True
    # One card a group, each its group's first case, headed by that case's own value.
    listed_cards = [_card(row) for row in listed["rows"]]
    assert [card_id for card_id, _ in listed_cards] == [
        "row-targeted-ada-visit",
        "row-targeted-ben-visit",
        "row-targeted-eve-visit",
    ]
    assert [cells[0] for _, cells in listed_cards] == ["Nurse Amani", "Nurse Chiku", "Nurse Imani"]
    # The search leaves Ben, Cal and Dot: Ben's household first, its first match, then Cal's.
    searched_cards = [_card(row) for row in searched["rows"]]
    assert [card_id for card_id, _ in searched_cards] == ["row-targeted-ben-visit", "row-targeted-cal-visit"]
    assert [cells[0] for _, cells in searched_cards] == ["Nurse Chiku", "Nurse Baraka"]
    # Cal's card holds Cal's row alone: Ada, who does not match, is no row of it.
    assert searched_cards[1][1] == ["Nurse Baraka", "Cal", "Referred"]


def _edit_tile_group_identifier(project, editor_driver, identifier, *, header_rows=None):
    from django.urls import reverse
    from urllib.parse import parse_qsl

    from proof.editors.hq import HQAnswers, editor_build

    unit = project.unit
    args = [unit.domain, project.app_id, project.module_id(0)]
    page = pages.CASE_LIST
    save_path = reverse(page.save, args=args)
    editor_build()
    answers = HQAnswers(unit, unit)
    edited = editor_driver.run([
        {"goto": reverse(page.view, args=args)},
        {"until": "pages/ready", "arg": {"bar": page.bar}},
        {"settle": True},
        {"eval": """({ identifier, headerRows }) => {
            const field = document.getElementById('id_case_tile_group_by');
            field.value = identifier;
            field.dispatchEvent(new Event('change', { bubbles: true }));
            if (headerRows !== null) {
                const count = document.getElementById('id_case_tile_header_rows');
                count.value = String(headerRows);
                count.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }""", "arg": {"identifier": identifier, "headerRows": header_rows}},
        {"click": f"{page.bar} > .btn:not(.disabled)"},
        {"awaitRequest": {"method": "POST", "pathname": save_path}},
        {"settle": True},
    ], answer=answers)
    answers.check()
    assert edited["pageErrors"] == []
    saved, = [exchange for exchange in answers.exchanges
              if exchange.method == "POST" and exchange.path == save_path]
    assert saved.status == 200, saved.response
    return dict(parse_qsl(saved.body.decode("utf-8"), keep_blank_values=True))


def _edit_case_list_filter(project, editor_driver, clause, module_index=0):
    from django.urls import reverse
    from proof.editors.hq import HQAnswers

    unit = project.unit
    page = pages.CASE_LIST
    args = [unit.domain, project.app_id, project.module_id(module_index)]
    answers = HQAnswers(unit, unit)
    received = editor_driver.run([
        {"goto": reverse(page.view, args=args)},
        {"until": "pages/ready", "arg": {"bar": page.bar}},
        {"settle": True},
        {"eval": """value => {
            const field = document.querySelector('textarea[placeholder="Filter expression"]');
            const panel = field.closest('div[data-bind="with: filter"]');
            const add = panel.querySelector('button[data-bind*="!showing()"]');
            if (add.getClientRects().length) add.click();
            field.value = value;
            field.dispatchEvent(new Event('change', { bubbles: true }));
        }""", "arg": clause},
        {"click": f"{page.bar} > .btn:not(.disabled)"},
        {"awaitRequest": {"method": "POST", "pathname": reverse(page.save, args=args)}},
        {"settle": True},
    ], answer=answers)
    answers.check()
    assert not received["pageErrors"], received["pageErrors"]


def test_case_list_filter_evaluates_numbers_as_positions_before_sorting(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from proof.editors.hq import editor_build

    document = webapps_documents[DOCUMENT]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    observed = {}
    with webapps_hq.project(document, "maximum") as project:
        editor_build()
        for name, clause in [
            ("all", "true()"),
            ("first", "1"),
            ("second", "2"),
            ("fraction", "2.9"),
            ("zero", "0"),
            ("negative", "-1"),
            ("string", "'2'"),
            ("current-position", "position()"),
            ("mixed", "if(case_name = 'Amina', true(), 2)"),
            ("cond", "cond(case_name = 'Amina', true(), case_name = 'Baraka', 2, 3)"),
            ("binary64-comparison", "0.3 div 0.1 < 3"),
            ("boolean-condition", "boolean(case_name = 'Amina')"),
            ("nested-position", "count(instance('casedb')/casedb/case[@case_type='visit'][2][case_name = 'Baraka'])"),
        ]:
            _edit_case_list_filter(project, editor_driver, clause)
            with project.released(formplayer_runner, database=database) as release:
                assert release.doc["modules"][0]["case_details"]["short"]["filter"] == clause
                run = Session(release, editor_driver).run([*TO_THE_LIST, steps.SCREEN])
                assert not run.page_errors, run.page_errors
                assert len(run.screens) == 1, run.screens
                rows = (run.screens[0].get("list") or {}).get("rows", [])
                observed[name] = [row["id"] for row in rows]
    evidence("case-list-numeric-predicate-before-sort", observed)
    assert len(observed["all"]) >= 2
    assert len(observed["first"]) == len(observed["second"]) == 1
    assert observed["first"] != observed["second"]
    assert set(observed["first"] + observed["second"]).issubset(observed["all"])
    assert observed["fraction"] == observed["second"]
    assert observed["string"] == observed["zero"] == observed["negative"] == []
    assert observed["current-position"] == observed["all"]
    assert set(observed["mixed"]) == {"row-targeted-amina-visit", *observed["second"]}
    assert set(observed["cond"]) == set(observed["all"])
    assert observed["binary64-comparison"] == observed["all"]
    assert observed["boolean-condition"] == ["row-targeted-amina-visit"]
    assert observed["nested-position"] == observed["first"]


def test_mixed_case_list_filter_round_trips_to_the_same_hq_app(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq import privileges

    from proof.editors.hq import editor_build
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring

    document = webapps_documents[DOCUMENT]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    clause = "if(case_name = 'Amina', true(), 2)"
    with webapps_hq.project(document, "maximum") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, "mixed-case-list-filter", operation=unit.operation)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("register-mixed-case-list-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

        def read_source():
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                responses = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(responses, data, media, registry.base("hq-case-lists"), claims="full")
            source["appId"] = DOCUMENT
            source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
            return source

        def identities():
            app = operations.held_app(unit, app_id)
            return app.get_id, [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in app.modules]

        def rows_of(release):
            run = Session(release, editor_driver).run([*TO_THE_LIST, steps.SCREEN])
            assert not run.page_errors, run.page_errors
            [screen] = run.screens
            return [row["id"] for row in screen["list"]["rows"]]

        editor_build()
        _edit_case_list_filter(project, editor_driver, clause)
        source = read_source()
        evidence("mixed-case-list-filter-source", source)
        before = identities()
        with project.released(formplayer_runner, database=database) as release:
            before_rows = rows_of(release)
        assert set(before_rows) == {"row-targeted-amina-visit", "row-targeted-baraka-visit"}
        request = {"id": "mixed-case-list-filter", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [read] = retain.run_bundle([request])
        assert read["kind"] == "read", read.get("findings") or read.get("offered")
        doc = read["held"][0]["found"]
        module = doc["moduleOrder"][0]
        config = doc["modules"][module]["caseListConfig"]
        assert config["filter"]["kind"] == "if", config["filter"]
        [village] = [column for column in config["columns"] if column["header"] == "Village"]
        layout = {"uuid", "sort", "tile", "visibleInList", "visibleInDetail", "notOnList"}
        [edited] = retain.run_bundle([{**request, "emitApplication": {
            "appId": app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateColumn", "moduleUuid": module, "uuid": village["uuid"],
                "column": {**{key: val for key, val in village.items() if key not in layout}, "header": "Visit village"},
            }],
        }}])
        assert edited["kind"] == "read", edited.get("findings")
        app = edited["application"]
        with author.step("publish-mixed-case-list-filter"):
            updated = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
        assert updated.status == 200 and updated.response["success"], updated
        with project.released(formplayer_runner, database=database, driver=editor_driver,
                              saves=((pages.CASE_LIST, project.module_id(0)),)) as release:
            short = release.doc["modules"][0]["case_details"]["short"]
            assert any(column["header"].get("en") == "Visit village" for column in short["columns"]), short
            assert rows_of(release) == before_rows
        assert identities() == before
        [published] = retain.run_bundle([{**request, "input": read_source()}])
        assert published["kind"] == "read", published.get("findings")
        baseline = {key: value for key, value in published["held"][0]["found"].items()
                    if key != "fieldParent"}
        _edit_case_list_filter(project, editor_driver, "1")
        [later] = retain.run_bundle([{**request, "input": read_source(), "expected": baseline, "reviewChanges": True}])
        assert later["kind"] == "read" and later["review"]["kind"] == "changes", later
        saved = later["review"]["target"]["modules"][module]["caseListConfig"]["filter"]
        assert saved == {"kind": "term", "term": {"kind": "literal", "value": 1}}, saved
        evidence("mixed-case-list-filter-later-review", later["review"])


@pytest.mark.parametrize("header_rows", [0, -1, -2_147_483_648, 2, 2_147_483_647],
                         ids=["no-heading", "negative", "min-int", "all-heading", "max-int"])
def test_tile_heading_rows_preserve_worker_card_and_default_selection(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, header_rows,
):
    import json
    from proof.hq import operations

    document = webapps_documents[GROUP_FILTER]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    with webapps_hq.project(document, "maximum") as project:
        posted = _edit_tile_group_identifier(project, editor_driver, "parent", header_rows=header_rows)
        group = operations.held_app(project.unit, project.app_id).modules[0].case_details.short.case_tile_group
        assert int(json.loads(posted["case_tile_group"])["header_rows"]) == group.header_rows == header_rows
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
                *steps.click("#menu-region [id='row-targeted-ada-visit']"),
                *steps.click("#select-case"), steps.SCREEN,
                *steps.choose("Follow up"), steps.SCREEN,
            ])
    answers = [response.json() for response in run.answered("navigate_menu")]
    evidence("tile-heading-boundaries", {"headerRows": header_rows, "screens": run.screens, "answers": answers})
    assert not run.page_errors and not run.dialogs
    listed, selected, opened = run.screens
    assert listed["list"]["tiles"] is True, answers
    cards = [_card(row) for row in listed["list"]["rows"]]
    expected_rows = ("ada", "cal", "ben", "dot", "eve") if header_rows < 0 else ("ada", "ben", "eve")
    assert [row for row, _ in cards] == [f"row-targeted-{name}-visit" for name in expected_rows]
    expected = ["Nurse Amani", "Ada", "Seen"]
    if header_rows == 0:
        expected += ["Nurse Baraka", "Cal", "Referred"]
    assert cards[0][1] == expected
    assert selected["breadcrumbs"][-1] == "Ada"
    assert opened["form"]["title"] == "Follow up"


@pytest.mark.parametrize("header_rows", [2_147_483_648, -2_147_483_649], ids=["over-max", "under-min"])
def test_tile_heading_outside_the_core_integer_stops_installation(
    hq, core_runner, editor_driver, webapps_documents, evidence, tmp_path, header_rows,
):
    from proof.editors import compare
    from proof.hq import operations
    from proof.observe.build import admit, arrange

    document = webapps_documents[GROUP_FILTER]
    with webapps_hq.project(document, "maximum") as project:
        _edit_tile_group_identifier(project, editor_driver, "parent", header_rows=header_rows)
        group = operations.held_app(project.unit, project.app_id).modules[0].case_details.short.case_tile_group
        assert group.header_rows == header_rows
        built = compare.build(project.unit, project.app_id, project.unit.record)
        assert not built.errors, built.errors
        package = arrange(built.files, tmp_path / "heading")
        result = admit(core_runner, package)
    evidence("tile-heading-admission", {"headerRows": header_rows, "admission": result})
    assert not result["admitted"], result
    assert any("non integer value for header-rows" in str(problem) for problem in result["problems"]), result


def test_current_editor_saves_a_tile_group_whose_path_core_may_reject(
    hq, core_runner, editor_driver, webapps_documents, evidence, tmp_path,
):
    import json

    from lxml import etree

    from proof.editors import compare
    from proof.hq import operations
    from proof.observe.build import admit, arrange

    document = webapps_documents[GROUP_FILTER]
    observed = {}
    with webapps_hq.project(document, "maximum") as project:
        unit = project.unit
        for identifier in ("my-parent", "my.parent", "café", "_Δ-2.7", "ʰ", "-my-parent", "my parent", "亲属", "café"):
            posted = _edit_tile_group_identifier(project, editor_driver, identifier)
            assert json.loads(posted["case_tile_group"])["index_identifier"] == identifier
            reopened = pages.fresh_section_save(
                editor_driver, unit, pages.CASE_LIST, project.app_id, project.module_id(0), unit=unit,
            )
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened.alerts
            group = operations.held_app(unit, project.app_id).modules[0].case_details.short.case_tile_group
            assert (group.index_identifier, group.header_rows) == (identifier, 1)

            built = compare.build(unit, project.app_id, unit.record)
            assert not built.errors, built.errors
            suite = etree.fromstring(built.files["suite.xml"])
            function, = suite.xpath("//detail/group/@function")
            assert function == f"string(./index/{identifier})"
            companions = suite.xpath("//datum[contains(@id, '_parent_ids')]/@function")
            assert companions and all(f"]/index/{identifier}))" in fn for fn in companions)
            parsed = core_runner.request("xpathParse", deadline=30, expressions=[function, *companions])["results"]
            admission = admit(core_runner, arrange(built.files, tmp_path / identifier))
            if identifier in {"my-parent", "my.parent", "café", "_Δ-2.7", "ʰ"}:
                assert all("error" not in result for result in parsed), parsed
                assert admission["admitted"], admission["problems"]
            else:
                assert all("XPathSyntaxException" in result.get("error", "") for result in parsed), parsed
                assert not admission["admitted"], admission
                assert any(problem["stage"] == "install" for problem in admission["problems"]), admission["problems"]
            observed[identifier] = {
                "function": function, "companions": companions, "headerRows": group.header_rows,
                "parser": parsed, "admitted": admission["admitted"], "problems": admission["problems"],
            }
    evidence("tile-grouping-locator-syntax", observed)


@pytest.mark.parametrize("selector", [
    "parent[../../case_name = 'Ada']",
    "parent[../peer/@case_type = 'household'][1]",
    "parent[count(current()/index/*) = 2]",
    "parent[count(current()/index/*) = 2 or current()/index/* = 'unknown-case']",
    "parent[string-length(concat(../../case_name, '😀')) = 5 and ../../case_name = 'Ada']",
], ids=["case-property", "sibling-connection", "anchored-count", "guarded-anchored-scalar", "utf16-text-length"])
def test_raw_xpath_in_the_tile_connection_name_can_read_outside_the_connection(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence, selector,
):
    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring

    document = webapps_documents[GROUP_FILTER]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    database = replace(database, cases=tuple(
        replace(case, indices=(*case.indices,
                ("peer", "household", "targeted-riverside-household", "child")))
        if case.case_id == "targeted-ada-visit" else case
        for case in database.cases
    ))
    selectors = {
        "case-tree": selector,
        "connection-property": "parent[@relationship = 'child']",
    }
    observed = {}
    with webapps_hq.project(document, "maximum") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, "tile-group-row-condition", operation=unit.operation)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("register-tile-row-condition-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

        def read_group_source():
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                responses = retain.app_reads(author, app_id, credential)
                data, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(responses, data, media, registry.base("hq-case-lists"), claims="full")
            source["appId"] = GROUP_FILTER
            source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
            return source

        def identities():
            return [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                    for menu in operations.held_app(unit, app_id).modules]

        def view_rows(release):
            run = Session(release, editor_driver).run([
                *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
            ])
            assert not run.page_errors, run.page_errors
            [screen] = run.screens
            assert screen["list"]["tiles"] is True, screen
            return screen

        for shape, selector in selectors.items():
            _edit_tile_group_identifier(project, editor_driver, selector)
            source = read_group_source()
            evidence(f"grouped-connection-row-condition-{shape}-source", source)
            with project.released(formplayer_runner, database=database) as release:
                group = release.doc["modules"][0]["case_details"]["short"]["case_tile_group"]
                assert group["index_identifier"] == selector
                observed[shape] = view_rows(release)
            if shape != "case-tree":
                continue
            before = identities()
            request = {"id": "tile-current-case", "mode": "first-read", "input": source,
                       "holds": [{"key": "app", "pointer": "", "value": None}]}
            [reading] = retain.run_bundle([request])
            assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
            doc = reading["held"][0]["found"]
            module = doc["moduleOrder"][0]
            [value] = [option for option in doc["modules"][module]["caseListConfig"]["columns"]
                       if option["header"] == "Seen by"]
            facets = {"uuid", "sort", "tile", "visibleInList", "visibleInDetail", "notOnList"}
            [edited] = retain.run_bundle([{**request, "emitApplication": {
                "appId": app_id, "domain": unit.domain, "mutations": [{
                    "kind": "updateColumn", "moduleUuid": module, "uuid": value["uuid"],
                    "column": {**{key: val for key, val in value.items() if key not in facets},
                               "header": "Assigned nurse"},
                }],
            }}])
            assert edited["kind"] == "read", edited.get("findings")
            application = edited["application"]
            with author.step("publish-tile-row-condition"):
                updated = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert updated.status == 200 and updated.response["success"], updated
            with project.released(formplayer_runner, database=database, driver=editor_driver,
                                  saves=((pages.CASE_LIST, project.module_id(0)),)) as release:
                short = release.doc["modules"][0]["case_details"]["short"]
                assert short["case_tile_group"]["index_identifier"] == selector
                assert any(column["header"].get("en") == "Assigned nurse" for column in short["columns"])
                observed["nova-reopened"] = view_rows(release)
            assert [_card(row) for row in observed["nova-reopened"]["list"]["rows"]] == [
                _card(row) for row in observed[shape]["list"]["rows"]
            ]
            assert identities() == before
            [published] = retain.run_bundle([{**request, "input": read_group_source()}])
            assert published["kind"] == "read", published.get("findings")
            baseline = {key: entry for key, entry in published["held"][0]["found"].items()
                        if key != "fieldParent"}
            _edit_tile_group_identifier(project, editor_driver, "parent[../../case_name = 'Ben']")
            [later] = retain.run_bundle([{**request, "input": read_group_source(), "expected": baseline,
                                         "reviewChanges": True}])
            assert later["kind"] == "read" and later["review"]["kind"] == "changes", later
            grouping = later["review"]["target"]["modules"][module]["caseListConfig"]["tile"]["grouping"]
            assert grouping["test"]["pattern"]["value"] == "Ben", grouping
            evidence("grouped-connection-row-condition-later-review", later["review"])
    evidence("tile-connection-setting-and-raw-xpath", observed)
    assert [row["id"] for row in observed["case-tree"]["list"]["rows"]] == [
        "row-targeted-ada-visit", "row-targeted-ben-visit",
    ]


def test_tile_conditions_follow_the_case_tree_used_by_the_worker(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    document = webapps_documents[GROUP_FILTER]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    extra = next(case for case in database.cases if case.case_id == "targeted-riverside-household")
    fixture = replace(extra, case_id="tile-wildcard-neighbor", name="Other linked household", indices=())
    database = replace(database, cases=tuple(
        replace(case, properties=(*case.properties, ("visit_group", "")),
                indices=(
                    *case.indices,
                    ("peer", "household", "targeted-riverside-household", "child"),
                    ("case_name", "household", fixture.case_id, "child"),
                ))
        if case.case_id == "targeted-ada-visit" else
        replace(case, properties=(*case.properties, ("visit_group", "screened")))
        if case.case_id == "targeted-cal-visit" else case
        for case in (fixture, *database.cases)
    ))
    ada_only = "../../@case_id = 'targeted-ada-visit'"
    conditions = {
        "case-attribute": f"parent[{ada_only}]",
        "blank-property-present": "parent[count(../../visit_group) = 1 and ../../visit_group = '']",
        "sibling-connection": "parent[../peer = 'targeted-riverside-household']",
        "sibling-named-case-name": f"parent[../case_name = '{fixture.case_id}']",
        "sibling-from-case": "parent[../../index/peer = 'targeted-riverside-household']",
        "sibling-from-key": "parent/@relationship[../../peer/@case_type = 'household']",
        "relative-wildcard-count": f"parent[count(../*) = 1 and {ada_only}]",
        "relative-wildcard-from-case": f"parent[count(../../index/*) = 1 and {ada_only}]",
        "relative-wildcard-from-key": f"parent/@relationship[count(../../*/@case_type) = 1 and ../../../@case_id = 'targeted-ada-visit']",
        "relative-wildcard-explicit-string": f"parent[string(../*) = . and {ada_only}]",
        "relative-wildcard-empty-attribute": "parent[count(../*/@never_written) = 0 and ../peer = 'targeted-riverside-household']",
        "original-case-wildcard-count": "parent[count(current()/index/*) = 3]",
        "original-case-wildcard-ordered": (
            "parent[current()/index/*[@case_type = 'household'][position() = 3] = 'targeted-riverside-household']"
        ),
        "original-case-wildcard-from-key": "parent/@relationship[count(current()/index/*/@case_type) = 3]",
        "bare-wildcard": "parent[../*]",
        "original-case-ambiguous-scalar": f"parent[current()/index/* = '{fixture.case_id}']",
    }
    observed = {}
    with webapps_hq.project(document, "maximum") as project:
        for label, condition in conditions.items():
            _edit_tile_group_identifier(project, editor_driver, condition)
            with project.released(formplayer_runner, database=database) as release:
                short = release.doc["modules"][0]["case_details"]["short"]
                assert short["case_tile_group"]["index_identifier"] == condition
                run = Session(release, editor_driver).run([
                    *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
                ])
                [screen] = run.screens
                replies = [reply.json() for reply in run.answered("navigate_menu")]
                evidence(f"tile-case-tree-{label}", {"screen": screen, "native": replies})
                assert not run.page_errors, (label, run.page_errors)
                if label == "original-case-ambiguous-scalar":
                    assert "list" not in screen, (label, screen)
                    [failure] = [reply for reply in replies if reply.get("status") == "error"]
                    assert "more than one node" in failure["exception"], (label, failure)
                else:
                    assert any(row["id"] == "targeted-ada-visit"
                               for reply in replies for row in reply.get("entities", ())), (label, replies)
                    observed[label] = [_card(row) for row in screen["list"]["rows"]]
    evidence("tile-condition-case-tree", observed)
    for label, found in observed.items():
        if label == "bare-wildcard":
            assert [card for card, _ in found] == ["row-targeted-ada-visit"], (label, found)
        else:
            assert found == [
                ("row-targeted-ada-visit", ["Nurse Amani", "Ada", "Seen"]),
                ("row-targeted-ben-visit", ["Nurse Chiku", "Ben", "Referred", "Cal", "Referred",
                                            "Dot", "Referred", "Eve", "Seen"]),
            ], (label, found)


@pytest.mark.parametrize("identifier, expected", [
    ("parent[../* = .]", "Grouping target targeted-kijiji-household"),
    ("parent[count(current()/index/*) = 2]", "Grouping target"),
], ids=["relative-connection", "original-case"])
def test_grouped_form_uses_its_own_context_for_the_connection_expression(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, identifier, expected,
):
    from corehq import privileges
    from lxml import etree

    from proof.hq import operations, redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring

    xforms = "http://www.w3.org/2002/xforms"
    document = webapps_documents[GROUP_FILTER]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    database = replace(database, cases=tuple(
        replace(case, indices=(*case.indices, ("peer", "household", "targeted-riverside-household", "child")))
        if case.case_id == "targeted-ada-visit" else case
        for case in database.cases
    ))

    def show_companion(root, _form):
        model = root.find(f".//{{{xforms}}}model")
        etree.SubElement(model, f"{{{xforms}}}instance", id="commcaresession", src="jr://instance/session")
        label = root.find(f".//{{{xforms}}}input[@ref='/data/notes']/{{{xforms}}}label")
        translation = model.find(f"{{{xforms}}}itext/{{{xforms}}}translation")
        key = "tile-group-companion-label"
        phrase = etree.SubElement(translation, f"{{{xforms}}}text", id=key)
        value = etree.SubElement(phrase, f"{{{xforms}}}value")
        value.text = "Grouping target "
        etree.SubElement(value, f"{{{xforms}}}output",
                         value="instance('commcaresession')/session/data/case_id_parent_ids")
        label.set("ref", f"jr:itext('{key}')")
        label.text = None

    with webapps_hq.project(document, "maximum") as project:
        state, app_id = project.unit, project.app_id
        author = Authoring(state, {}, document.id, operation=state.operation, driver=editor_driver)
        _edit_tile_group_identifier(project, editor_driver, identifier)
        ops.set_form_source(author, app_id, 0, 0, show_companion, what="read the chosen grouping key in a form")
        with hq_redis.shared(None), state.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(state):
            with author.step("tile-companion-source-reader"):
                credential = operations.seed_api_user(state, READER, mobile_access=True)
            responses = retain.app_reads(author, app_id, credential)
            data, media = retain.project_data_reads(author, app_id, credential)
        source = retain.reading_input(responses, data, media, registry.base("hq-case-lists"), claims="full")
        source["appId"] = GROUP_FILTER
        source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
        evidence("tile-grouping-form-context-reader-source", source)
        [read] = retain.run_bundle([{
            "id": "tile-group-companion-context", "mode": "first-read", "input": source,
            "holds": [{"key": "app", "pointer": "", "value": None}],
        }])
        assert read["kind"] == "read", read.get("findings")
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
                *steps.click("#menu-region [id='row-targeted-ada-visit']", visible=True, within=steps.WITHIN_MS),
                *steps.click("#select-case", visible=True, within=steps.WITHIN_MS),
                *steps.choose("Follow up"), steps.SCREEN,
            ], deadline=60)
        evidence("tile-grouping-form-context", {
            "identifier": identifier, "screens": run.screens,
            "responses": [reply.json() for reply in run.answered("navigate_menu")],
        })
        assert not run.page_errors and not run.dialogs, run
        grouped, form = run.screens
        assert grouped["list"]["tiles"]
        assert any(row["id"] == "row-targeted-ada-visit" for row in grouped["list"]["rows"])
        assert [question["label"] for question in form["form"]["questions"]] == [expected]


@pytest.mark.parametrize("identifier", ["parent[", "parent[@relationship = 'child'", "parent//)"],
                         ids=["open-predicate", "unfinished-predicate", "unfinished-descendant"])
def test_malformed_tile_group_xpaths_stop_the_worker_list(
    hq, core_runner, editor_driver, webapps_documents, evidence, identifier, tmp_path,
):
    from lxml import etree

    from proof.editors import compare
    from proof.hq import operations
    from proof.observe.build import admit, arrange

    document = webapps_documents[GROUP_FILTER]
    with webapps_hq.project(document, "maximum") as project:
        _edit_tile_group_identifier(project, editor_driver, identifier)
        setting = operations.held_app(project.unit, project.app_id).modules[0].case_details.short.case_tile_group
        assert setting.index_identifier == identifier
        built = compare.build(project.unit, project.app_id, project.unit.record)
        assert not built.errors, built.errors
        suite = etree.fromstring(built.files["suite.xml"])
        function, = suite.xpath("//detail/group/@function")
        assert function == f"string(./index/{identifier})"
        parsed, = core_runner.request("xpathParse", deadline=30, expressions=[function])["results"]
        admission = admit(core_runner, arrange(built.files, tmp_path))
    evidence("tile-grouping-malformed-native", {
        "identifier": identifier, "function": function, "parser": parsed, "installation": admission,
    })
    assert "XPathSyntaxException" in parsed.get("error", ""), parsed
    assert not admission["admitted"], admission
    assert any(problem["stage"] == "install" and "Invalid XPath function" in str(problem)
               for problem in admission["problems"]), admission["problems"]


@pytest.mark.parametrize("identifier", [
    "my-parent", "my.parent", "my.parent/@case_type", "my.parent/@relationship",
    "my.parent[@relationship = 'child']", "*[@relationship = 'child'][1]/@relationship",
    "*[position()][@relationship = 'child'][1]/@relationship",
    "*[@relationship = 'child'][position() < 1.5]/@relationship",
    "*[@relationship = 'child'][(position() * 2) - 1]/@relationship",
    "*[@relationship = 'child'][if(@relationship = 'child', position() * 2, 0) - 1]/@relationship",
    "café/@relationship", "ʰ/@relationship",
    "my.parent[starts-with(@relationship, 'chi')]/@relationship",
    "my.parent[ends-with(@relationship, 'ild')]/@relationship",
    "my.parent[contains(@relationship, 'hil')]/@relationship",
    "*[contains(@relationship, 'hil')][1]/@relationship",
    "my.parent[contains(concat(@case_type, ':', @relationship), 'hold:chi')]/@relationship",
    "*[@relationship = 'child'][position() = 1.0000000000005]/@relationship",
    "*[@relationship = 'child'][position() = 1.0000000000015]/@relationship",
    "my.parent[@relationship = concat('ch', 'ild')]/@relationship",
    "child::my.parent[@relationship='child']/attribute::relationship",
    "./my.parent[@relationship='child']/./@relationship",
    "my.parent[boolean(@relationship) and @relationship='child']/@relationship",
    "my.parent[if(@relationship='child',true(),false())]/@relationship",
    "my.parent[@relationship='child'][true() or last()]/@relationship",
    "my.parent/@relationship[. = 'child'][1]",
], ids=["hyphen", "dot", "connected-case-type", "connection-kind", "filtered-connection", "wildcard-position",
        "wildcard-each-then-filter", "wildcard-filter-then-compare-position", "wildcard-calculated-position", "wildcard-conditional-position", "unicode-index", "jvm-index",
        "connection-text-prefix", "connection-text-suffix", "connection-text-contains", "wildcard-text-position",
        "connection-combined-text", "wildcard-position-within-tolerance", "wildcard-position-outside-tolerance",
        "connection-text-equality", "connection-explicit-axes", "connection-self-steps", "connection-boolean-text",
        "connection-conditional-test", "connection-dead-position", "connection-key-filter"])
def test_tile_connection_survives_editor_grouping_and_selection(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence, identifier, request,
):
    from corehq import privileges
    from corehq.form_processor.models import CaseTransaction, CommCareCase, XFormInstance
    from lxml import etree

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.matrix.ops import set_form_source

    document = webapps_documents[GROUP_FILTER]
    group_by_type = identifier.endswith("/@case_type")
    case_id = request.node.callspec.id
    save_followup = case_id in {"connection-key-filter", "wildcard-calculated-position", "wildcard-conditional-position"}
    group_by_relationship = save_followup or identifier.endswith(("/@relationship", "/attribute::relationship"))
    filtered_connection = "[" in identifier
    wildcard = identifier.startswith("*")
    text_test = next((
        {
            "kind": "match-text", "operation": operation,
            "value": {"kind": "connection", "field": "relationship"},
            "pattern": {"kind": "text", "value": pattern},
        }
        for operation, pattern in (("starts-with", "chi"), ("ends-with", "ild"), ("contains", "hil"))
        if f"[{operation}(" in identifier
    ), None)
    if "concat(@case_type," in identifier:
        text_test = {
            "kind": "match-text", "operation": "contains",
            "value": {"kind": "concat", "parts": [
                {"kind": "connection", "field": "case-type"},
                {"kind": "text", "value": ":"},
                {"kind": "connection", "field": "relationship"},
            ]},
            "pattern": {"kind": "text", "value": "hold:chi"},
        }
    child = {"kind": "is", "field": "relationship", "value": "child"}
    relationship = {"kind": "connection", "field": "relationship"}
    matches = {"kind": "constant", "matches": True}
    text_test = {
        "connection-text-equality": {"kind": "match-text", "operation": "=", "value": relationship,
                                     "pattern": {"kind": "concat", "parts": [
                                         {"kind": "text", "value": "ch"}, {"kind": "text", "value": "ild"},
                                     ]}},
        "connection-explicit-axes": child,
        "connection-self-steps": child,
        "connection-boolean-text": {"kind": "all", "tests": [{"kind": "text-present", "value": relationship}, child]},
        "connection-conditional-test": {"kind": "choose", "when": child, "yes": matches,
                                        "no": {"kind": "constant", "matches": False}},
        "connection-dead-position": {"kind": "all", "tests": [child, matches]},
        "connection-key-filter": {"kind": "all", "tests": [child, matches]},
    }.get(case_id, text_test)
    connection = ("my.parent" if wildcard else
                  identifier.removeprefix("child::").removeprefix("./").split("/", 1)[0].split("[", 1)[0])
    jvm_name = connection == "ʰ"
    evidence_slug = "jvm-index" if jvm_name else "portable-index"
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    kijiji = "targeted-kijiji-household"
    riverside = "targeted-riverside-household"
    targets = {
        "Ada": riverside,
        "Cal": riverside,
        "Ben": kijiji,
        "Dot": kijiji,
    }
    database = replace(database, cases=tuple(
        replace(case, indices=(
            ("parent", "household", kijiji, "child"),
            *(((connection, "household", targets[case.name],
                "extension" if (group_by_relationship or filtered_connection) and case.name in ("Ben", "Dot") else "child"),)
              if case.name in targets else ()),
        )) if case.case_type == "visit" else case
        for case in database.cases
    ))

    def show_companion(root, _form):
        xforms = "http://www.w3.org/2002/xforms"
        model = root.find(f".//{{{xforms}}}model")
        etree.SubElement(model, f"{{{xforms}}}instance", id="commcaresession", src="jr://instance/session")
        notes = root.find(f".//{{{xforms}}}input[@ref='/data/notes']/{{{xforms}}}label")
        label = notes
        if group_by_relationship:
            # Add the expression as the Form Designer does, inside a localized
            # value. The separate inline-output worker control remains above.
            translation = model.find(f"{{{xforms}}}itext/{{{xforms}}}translation")
            title = "tile-group-kind-question"
            phrase = etree.SubElement(translation, f"{{{xforms}}}text", id=title)
            label = etree.SubElement(phrase, f"{{{xforms}}}value")
            notes.attrib["ref"] = f"jr:itext('{title}')"
            notes.text = None
        else:
            notes.attrib.pop("ref", None)
        label.text = "Grouping target "
        etree.SubElement(label, f"{{{xforms}}}output", value="instance('commcaresession')/session/data/case_id_parent_ids")

    def worker_steps(title, answer=None):
        return [
            *steps.open_app("Grouped visits"),
            *steps.choose("Visits"),
            steps.SCREEN,
            *steps.click("#menu-region [id='row-targeted-ada-visit']", visible=True,
                         within=steps.WITHIN_MS, or_skip_to="tile-journey-finish"),
            *steps.click("#select-case", visible=True, within=steps.WITHIN_MS),
            steps.SCREEN,
            *steps.choose(title),
            steps.SCREEN,
            *(steps.path(steps.answer("0", answer), steps.submit_form()) if answer is not None else []),
            {"label": "tile-journey-finish"},
        ]

    reopened = None
    with webapps_hq.project(document, "maximum") as project:
        unit, app_id = project.unit, project.app_id
        _edit_tile_group_identifier(project, editor_driver, identifier)
        group = operations.held_app(unit, app_id).modules[0].case_details.short.case_tile_group
        assert (group.index_identifier, group.header_rows) == (identifier, 1)

        authoring = Authoring(unit, {}, "tile-grouping-session", operation=unit.operation)
        if save_followup:
            ops.set_json(authoring, app_id, "/modules/0/forms/0/actions/update_case/update/outcome", {
                "question_path": "/data/notes", "update_mode": "always", "doc_type": "ConditionalCaseUpdate",
            })
            native_form = operations.held_app(unit, app_id).get_module(0).get_form(0)
            case_settings = pages.fresh_section_save(editor_driver, unit, pages.CASE_MANAGEMENT, app_id,
                                                     native_form.unique_id)
            assert case_settings.save and case_settings.save.status == 200 and not case_settings.refused, case_settings
        set_form_source(authoring, app_id, 0, 0, show_companion)
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run(worker_steps("Follow up"))
        if group_by_relationship:
            native = operations.held_app(unit, app_id)
            identities = [(module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
                          for module in native.modules]
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                with authoring.step("grouped-connection-reader"):
                    credential = operations.seed_api_user(unit, READER, mobile_access=True)
                responses = retain.app_reads(authoring, app_id, credential)
                data, media = retain.project_data_reads(authoring, app_id, credential)
            source = retain.reading_input(responses, data, media, registry.base("hq-case-lists"), claims="full")
            source["appId"] = GROUP_FILTER
            if not jvm_name:
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
            evidence(f"grouped-connection-reader-source-{evidence_slug}", source)
            reading_request = {"id": "grouped-connection-reader", "mode": "first-read", "input": source,
                               "holds": [{"key": "app", "pointer": "", "value": None}]}
            [reading] = retain.run_bundle([reading_request])
            assert reading["kind"] == "read", reading.get("findings")
            doc = reading["held"][0]["found"]
            if jvm_name:
                assert doc["appSettings"]["runsOnlyOn"] == "web-apps"
            module_uuid = doc["moduleOrder"][0]
            grouping = {"identifier": connection, "key": "relationship", "headerRows": 1}
            if wildcard:
                grouping["identifier"] = "*"
                grouping["predicates"] = [text_test or {"kind": "is", "field": "relationship", "value": "child"}]
                if identifier.startswith("*[position()"):
                    grouping["predicates"].insert(0, {"kind": "each-position"})
                if "[position() <" in identifier:
                    grouping["predicates"].append({"kind": "compare-position", "operation": "<",
                                                   "left": "position", "right": 1.5})
                elif case_id in {"wildcard-calculated-position", "wildcard-conditional-position"}:
                    operand = {"operation": "*", "left": "position", "right": 2}
                    if case_id == "wildcard-conditional-position":
                        operand = {"operation": "choose", "when": child, "yes": operand, "no": 0}
                    grouping["predicates"].append({"kind": "calculate-position", "value": {
                        "operation": "-", "left": operand, "right": 1,
                    }})
                elif "[position() =" in identifier:
                    threshold = 1.0000000000015 if "0000015" in identifier else 1.0000000000005
                    grouping["predicates"].append({"kind": "compare-position", "operation": "=",
                                                   "left": "position", "right": threshold})
                else:
                    grouping["predicates"].append({"kind": "position", "position": 1})
            elif text_test:
                grouping["test"] = text_test
            assert doc["modules"][module_uuid]["caseListConfig"]["tile"]["grouping"] == grouping
            [updated] = retain.run_bundle([{**reading_request, "id": "grouped-connection-edit", "emitApplication": {
                "appId": app_id, "domain": unit.domain, "mutations": [{
                    "kind": "renameForm", "uuid": doc["formOrder"][module_uuid][0], "newId": "Review the visit",
                }],
            }}])
            application = updated["application"]
            with authoring.step("publish-grouped-connection"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["success"], uploaded
            saved = operations.held_app(unit, app_id)
            assert [(module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
                    for module in saved.modules] == identities
            with project.released(formplayer_runner, database=database, driver=editor_driver,
                                  saves=((pages.CASE_LIST, project.module_id(0)),), label="nova-grouped-connection") as release:
                if not save_followup:
                    reopened = Session(release, editor_driver).run(worker_steps("Review the visit"))
                else:
                    note = "Visited and reviewed"
                    with release.run("save-the-grouped-visit"):
                        # Inspect the stored transaction inside the worker's run,
                        # before the sandbox rolls back its form and case writes.
                        reopened = Session(release, editor_driver)._run(
                            worker_steps("Review the visit", note), release.acting, deadline=180,
                        )
                        [answer] = reopened.answered("submit-all")
                        assert answer.json()["status"] == "success", answer.json()
                        [submission] = release.hq.submissions
                        root = etree.fromstring(submission.instance)
                        case_node, = root.xpath("//*[local-name()='case' and *[local-name()='update']]")
                        evidence("grouped-connection-submission", {
                            "instance": submission.instance.decode(),
                            "answerRequests": [reply.json() for reply in reopened.answered("answer")],
                            "hq": [{"path": exchange.path, "status": exchange.status, "wrote": exchange.wrote}
                                   for exchange in release.hq.exchanges if exchange.path == submission.path],
                        })
                        assert root.findtext("{*}notes") == note
                        assert case_node.get("case_id") == "targeted-ada-visit"
                        assert case_node.findtext("{*}update/{*}outcome") == note
                        form_id = root.findtext("{*}meta/{*}instanceID")
                        stored = XFormInstance.objects.get_form(form_id, release.domain)
                        assert stored.is_normal and stored.xmlns == etree.QName(root).namespace
                        ada = CommCareCase.objects.get_case("targeted-ada-visit", release.domain)
                        cal = CommCareCase.objects.get_case("targeted-cal-visit", release.domain)
                        assert (ada.case_json["outcome"], cal.case_json["outcome"]) == (note, "Referred")
                        assert [row.form_id for row in CaseTransaction.objects.get_transactions(ada.case_id)].count(form_id) == 1
                        assert form_id not in [row.form_id for row in CaseTransaction.objects.get_transactions(cal.case_id)]
                        evidence("grouped-connection-case-write", {"case": ada.case_id, "outcome": note,
                                                                  "sameGroupUnchanged": cal.case_id})
            if save_followup:
                def read_published(tag, **options):
                    responses = retain.app_reads(authoring, app_id, credential)
                    data, media = retain.project_data_reads(authoring, app_id, credential)
                    source = retain.reading_input(responses, data, media, registry.base("hq-case-lists"), claims="full")
                    source["appId"] = GROUP_FILTER
                    source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                    [result] = retain.run_bundle([{**reading_request, "id": tag, "input": source, **options}])
                    assert result["kind"] == "read", result.get("findings")
                    return result

                with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                    published = read_published("grouped-connection-published")["held"][0]["found"]
                    published = {name: value for name, value in published.items() if name != "fieldParent"}
                    _edit_tile_group_identifier(project, editor_driver, "my.parent/@relationship[. = 'extension']")
                    later = read_published("grouped-connection-later-hq-edit", expected=published, reviewChanges=True)
                    review = later["review"]
                    assert review["kind"] == "changes", review
                    reviewed_group = review["target"]["modules"][module_uuid]["caseListConfig"]["tile"]["grouping"]
                    assert reviewed_group["test"] == {**child, "value": "extension"}, reviewed_group
                    evidence("grouped-connection-later-review", review)
    label = {
        "my.parent/@case_type": "connected-case-type",
        "my.parent/@relationship": "connection-kind",
        "my.parent[@relationship = 'child']": "filtered-connection",
        "*[@relationship = 'child'][1]/@relationship": "wildcard-position",
        "*[position()][@relationship = 'child'][1]/@relationship": "wildcard-each-then-filter",
        "*[@relationship = 'child'][position() < 1.5]/@relationship": "wildcard-filter-then-compare-position",
        "café/@relationship": "unicode-index",
        "ʰ/@relationship": "jvm-index",
    }.get(identifier, request.node.callspec.id)
    evidence(f"tile-grouping-{label}", {
        "screens": run.screens,
        "answers": [exchange.json() for exchange in run.answered("navigate_menu")],
        "errors": run.page_errors,
    })
    assert len(run.screens) == 3, [exchange.json() for exchange in run.answered("navigate_menu")]
    listed, selected, opened = run.screens
    assert run.page_errors == []
    assert listed["list"]["tiles"] is True
    groups = [
        ("row-targeted-ada-visit", ["Nurse Amani", "Ada", "Seen", "Ben", "Referred", "Cal", "Referred", "Dot", "Referred"]),
    ] if group_by_type else [
        ("row-targeted-ada-visit", ["Nurse Amani", "Ada", "Seen", "Cal", "Referred"]),
        ("row-targeted-ben-visit", ["Nurse Chiku", "Ben", "Referred", "Dot", "Referred"]),
    ]
    expected_cards = [*groups, ("row-targeted-eve-visit", ["Nurse Imani", "Eve", "Seen"])]
    if filtered_connection:
        expected_cards = [groups[0], ("row-targeted-ben-visit", [*groups[1][1], "Eve", "Seen"])]
    if wildcard:
        expected_cards = [(
            "row-targeted-ada-visit",
            ["Nurse Amani", "Ada", "Seen", "Ben", "Referred", "Cal", "Referred", "Dot", "Referred", "Eve", "Seen"],
        )]
    assert [_card(row) for row in listed["list"]["rows"]] == expected_cards
    assert selected["breadcrumbs"][-1] == "Ada"
    assert opened["form"]["title"] == "Follow up"
    expected = ("" if "1.0000000000015" in identifier else
                "household" if group_by_type else "child" if group_by_relationship else riverside)
    wording = f"Grouping target {expected}" if expected else "Grouping target"
    assert [question["label"] for question in opened["form"]["questions"]] == [wording]
    if reopened is not None:
        evidence("grouped-connection-reopened", reopened.screens)
        assert not reopened.page_errors and not reopened.dialogs
        relisted, reselected, reentered = reopened.screens
        assert [_card(row) for row in relisted["list"]["rows"]] == expected_cards
        assert reselected["breadcrumbs"][-1] == "Ada"
        assert reentered["form"]["title"] == "Review the visit"
        assert [question["label"] for question in reentered["form"]["questions"]] == [wording]


def test_search_grouping_reads_the_relationship_of_the_installed_result_tree(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """Raw HQ Search XML omits child relationship. The indexed tree supplies it."""
    from corehq import privileges

    from proof.formplayer.apps import saved_profile
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring

    document = webapps_documents["targeted-search-workflow"]
    baseline = casedata.document_case_database(document)
    patient = next(row for row in baseline.cases if row.case_type == "patient")
    children = (
        replace(patient, case_id="search-group-child", name="A child", properties=(("area", "Clinic"),),
                indices=(("parent", "household", "search-group-parent", "child"),)),
        replace(patient, case_id="search-group-extension", name="B extension", properties=(("area", "Clinic"),),
                indices=(("parent", "household", "search-group-parent", "extension"),)),
        replace(patient, case_id="search-group-none", name="C no link", properties=(("area", "Clinic"),), indices=()),
    )
    parent = replace(patient, case_id="search-group-parent", case_type="household",
                     name="Parent outside the Search", indices=())
    database = replace(baseline, cases=(parent, *children))
    with webapps_hq.project(document, "maximum") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, "search-result-tile", operation=unit.operation)

        def see_cards(release, tag, indexed):
            release.hq.capture_search_fixtures = True
            run = Session(release, editor_driver).run([
                *steps.open_app("Search workflows"), *steps.choose("Recent patients"), steps.SCREEN,
            ])
            responses = [one.json() for one in run.answered("navigate_menu")]
            evidence(tag, {"screens": run.screens, "response": responses})
            assert not run.page_errors and not run.dialogs
            [listed] = run.screens
            assert listed["list"]["tiles"] is True, responses
            assert [row["id"] for row in listed["list"]["rows"]] == [
                "row-search-group-child",
                "row-search-group-none" if indexed else "row-search-group-extension",
            ], responses

        for indexed in (False, True):
            def group_search(app):
                profile = app.setdefault("profile", {}).setdefault("custom_properties", {})
                if indexed:
                    profile["cc-index-case-search-results"] = "yes"
                else:
                    profile.pop("cc-index-case-search-results", None)
                short = app["modules"][2]["case_details"]["short"]
                short["case_tile_template"] = "custom"
                short["case_tile_group"] = {
                    "doc_type": "CaseTileGroupConfig",
                    "index_identifier": "parent[boolean(@relationship)]/@case_type",
                    "header_rows": 1,
                }
                for row, column in enumerate(short["columns"]):
                    column.update(grid_x=0, grid_y=row, width=12, height=1)

            mode = "indexed" if indexed else "raw"
            with project.released(formplayer_runner, database=database, change=group_search,
                                  label=f"tile-search-{mode}") as release:
                see_cards(release, f"tile-search-{mode}", indexed)
                hq_menu = operations.held_app(unit, app_id).get_module(2)
                hq_form = hq_menu.get_form(0)
                identities = hq_menu.unique_id, hq_form.unique_id, hq_form.xmlns
                saved = pages.fresh_section_save(
                    editor_driver, unit, pages.CASE_LIST, app_id, hq_menu.unique_id, unit=unit,
                )
                assert saved.save and saved.save.status == 200, (saved.alerts, saved.unsent)
                saved_short = operations.held_app(unit, app_id).to_json()["modules"][2]["case_details"]["short"]
                assert saved_short["case_tile_group"]["index_identifier"] == "parent[boolean(@relationship)]/@case_type"
                assert all(
                    column.get("horizontal_align") and column.get("vertical_align") and column.get("font_size")
                    for column in saved_short["columns"]
                )
                with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                    with author.step(f"search-result-tile-api-{mode}"):
                        credential = operations.seed_api_user(unit, READER, mobile_access=True)
                    reads = retain.app_reads(author, app_id, credential)
                    data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(reads, data, media, registry.base("hq-case-lists"), claims="full")
                source["appId"] = document.id
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                evidence(f"tile-search-{mode}-source", source)
                request = {"id": f"tile-search-{mode}-read", "mode": "first-read", "input": source,
                           "holds": [{"key": "app", "pointer": "", "value": None}]}
                [reading] = retain.run_bundle([request])
                assert reading["kind"] == "read", reading.get("findings")
                doc = reading["held"][0]["found"]
                assert doc["appSettings"].get("searchResultMode") == (None if indexed else "unindexed")
                form_uuid = doc["formOrder"][doc["moduleOrder"][2]][0]
                [edited] = retain.run_bundle([{**request, "id": f"tile-search-{mode}-edit", "emitApplication": {
                    "appId": app_id, "domain": unit.domain, "mutations": [{
                        "kind": "renameForm", "uuid": form_uuid, "newId": "Check the group",
                    }],
                }}])
                application = edited["application"]
                with author.step(f"publish-search-result-tile-{mode}"):
                    upload = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
                assert upload.status == 200 and upload.response["success"], upload
                held_profile = operations.held_app(unit, app_id).to_json()["profile"]
                assert held_profile.get("custom_properties", {}).get("cc-index-case-search-results") == (
                    "yes" if indexed else None
                )
                reopened_worker = f"{database.user_id}-reopened"
                reopened_database = replace(
                    database, user_id=reopened_worker, username=f"{database.username}-reopened",
                    cases=tuple(replace(case, owner_id=reopened_worker) for case in database.cases),
                )
                with project.released(formplayer_runner, database=reopened_database, driver=editor_driver,
                                      saves=((pages.CASE_LIST, hq_menu.unique_id),),
                                      label=f"tile-search-{mode}-published") as reopened:
                    held = operations.held_app(unit, app_id).get_module(2)
                    form = held.get_form(0)
                    assert (held.unique_id, form.unique_id, form.xmlns) == identities
                    assert form.name["en"] == "Check the group"
                    see_cards(reopened, f"tile-search-{mode}-reopened", indexed)
                def current_source():
                    with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                        answers = retain.app_reads(author, app_id, credential)
                        project_data, media = retain.project_data_reads(author, app_id, credential)
                    native_input = retain.reading_input(
                        answers, project_data, media, registry.base("hq-case-lists"), claims="full",
                    )
                    native_input["appId"] = document.id
                    native_input["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                    return native_input

                [published] = retain.run_bundle([{
                    **request, "id": f"tile-search-{mode}-publish-read", "input": current_source(),
                }])
                assert published["kind"] == "read", published.get("findings")
                expected = {
                    key: value for key, value in published["held"][0]["found"].items()
                    if key != "fieldParent"
                }
                saved_profile(project, custom_properties={"cc-index-case-search-results": "no" if indexed else "yes"})
                [reviewed] = retain.run_bundle([{
                    **request, "id": f"tile-search-{mode}-review", "input": current_source(),
                    "expected": expected, "reviewChanges": True,
                }])
                evidence(f"tile-search-{mode}-later-hq-profile-review", reviewed.get("review"))
                assert reviewed["review"]["kind"] == "changes", reviewed
                updated = reviewed["review"]["target"]
                assert updated["appSettings"].get("searchResultMode") == ("unindexed" if indexed else None)
                assert updated["moduleOrder"] == expected["moduleOrder"]
                assert updated["formOrder"] == expected["formOrder"]


@pytest.mark.parametrize("identifier", [
    "my.parent/@nonexistent",
    "*[@relationship = 'child'][2]/@routeLabel",
], ids=["missing-connection-attribute", "missing-filtered-attribute"])
def test_unknown_tile_connection_attribute_stops_the_worker_list(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence, identifier,
):
    from corehq import privileges

    from proof.hq import operations, redis as hq_redis
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring

    document = webapps_documents[GROUP_FILTER]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    database = replace(database, cases=tuple(
        replace(case, indices=(
            ("parent", "household", "targeted-kijiji-household", "child"),
            ("my.parent", "household", "targeted-riverside-household", "child"),
        )) if case.case_type == "visit" else case
        for case in database.cases
    ))
    with webapps_hq.project(document, "maximum") as project:
        unit, app_id = project.unit, project.app_id
        _edit_tile_group_identifier(project, editor_driver, identifier)
        group = operations.held_app(unit, app_id).modules[0].case_details.short.case_tile_group
        assert (group.index_identifier, group.header_rows) == (identifier, 1)
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
            ])
        [screen] = run.screens
        exchanges = [reply.json() for reply in run.answered("navigate_menu")]
        evidence("tile-missing-attribute-native", {
            "identifier": identifier, "screen": screen, "native": exchanges, "pageErrors": run.page_errors,
        })
        assert not run.page_errors and "list" not in screen and "form" not in screen
        [refusal] = [reply for reply in exchanges if reply.get("status") == "error"]
        attribute = identifier.rsplit("/@", 1)[1]
        assert f"/@{attribute} which is not a valid question or value" in refusal["exception"]
        assert refusal["exception"] in screen["alerts"]

        authoring = Authoring(unit, {}, "tile-missing-attribute", operation=unit.operation)
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with authoring.step("tile-missing-attribute-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)
            responses = retain.app_reads(authoring, app_id, credential)
            data, media = retain.project_data_reads(authoring, app_id, credential)
        source = retain.reading_input(responses, data, media, registry.base("hq-case-lists"), claims="full")
        evidence("tile-missing-attribute-source", source)
        [reading] = retain.run_bundle([{"id": "tile-missing-attribute", "mode": "first-read", "input": source}])
        assert reading["kind"] == "account", reading
        [finding] = reading["findings"]
        assert finding["code"] == "menus-and-case-lists/case-tile-group-by-missing-connection-attribute"
        assert (finding["standing"], finding["cause"]) == ("fix-in-hq", "breaks-when-run")
        assert finding["place"]["kind"] == "case-list"
        assert finding["detail"]["name"] == identifier


def test_web_apps_rejects_tile_group_paths_through_a_scalar_index(
    hq, core_runner, formplayer_runner, editor_driver, webapps_documents, evidence
):
    import json

    document = webapps_documents[GROUP_FILTER]
    database = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    for position, identifier in enumerate(("parent", "parent/parent", "parent/*")):
        with webapps_hq.project(document, "maximum") as project:
            if identifier != "parent":
                posted = _edit_tile_group_identifier(project, editor_driver, identifier)
                assert json.loads(posted["case_tile_group"])["index_identifier"] == identifier
            with project.released(formplayer_runner, database=database) as release:
                run = Session(release, editor_driver).run([
                    *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
                ])
        screen = run.screens[0]
        native = [reply.json() for reply in run.answered("navigate_menu")]
        evidence(f"tile-grouping-locator-{position}", {
            "identifier": identifier, "screen": screen, "native": native, "pageErrors": run.page_errors,
        })
        assert run.page_errors == []
        if identifier == "parent":
            listing = screen["list"]
            assert listing["tiles"] is True
            assert [row["id"] for row in listing["rows"]] == [
                "row-targeted-ada-visit", "row-targeted-ben-visit", "row-targeted-eve-visit",
            ]
        else:
            assert "list" not in screen
            [refusal] = [response for response in native if response.get("status") == "error"]
            assert f"Logic references index/{identifier}" in refusal["exception"]
            assert refusal["exception"] in screen["alerts"]


@pytest.mark.parametrize("selector, many, refusals", [
    ("*", False, False),
    ("*", True, True),
    ("*[1]", True, False),
    ("*[@relationship = 'extension']", True, False),
    ("*[@case_type = 'household']/@relationship", True, True),
    ("my.parent[(@relationship = 'extension' and @case_type = 'household')]/@relationship", True, False),
], ids=["one", "ambiguous", "position", "wildcard-kind-filter", "ambiguous-attribute", "named-kind-and-type"])
def test_tile_index_selector_cardinality(hq, formplayer_runner, editor_driver, webapps_documents, evidence,
                                         selector, many, refusals):
    document = webapps_documents[GROUP_FILTER]
    original = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    sample = next(case for case in original.cases if case.name == "Ada")
    first = ("parent", "household", "targeted-kijiji-household", "child")
    second = ("my.parent", "household", "targeted-riverside-household", "extension")
    database = replace(original, cases=tuple(
        replace(case, indices=(first, second) if many else (first,)) if case is sample
        else replace(case, indices=()) if case.case_type == "visit" else case
        for case in original.cases
    ))
    with webapps_hq.project(document, "maximum") as project:
        _edit_tile_group_identifier(project, editor_driver, selector)
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
            ])
    [screen] = run.screens
    answers = [response.json() for response in run.answered("navigate_menu")]
    evidence("tile-index-selector", {"selector": selector, "screen": screen, "answers": answers})
    assert not run.page_errors
    if refusals:
        [refusal] = [reply for reply in answers if reply.get("status") == "error"]
        assert "XPath nodeset has more than one node" in refusal["exception"], refusal
    else:
        assert screen["list"]["tiles"] is True, answers
        # The lone nonempty group begins with Ada. The cases without a
        # selected connection form their own empty-key group with Ben first.
        assert [row["id"] for row in screen["list"]["rows"]] == [
            "row-targeted-ada-visit", "row-targeted-ben-visit",
        ]


@pytest.mark.parametrize("selector, reverse, position, filter_first, filter_last", [
    ("*[1]/@relationship", False, 1, False, False),
    ("*[1]/@relationship", True, 1, False, False),
    ("*[2]/@relationship", True, 2, False, False),
    ("*[1.9]/@relationship", True, 1, False, False),
    ("*[0]/@relationship", True, 0, False, False),
    ("*[last()]/@relationship", True, -1, False, False),
    ("*[position() = last()]/@relationship", True, -1, False, False),
    ("*[position() < 1.5]/@relationship", True, 1, False, False),
    ("*[position() mod 2 = 0]/@relationship", True, 2, False, False),
    ("*[(position() * 2) - 2]/@relationship", True, 2, False, False),
    ("*[@relationship = 'child'][position() + 1 = 2]/@relationship", True, 1, True, False),
    ("*[position()][last()]/@relationship", True, -1, False, False),
    ("*[@relationship = 'child'][last()]/@relationship", True, -1, True, False),
    ("*[position() = last()][@relationship = 'child']/@relationship", True, -1, False, True),
    ("*[@relationship = 'child'][1]/@relationship", True, 1, True, False),
    ("*[1][@relationship = 'child']/@relationship", True, 1, False, True),
], ids=["first-child", "first-extension", "second", "fractional", "zero",
        "last", "position-equals-last", "fractional-comparison", "even-positions", "numeric-predicate",
        "filter-then-arithmetic", "each-then-last",
        "filter-then-last", "last-then-filter", "filter-then-position", "position-then-filter"])
def test_tile_index_position_uses_device_connection_order(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, selector, reverse, position,
    filter_first, filter_last,
):
    document = webapps_documents[GROUP_FILTER]
    original = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    child = ("parent", "household", "targeted-kijiji-household", "child")
    extension = ("my.parent", "household", "targeted-riverside-household", "extension")
    ada = (extension, child) if reverse else (child, extension)
    # Ben and Cal distinguish a child key, an extension key, and the empty key.
    benches = {"Ada": ada, "Ben": (child,), "Cal": (extension,)}
    database = replace(original, cases=tuple(
        replace(case, indices=benches.get(case.name, ()))
        if case.case_type == "visit" else case for case in original.cases
    ))
    with webapps_hq.project(document, "maximum") as project:
        _edit_tile_group_identifier(project, editor_driver, selector)
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
            ])
            [restore] = release.hq.restores
            restored = casedata.database_of_restore(restore)
    [screen] = run.screens
    answers = [response.json() for response in run.answered("navigate_menu")]
    connections = {case.name: case.indices for case in restored.cases if case.case_type == "visit"}
    evidence("tile-index-position", {"selector": selector, "screen": screen, "answers": answers,
                                    "seeded": benches, "restored": connections})
    assert not run.page_errors and not run.dialogs
    if "last()" in selector:
        assert screen.get("list") is None
        refused = [reply for reply in answers if reply.get("status") == "error"]
        assert [reply["exception"] for reply in refused] == ["cannot handle function 'last'"]
        return
    assert screen["list"]["tiles"] is True, answers
    for edges in connections.values():
        assert [edge[0] for edge in edges] == sorted(edge[0] for edge in edges)
    cards = [_card(row) for row in screen["list"]["rows"]]
    def key(connections):
        kinds = [connection[3] for connection in connections]
        if filter_first:
            kinds = [kind for kind in kinds if kind == "child"]
        index = len(kinds) - 1 if position == -1 else position - 1
        result = kinds[index] if 0 <= index < len(kinds) else ""
        return "" if filter_last and result != "child" else result

    groups = {}
    for name in ("Ada", "Ben", "Cal", "Dot", "Eve"):
        groups.setdefault(key(connections[name]), []).append(name)
    assert [row for row, _ in cards] == [f"row-targeted-{names[0].lower()}-visit" for names in groups.values()]
    for (_, cells), names in zip(cards, groups.values(), strict=True):
        assert [cell for cell in cells if cell in connections] == names, cards


def _to_visits(scenario):
    return steps.path(steps.open_app(f"Tile {scenario}"), steps.choose("Visits"), steps.choose("Record visit"))


def _open_visit(case_id):
    return steps.click(f"#menu-region [id='row-{case_id}']")


def test_web_apps_offers_each_selected_cases_tabs_and_opens_their_own_fields(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from proof.observe.visit_layout_data import visits

    with webapps_hq.project(webapps_documents["tile-detail-tabs"], "maximum") as project:
        with project.released(formplayer_runner, database=visits()) as release:
            session = Session(release, editor_driver)
            west = session.run([
                *_to_visits("detail-tabs"), *_open_visit("west"), steps.SCREEN,
                *steps.click("#case-detail-modal .js-detail-tabs [role='tab']", "Follow-up"), steps.SCREEN,
            ])
            east = Session(release, editor_driver).run([*_to_visits("detail-tabs"), *_open_visit("east"), steps.SCREEN])
    first, second = [screen["detail"] for screen in west.screens]
    other = east.screens[0]["detail"]
    evidence("visit-tabs", {"west": [first, second], "east": other})
    assert first["tabs"] == [{"title": "Visit", "active": True}, {"title": "Follow-up", "active": False}]
    assert first["rows"] == [{"header": "Name", "value": "Amina"}, {"header": "Village", "value": "West"}]
    assert second["tabs"][1]["active"] is True
    assert second["rows"] == [{"header": "Last visit", "value": "Monday"}]
    assert [tab["title"] for tab in other["tabs"]] == ["Visit"]
    assert [row["value"] for row in other["rows"]] == ["Baraka", "East"]
    assert west.page_errors == east.page_errors == []


def test_web_apps_lays_out_the_selected_cases_independent_details_grid(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from proof.observe.visit_layout_data import visits

    with webapps_hq.project(webapps_documents["tile-detail-layout"], "maximum") as project:
        with project.released(formplayer_runner, database=visits()) as release:
            run = Session(release, editor_driver).run([
                *_to_visits("detail-layout"), *_open_visit("east"),
                {"call": "webapps/case_layout", "arg": {"surface": "detail"}},
            ])
    cells = run.value(-1)["cells"]
    evidence("detail-grid", cells)
    assert [cell["value"] for cell in cells] == ["Baraka", "East", "Tuesday"]
    assert [cell["position"] for cell in cells] == ["1 / 1 / 2 / 13", "2 / 1 / 3 / 13", "3 / 1 / 4 / 13"]


def test_web_apps_shows_the_named_slots_in_layout_order(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from proof.observe.visit_layout_data import visits

    with webapps_hq.project(webapps_documents["tile-named-layout"], "maximum") as project:
        with project.released(formplayer_runner, database=visits()) as release:
            run = Session(release, editor_driver).run([*_to_visits("named-layout"), steps.SCREEN])
    listed = run.screens[0]["list"]
    assert listed["tiles"]
    west = next(row for row in listed["rows"] if row["id"] == "row-west")
    evidence("named-slots-west", west["cells"])
    # The list's hidden sort field rides the tile as a zero-width cell Web
    # Apps hides; the ten named positions are the cells it shows.
    shown = [cell for cell in west["cells"] if not cell["hidden"]]
    assert len(shown) == 10
    assert len(west["cells"]) - len(shown) == 1
    assert shown[0]["text"] == "Amina"
    assert shown[1]["text"] == "Village\u2005West"
    assert shown[-1]["text"] == "Visit part 7\u2005Amina 7"


@pytest.mark.reader("webapps")
def test_web_apps_reads_the_named_tile_heading_as_part_of_the_location(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from proof.observe.visit_layout_data import named_heading_visits

    with webapps_hq.project(webapps_documents["tile-named-headings"], "maximum", case_list_map=True) as project:
        with project.released(formplayer_runner, database=named_heading_visits()) as release:
            run = Session(release, editor_driver).run([*_to_visits("named-headings"), steps.SCREEN])
    assert run.page_errors == []
    listed = run.screens[0]["list"]
    answer = run.answered("navigate_menu")[-1].json()
    evidence("named-tile-headings", {
        "list": listed, "styles": answer["styles"], "entities": answer["entities"], "errors": run.console_errors,
    })
    assert listed["tiles"] and listed["mapOffered"]
    shown = _placed(next(row for row in listed["rows"] if row["id"] == "row-west"))
    assert len(shown) == 10, shown
    assert shown[1] == "Village\u2005West"
    assert "Site" in shown[3] and "Open" in shown[3], shown
    assert shown[5].startswith("Due"), shown
    assert shown[7] == "Location\u20051.25 2.75"
    assert shown[8] == "12 24 15 24 15 20"
    assert shown[9] == "Points\u200512 24 14 22"
    # The map splits the first Address field on spaces. Its input includes
    # the heading even though the case holds a valid pair of coordinates.
    [index] = [i for i, style in enumerate(answer["styles"]) if style.get("displayFormat") == "Address"]
    assert index == 7
    assert {entity["id"]: entity["data"][index] for entity in answer["entities"]} == {
        "west": shown[7], "east": shown[7],
    }
    assert any(
        "Invalid LatLng" in entry["error"] and "Location\u20051.25" in entry["error"]
        for entry in run.console_errors
    ), run.console_errors


def test_web_apps_keeps_the_selected_case_above_forms_and_expands_the_chosen_detail(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence
):
    from proof.observe.visit_layout_data import visits

    observed = {}
    for scenario, values, expanded in (
        ("persistent-line", ["East"], None),
        ("persistent-inline", ["Baraka", "East", "Tuesday"], ["Baraka", "East", "Tuesday"]),
        ("persistent-external", ["Tuesday"], ["Tuesday"]),
    ):
        with webapps_hq.project(webapps_documents[f"tile-{scenario}"], "maximum") as project:
            with project.released(formplayer_runner, database=visits()) as release:
                select = _open_visit("east") if expanded else steps.select_case("east")
                actions = [*_to_visits(scenario), *select, steps.SCREEN,
                           {"call": "webapps/case_layout", "arg": {"surface": "form"}}]
                context_index = len(actions) - 1
                if expanded:
                    actions.extend([*steps.click("#persistent-case-tile .persistent-sticky", visible=True), steps.SCREEN])
                run = Session(release, editor_driver).run(actions)
                assert run.screens[0]["form"]["title"] == "Record visit"
                context = run.value(context_index)
                observed[scenario] = context
                assert [cell["value"] for cell in context["cells"]] == values
                assert context["expands"] is bool(expanded)
                if expanded:
                    assert [row["value"] for row in run.screens[1]["detail"]["rows"]] == expanded
                assert run.page_errors == []
    evidence("selected-case-above-form", observed)


def test_web_apps_keeps_the_tile_setting_but_uses_it_only_for_a_single_case_datum(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    from corehq import privileges
    from lxml import etree

    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe.visit_layout_data import visits
    from proof.webapps.observe import MULTI_SELECT_CONTINUE

    database = visits()
    case_ids = [case.case_id for case in database.cases]
    observed = {}
    with webapps_hq.project(webapps_documents[DOCUMENT], "maximum") as project:
        for multiple in (False, True):
            app = operations.held_app(project.unit, project.app_id)
            short = app.modules[0].case_details.short
            short.persist_tile_on_forms = True
            short.multi_select = multiple
            app.save()
            with project.released(
                formplayer_runner, database=database, saves=((pages.CASE_LIST, project.module_id(0)),),
                driver=editor_driver, label=f"persistent-tile-with-many-{multiple}",
            ) as release:
                saved = _tile_columns(release)
                assert len(saved) == 3
                stored = release.doc["modules"][0]["case_details"]["short"]
                assert stored["persist_tile_on_forms"] is True and bool(stored["multi_select"]) == multiple
                build = operations.held_app(project.unit, release.build_id)
                suite = etree.fromstring(build.fetch_attachment("files/suite.xml"))
                datum_kind = "instance-datum" if multiple else "datum"
                assert suite.xpath(f".//entry/session/{datum_kind}/@detail-persistent") == ["m0_case_short"]
                for count in (1, 2) if multiple else (1,):
                    if multiple:
                        select = [step for case_id in case_ids[:count]
                                  for step in steps.click(f"#menu-region [id='row-{case_id}'] .select-row-checkbox",
                                                          within=steps.WITHIN_MS)]
                        select.extend(steps.navigate(MULTI_SELECT_CONTINUE, steps.arrive(form=True), visible=True))
                    else:
                        select = steps.select_case(case_ids[0])
                    actions = [*TO_THE_LIST, *select, steps.SCREEN,
                               {"call": "webapps/case_layout", "arg": {"surface": "form"}}]
                    run = Session(release, editor_driver).run(actions, deadline=45)
                    screen = run.screens[-1]
                    tile = run.value(len(actions) - 1)
                    observed[f"{datum_kind}-{count}"] = {"tile": tile, "screen": screen}
                    assert not run.page_errors and not run.dialogs, observed
                    assert screen["form"]["title"] == "Record visit"
                    assert ([cell["value"] for cell in tile["cells"]] if tile else []) == (
                        [] if multiple else ["Amina", "West", "Monday"]
                    ), observed

        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, DOCUMENT, operation=unit.operation, driver=editor_driver)
        menu_id = project.module_id(0)
        native = operations.held_app(unit, app_id).get_module(0).get_form(0)
        form_id, namespace = native.unique_id, native.xmlns

        def save_list():
            reopened = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, menu_id)
            assert reopened.save and reopened.save.status == 200 and not reopened.refused, reopened

        save_list()
        # The single-case fixture originally used Previous Screen. HQ builds
        # that stored setting at the top level, but its Settings editor does
        # not save it once the list selects several cases.
        refusal = pages.fresh_section_save(
            editor_driver, unit, pages.FORM_SETTINGS, app_id, form_id, harness_only=True,
        )
        assert (refusal.save.status, refusal.save.raised) == (500, "jsonobject.exceptions.BadValueError")
        evidence("previous-screen-in-a-multiple-case-menu-is-not-editor-maintainable", {
            "status": refusal.save.status, "raised": refusal.save.raised,
        })
        app = operations.held_app(unit, app_id)
        app.get_form(form_id).post_form_workflow = "default"
        app.save()
        settings = pages.fresh_section_save(editor_driver, unit, pages.FORM_SETTINGS, app_id, form_id)
        assert settings.save and settings.save.status == 200 and not settings.refused, settings

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("persistent-tile-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                source = retain.reading_input(answers, project_data, media, registry.base("hq-case-lists"), claims="full")
                source["declaration"] = {"runsOnlyOn": "web-apps", "splitDatetime": False}
                if stage == "source":
                    evidence("persistent-tile-multiple-reader-source", source)
                [result] = retain.run_bundle([{
                    "id": f"persistent-tile-multiple-{stage}", "mode": "first-read", "input": source,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                config = raw["modules"][raw["moduleOrder"][0]]["caseListConfig"]
                assert config["tile"]["persistOnForms"] is True
                assert config["selection"]["kind"] == "multiple"
                return {key: value for key, value in raw.items() if key != "fieldParent"}, result

            original, _ = read("source")
            [form_uuid] = [uuid for uuid, form in original["forms"].items() if form["name"] == "Record visit"]
            title = "Review the visit"
            _, edited = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{"kind": "renameForm", "uuid": form_uuid, "newId": title}],
            })
            with author.step("publish-persistent-tile-and-multiple-selection"):
                application = edited["application"]
                result = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=app_id))
            assert result.status == 200 and result.response["success"], result
            save_list()
            reopened = operations.held_app(unit, app_id).get_module(0)
            stored = reopened.get_form(0)
            assert (reopened.unique_id, stored.unique_id, stored.xmlns) == (menu_id, form_id, namespace)

            with project.released(formplayer_runner, database=database, label="publish-multiple-with-persistent-tile") as release:
                actions = [
                    *steps.open_app("Visit tiles"), *steps.choose("Visits"), *steps.choose(title),
                    *[step for case_id in case_ids[:2]
                      for step in steps.click(f"#menu-region [id='row-{case_id}'] .select-row-checkbox", within=steps.WITHIN_MS)],
                    *steps.navigate(MULTI_SELECT_CONTINUE, steps.arrive(form=True), visible=True),
                    steps.SCREEN, {"call": "webapps/case_layout", "arg": {"surface": "form"}},
                ]
                run = Session(release, editor_driver).run(actions, deadline=45)
                assert not run.page_errors and not run.dialogs, run
                assert run.screens[-1]["form"]["title"] == title
                tile = run.value(len(actions) - 1)
                assert not tile or not tile["cells"], tile

            published, _ = read("published")
            later = "Review the completed visit"
            ops.set_json(author, app_id, "/modules/0/forms/0/name/en", later)
            settings = pages.fresh_section_save(editor_driver, unit, pages.FORM_SETTINGS, app_id, form_id)
            assert settings.save and settings.save.status == 200 and not settings.refused, settings
            _, changed = read("later-HQ-edit", expected=published, reviewChanges=True)
            assert changed["review"]["kind"] == "changes", changed["review"]
            assert changed["review"]["target"]["forms"][form_uuid]["name"] == later
    evidence("persistent-tile-on-scalar-and-collection-entries", observed)


@pytest.mark.parametrize("view", ("table", "tile"))
def test_hq_detail_tab_lists_and_orders_the_selected_households_open_members(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, view,
):
    from xml.etree import ElementTree

    from casexml.apps.case.mock import CaseBlock
    from corehq.apps.app_manager.models import DetailColumn, DetailTab
    from corehq.apps.hqcase.utils import submit_case_blocks
    from corehq.form_processor.models import CommCareCase

    from proof.hq import operations

    stamp = "2025-12-01T08:00:00.000Z"

    def case(identity, name, case_type, *, parent=None, priority=None):
        return casedata.CaseRecord(
            identity, case_type, name, casedata.USER_ID, stamp, stamp, None,
            (("notes", priority),) if priority is not None else (),
            (("parent", "household", parent, "child"),) if parent else (),
        )

    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (
        case("household-opened", "Selected household", "household"),
        case("household-neighbor", "Empty household", "household"),
        case("household-outside", "Different household", "household"),
        case("member-later", "Alpha member", "member", parent="household-opened", priority="zulu"),
        case("member-earlier", "Zulu member", "member", parent="household-opened", priority="alpha"),
        case("member-closed", "Closed member", "member", parent="household-opened", priority="middle"),
        case("member-outside", "Different household's member", "member", parent="household-outside", priority="first"),
    ))

    def enable_web_apps(config):
        return replace(config, privileges=config.privileges | {"CLOUDCARE"})

    with webapps_hq.authored_project(webapps_documents["hq-advanced"], "A", configure=enable_web_apps) as project:
        with project.unit.committing():
            app = operations.held_app(project.unit, project.app_id)
            app.cloudcare_enabled = True
            menu = app.get_module(0)
            followup = menu.get_form(1).name["en"]
            detail = menu.case_details.long
            detail.columns = [
                DetailColumn.wrap({"model": "case", "field": field, "format": fmt, "header": {"en": title}})
                for field, fmt, title in (
                    ("name", "plain", "Household"), ("name", "plain", "Member"), ("notes", "invisible", "Rank"),
                )
            ]
            if view == "tile":
                detail.case_tile_template = "custom"
                for index, column in enumerate(detail.columns):
                    column.grid_x = 2 if index < 2 else 8
                    column.grid_y = min(index, 1)
                    column.width = 6 if index < 2 else 3
                    column.height = 1
            detail.tabs = [
                DetailTab.wrap({"starting_index": 0, "isTab": True, "header": {"en": "Household"}}),
                DetailTab.wrap({"starting_index": 1, "isTab": True, "header": {"en": "Members"},
                                "has_nodeset": True, "nodeset_case_type": "member"}),
            ]
            app.save()
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_DETAIL, project.app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        current = operations.held_app(project.unit, project.app_id).get_module(0).case_details.long
        evidence("saved-detail-member-tab", {
            "columns": [column.to_json() for column in current.columns],
            "tabs": [tab.to_json() for tab in current.tabs],
        })

        def close_member(_):
            block = CaseBlock(case_id="member-closed", close=True, user_id=database.user_id,
                              date_modified=casedata._datetime("2025-12-02T08:00:00.000Z"))
            submit_case_blocks([ElementTree.tostring(block.as_xml(), encoding="unicode")],
                               project.unit.domain, user_id=database.user_id)
            assert CommCareCase.objects.get_case("member-closed", project.unit.domain).closed

        def exercise(label, menu_name, tab_name):
            with project.released(formplayer_runner, database=database, change=close_member, label=label) as release:
                for household_id, wanted in (
                    ("household-opened", ["Zulu member", "Alpha member"]),
                    ("household-neighbor", ["List is empty."]),
                ):
                    if view == "tile" and household_id == "household-opened":
                        wanted = ["Alpha member", "Zulu member"]
                    actions = [
                        *steps.open_app("Member visits"), *steps.choose(menu_name), *steps.choose(followup),
                        *steps.click(f"#menu-region [id='row-{household_id}']"),
                        *steps.click("#case-detail-modal .js-detail-tabs [role='tab']", tab_name), steps.SCREEN,
                    ]
                    if view == "tile":
                        actions.append({"call": "webapps/case_layout", "arg": {"surface": "detail"}})
                    run = Session(release, editor_driver).run(actions, deadline=45)
                    detail_screen = run.screens[0]["detail"]
                    evidence(f"{label}-{household_id}", detail_screen)
                    assert not run.page_errors and not run.dialogs, run.screens
                    assert detail_screen["tabs"] == [
                        {"title": "Household", "active": False}, {"title": tab_name, "active": True},
                    ]
                    if view == "tile":
                        layout = run.value(-1)
                        evidence(f"{label}-{household_id}-layout", layout)
                        visible_cells = [
                            {"value": wanted[0], "position": "2 / 3 / 3 / 9"},
                            {"value": "zulu", "position": "2 / 9 / 3 / 12"},
                            {"value": wanted[1], "position": "2 / 3 / 3 / 9"},
                            {"value": "alpha", "position": "2 / 9 / 3 / 12"},
                        ] if household_id == "household-opened" else []
                        assert layout["cells"] == visible_cells, layout
                    else:
                        assert [row["value"] for row in detail_screen["rows"] if row["value"]] == wanted, detail_screen
                        assert all(row["header"] in ("Member", "", None) for row in detail_screen["rows"]), detail_screen
                        assert any(row["header"] == "Member" for row in detail_screen["rows"]), detail_screen

        exercise("hq-authored-members", "Households", "Members")
        from proof.formplayer.test_restored_case_name_search import _republish_search

        renamed_menu = "Households and members"
        _republish_search(project.unit, editor_driver, project.app_id, menu, 0, renamed_menu,
                          evidence=evidence, detail_tab="Members")
        exercise("nova-published-members", renamed_menu, "Members edited in HQ")


def test_hq_case_columns_can_read_a_translated_detail_locale(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """HQ binds the calculated column's lang variable through the locale table."""
    from corehq.apps.app_manager.models import DetailColumn

    from proof.checks.compare.app_strings import parse_app_strings
    from proof.hq import operations

    def enable_web_apps(config):
        return replace(config, privileges=config.privileges | {"CLOUDCARE"})

    row = casedata.CaseRecord(
        "locale-household", "household", "Amina", casedata.USER_ID,
        "2025-12-01T08:00:00.000Z", "2025-12-01T08:00:00.000Z", None, (), (),
    )
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), (row,))
    with webapps_hq.authored_project(webapps_documents["hq-advanced"], "A", configure=enable_web_apps) as project:
        with project.unit.committing():
            app = operations.held_app(project.unit, project.app_id)
            app.cloudcare_enabled = True
            app.langs = ["en", "fr"]
            app.translations = {
                "en": {"lang.current": "worker-zone-1"},
                "fr": {"lang.current": "worker-zone-2"},
            }
            menu = app.get_module(0)
            followup = menu.get_form(1).name["en"]
            for screen, label in (("short", "List"), ("long", "Details")):
                detail = getattr(menu.case_details, screen)
                detail.columns.append(DetailColumn.wrap({
                    "model": "case", "field": f"concat('{label}: ', $lang)",
                    "format": "plain", "header": {"en": label}, "useXpathExpression": True,
                }))
            app.save()

        for section in (pages.CASE_LIST, pages.CASE_DETAIL):
            saved = pages.fresh_section_save(editor_driver, project.unit, section, project.app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        app = operations.held_app(project.unit, project.app_id)
        for language, value in (("en", "worker-zone-1"), ("fr", "worker-zone-2")):
            assert parse_app_strings(app.create_app_strings(language))["lang.current"] == value

        def exercise(label, menu_name, french):
            with project.released(formplayer_runner, database=database, label=label) as release:
                seen = {}
                for language, value in (("en", "worker-zone-1"), ("fr", french)):
                    session = Session(release, editor_driver)
                    run = session.run([
                        *steps.open_app("Member visits"), *steps.choose(menu_name), *steps.choose(followup),
                        {"eval": "() => document.querySelector('#menu-region').innerText"},
                        *steps.click("#menu-region [id='row-locale-household']"), steps.SCREEN,
                    ], worker_language=language, name=f"{label}-{language}")
                    assert not run.page_errors and not run.dialogs, run.screens
                    listing = run.value(-4)
                    detail = run.screens[0]["detail"]
                    seen[language] = {"listing": listing, "detail": detail}
                    assert f"List: {value}" in listing, listing
                    assert any(cell["value"] == f"Details: {value}" for cell in detail["rows"]), detail
                evidence(label, seen)

        exercise("hq-authored-detail-language", "Households", "worker-zone-2")
        from proof.formplayer.test_restored_case_name_search import _republish_search

        renamed = "Household language values"
        _republish_search(project.unit, editor_driver, project.app_id, menu, 0, renamed,
                          evidence=evidence, review_detail_language=True)
        exercise("nova-published-detail-language", renamed, "worker-zone-reviewed-in-hq")


def test_case_views_evaluate_numeric_functions_on_the_restored_case_value(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    """A column calculates on the value that the worker actually restored."""
    from corehq.apps.app_manager.models import DetailColumn

    from proof.formplayer.test_restored_case_name_search import _republish_search
    from proof.hq import operations

    def enable_web_apps(config):
        return replace(config, privileges=config.privileges | {"CLOUDCARE"})

    examples = (
        ("whole", "007", "7|7|7|7|7|7|3", "|007|xxy"),
        ("fraction", "-7.5", "-7.5|-7|7.5|-7|-8|-7|4", "-7|5|-y.5"),
        ("text", "blue", "NaN|NaN|NaN|NaN|NaN|NaN|4", "|blue|blue"),
        ("exponent", "1.0E7", "NaN|NaN|NaN|NaN|NaN|NaN|5", "1|0E7|1.xEy"),
        ("absent", None, "NaN|NaN|NaN|NaN|NaN|NaN|0", "||"),
    )
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
        casedata.CaseRecord(
            f"numeric-{label}", "household", label, casedata.USER_ID,
            "2025-12-01T08:00:00.000Z", "2025-12-01T08:00:00.000Z", None,
            (("phone_number", value),) if value is not None else (), (),
        )
        for label, value, _, _text in examples
    ))
    calculations = ("number", "int", "abs", "ceiling", "floor", "round", "string-length")
    extended = (
        "pow(-2, 3)", "min(7, 3, 9)", "max(7, 3, 9)", "sqrt(9)", "exp(0)",
        "log(1)", "log10(100)", "sin(0)", "cos(0)", "tan(0)", "asin(0)",
        "acos(1)", "atan(0)", "atan2(0, 1)", "round(pi() * 1000)",
        "sqrt(-1)", "log(0)", "exp(1000)", "pow(1, 1 div 0)",
        "1 div min(0, -0.00001 * 0)",
    )
    derived = "-8|3|9|3|1|0|2|0|1|0|0|0|0|0|3142|NaN|-Infinity|Infinity|NaN|-Infinity"
    text = (
        "substring-before(phone_number, '.')", "substring-after(phone_number, '.')",
        "translate(phone_number, '07', 'xy')",
        "concat(substring-after(substr('A😀B', 1, 2), ''), substr('A😀B', 2, 3))",
        "translate('aaa', 'aa', 'b')",
        "count-selected(concat(phone_number, '  active'))",
        "selected-at(concat(phone_number, '  active'), 0)",
        "sort-by('b a c b', '1 1 0 1', false())",
        "join-chunked('/', -2, '😀A', 'B')",
        "join('/', distinct-values(concat('before  ', phone_number, ' after before')))",
        "index-of(distinct-values('b a b c'), 'c')",
        "index-of('b a', 'missing')",
        "boolean(phone_number)",
        "boolean-from-string(concat('TR', 'UE'))",
        "contains(phone_number, '0')",
        "ends-with(concat(phone_number, '😀'), '😀')",
        "json-property(concat('{value:', if(boolean(phone_number), phone_number, 'null'), '}'), 'value')",
        "json-property(phone_number, 'value')",
        "id-compress(string-length(phone_number), 'CD', 'AB', 'ABCDE', 1)",
        "checklist(1, 1, contains(phone_number, '0'), boolean(phone_number))",
        "checksum('verhoeff', if(boolean(phone_number), '236', ''))",
    )
    fields = ", '|', ".join((*[f"{function}(phone_number)" for function in calculations], *extended, *text))
    with webapps_hq.authored_project(webapps_documents["hq-advanced"], "A", configure=enable_web_apps) as project:
        with project.unit.committing():
            app = operations.held_app(project.unit, project.app_id)
            app.cloudcare_enabled = True
            menu = app.get_module(0)
            followup = menu.get_form(1).name["en"]
            for screen, label in (("short", "List"), ("long", "Details")):
                detail = getattr(menu.case_details, screen)
                detail.columns.append(DetailColumn.wrap({
                    "model": "case", "field": f"concat('{label}: ', {fields})",
                    "format": "plain", "header": {"en": label}, "useXpathExpression": True,
                }))
            app.save()

        for section in (pages.CASE_LIST, pages.CASE_DETAIL):
            saved = pages.fresh_section_save(editor_driver, project.unit, section, project.app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def exercise(stage, menu_name):
            with project.released(formplayer_runner, database=database, label=stage) as release:
                observed = {}
                for label, source, expected, rewritten in examples:
                    run = Session(release, editor_driver).run([
                        *steps.open_app("Member visits"), *steps.choose(menu_name), *steps.choose(followup),
                        {"eval": f"() => document.querySelector('#row-numeric-{label}').innerText"},
                        *steps.click(f"#menu-region [id='row-numeric-{label}']"), steps.SCREEN,
                    ], name=f"{stage}-{label}")
                    assert not run.page_errors and not run.dialogs, run.screens
                    listed = run.value(-4)
                    details = run.screens[0]["detail"]
                    observed[label] = {"list": listed, "details": details}
                    unique = f"before/{source}/after" if source else "before/after"
                    as_boolean = "true" if source else "false"
                    has_zero = "true" if source and "0" in source else "false"

                    json_value = source if source in ("007", "blue") else ""
                    code = {0: "AA", 3: "AD", 4: "AE", 5: "BA"}[len(source or "")]
                    selected_once = "true" if source and "0" not in source else "false"
                    digit = "3" if source else "0"
                    values = (
                        f"{expected}|{derived}|{rewritten}|😀||2|{source or ''}|b b a c|😀/AB|{unique}|2|"
                        f"|{as_boolean}|true|{has_zero}|true|{json_value}||{code}|{selected_once}|{digit}"
                    )
                    assert f"List: {values}" in listed, listed
                    assert any(cell["value"] == f"Details: {values}" for cell in details["rows"]), details
                evidence(stage, observed)

        exercise("hq-authored-numeric-columns", "Households")
        renamed = "Household numeric values"
        _republish_search(project.unit, editor_driver, project.app_id, menu, 0, renamed, evidence=evidence,
                          review_case_column="Details")
        exercise("nova-published-numeric-columns", renamed)


@pytest.mark.parametrize("identifier", [
    "../case_name",
    "../@case_id",
    "../case_name[. = 'Team A']",
    "parent/parent::node()/@case_id",
], ids=["record-name", "record-id", "filtered-record-name", "explicit-parent-step"])
def test_tile_group_path_cannot_climb_after_selecting_the_index(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence, identifier,
):
    from proof.hq import operations

    document = webapps_documents[GROUP_FILTER]
    original = casedata.database_of_restore((document.root / "restore.xml").read_bytes())
    names = {"Ada": "Team A", "Ben": "Team A", "Cal": "Team A", "Dot": "Team A", "Eve": "Team B"}
    database = replace(original, cases=tuple(
        replace(case, name=names[case.name]) if case.case_type == "visit" else case
        for case in original.cases
    ))
    with webapps_hq.project(document, "maximum") as project:
        _edit_tile_group_identifier(project, editor_driver, identifier)
        held = operations.held_app(project.unit, project.app_id).get_module(0)
        assert held.case_details.short.case_tile_group.index_identifier == identifier
        saved = pages.fresh_section_save(
            editor_driver, project.unit, pages.CASE_LIST, project.app_id, held.unique_id,
        )
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        assert operations.held_app(project.unit, project.app_id).get_module(0).case_details.short.case_tile_group.index_identifier == identifier
        with project.released(formplayer_runner, database=database) as release:
            run = Session(release, editor_driver).run([
                *steps.open_app("Grouped visits"), *steps.choose("Visits"), steps.SCREEN,
            ], deadline=30)
    screen = run.screens[0]
    replies = [reply.json() for reply in run.answered("navigate_menu")]
    evidence("tile-group-path-parent-step-refusal", {
        "identifier": identifier, "screen": screen, "native": replies, "errors": run.page_errors,
    })
    assert not run.page_errors and not run.dialogs, run
    assert "list" not in screen and "form" not in screen
    [refusal] = [reply for reply in replies if reply.get("status") == "error"]
    assert refusal["exception"] == "unsupported construct [step other than 'child::name', '.', '..']"
    assert refusal["exception"] in screen["alerts"]
