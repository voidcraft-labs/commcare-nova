"""What CommCare Android makes of a list's hidden columns, on HQ's build and on Nova's local archive.

Contract (``proof/android/README.md``, "Checks"): each test reads a corpus
document as the pull request's own emitter wrote it, published as the
corpus captured it (``proof.rules.conftest.published``), released and served
by HQ's own views with the cases the document's own restore fixes
(``proof.formplayer.hq.serve`` over ``proof.observe.casedata.
database_of_restore``, which gives every case to the lane's worker), and
installed twice on a device whose network is HQ's views over that state
(``observe.app``): HQ's download of the release (``observe.release_archive``),
which a worker installs from HQ, and the document's local archive naming the
app HQ holds (``proof.observe.served.local_archive``), which a worker
downloads. Each list the walk opens is searched for the test's terms
(``searches``) with fuzzy search as installed, on and off
(``Lists.java::searched``); a search's result is the first text of each row it
finds.

- ``targeted-hidden-column``: a column hidden from Results is a field of the
  list on both exports, HQ's ``invisible`` column, and Core's search matches
  every field's text (``util/EntitySortUtil.sortEntities``), so a search for
  ``Riverside``, which only the hidden column holds, finds Amina's row alone.
- ``targeted-tile-hidden-order``: a tile list's order rules on two columns
  hidden from Results are sort rows with no stored column, for which HQ's
  build and the local archive append a zero-width field with no cell.
  ``rank`` is set by hand so the first rule's order is the reverse of the
  names', and the served worker owns every case, so the owner rule ties.
  The rows come Chausiku, Baraka, Amina; each row lays out its two placed
  cells and no other; the Sort menu lists Name and Village alone; and a
  search for ``zulu``, which no placed cell holds, finds Amina's row alone.

- ``targeted-preview-android-renders``: a custom tile of three cells whose
  vertical alignments are top, middle and bottom, which Nova writes as
  ``start``, ``center`` and ``end``. Android matches only ``top``, ``center``
  and ``bottom`` (``views/EntityViewTile.java::computeGravity``), so only the
  middle cell takes its alignment, and a text view given no vertical gravity
  draws at the top: the top and bottom cells both read ``top``. Preview
  running as Android draws them the same way (``lib/preview/platform.ts``,
  ``tileVerticalAlign``).
- ``targeted-search-workflow-android`` and ``targeted-search-workflow``: no
  expectation of theirs fixes a case value, so they hold no restore, and HQ
  serves the document's own case database
  (``proof.observe.casedata.document_case_database``), as Formplayer's tests
  of them do. Each list-first menu opens on the worker's own cases, and the
  device's record of what it asked HQ (``observe.app``'s ``hq``) holds no
  search in the walk that reaches the list and none outside the walks that
  press Search (the two that end on the results, and each that goes on past
  them to a case or a form, which presses Search again in a fork of its
  own). In each of those, the screen records how many requests HQ had
  answered the device just before each press of Search and just after it
  (``Queries.java``, ``pressCounted``): the worker's, and the reader's own
  presses on the screens it opens first to probe the search (``withAnswer``,
  ``typed``). Every search of the walk falls between the two counts of one
  press, exactly one a press, so none was sent as a screen opened; the
  worker's press sent one; and the screen finishes with ``RESULT_OK``.
  Android's search screen never runs a query's default search itself:
  ``QueryRequestActivity`` sends a query only from its Search button
  (``QueryRequestUiController.kt``, ``makeQueryRequest``), and nothing in the
  app reads ``RemoteQuerySessionManager.doDefaultSearch``.

Plausible failures: a search that finds every row whatever it is asked (each
finds one), a hidden field a device draws, a tile ordered by its names (the
default), two exports that differ (each assertion holds on both), a tile
cell drawn at an alignment Preview does not draw, and a list-first menu that
searches before the worker asks (a query screen on the way to the list, a
search HQ answers for the list or for a sign-in, a search sent when the
query screen opens, two searches for one press, or a query screen that
closes itself or finishes without its result).
"""

from __future__ import annotations

import json
from contextlib import contextmanager
from dataclasses import replace

import pytest

pytestmark = pytest.mark.reader("android")

LIST = "EntitySelectActivity"
# Android's Activity.RESULT_OK, which QueryRequestActivity hands back once HQ's answer is read (processSuccess).
RESULT_OK = -1
FUZZY = ("asInstalled", "fuzzyOn", "fuzzyOff")


@contextmanager
def _archives(document, database):
    """HQ's release of ``document`` served over ``database``, and the two archives a worker installs of it:
    ``(served, {"hq": ..., "local": ...})``."""
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.observe.served import local_archive
    from proof.rules.conftest import published

    with (
        published(document, None) as app,
        formplayer_hq.serve(app.unit, document, app.app_id, database=database) as served,
    ):
        yield served, {"hq": observe.release_archive(served), "local": local_archive(document.local_ccz, app.app_id)}


def _restored(document):
    from proof.observe import casedata

    return casedata.database_of_restore((document.root / "restore.xml").read_bytes())


def _list(served, archive, label, command, searches, **device):
    """The first list the walk of ``command`` opens on a device that installed ``archive``."""
    from proof.android import observe
    from proof.observe.record import Blobs

    blobs = Blobs()
    found = observe.app(served, blobs, label=label, archive=archive, commands=[command], searches=searches, **device)
    answer = blobs.get_json(found["answer"])
    assert answer["install"] == "Installed", answer["install"]
    return _first_list(answer["walks"][command])


def _first_list(walk):
    raised = walk.get("raised") or {}
    assert "steps" in walk, f"the walk raised {raised.get('class')}: {raised.get('stack', '')[:3000]}"
    (first, *_) = [step["list"] for step in walk["steps"] if step["screen"] == LIST]
    return first


def _texts(view):
    """Every text a laid-out view shows, in the order its tree holds them."""
    found = [view["text"]] if view.get("text") else []
    for child in view.get("children", ()):
        found.extend(_texts(child))
    return found


def _searched(listed, term):
    """What a search for ``term`` found, with fuzzy search as installed, on and off."""
    return {setting: listed["searches"][setting][term] for setting in FUZZY}


def test_a_list_search_finds_a_hidden_columns_value_on_both_exports(android_documents, hq):
    document = android_documents["targeted-hidden-column"]
    with _archives(document, _restored(document)) as (served, archives):
        listed = {name: _list(served, archive, name, "m0-f0", ["Riverside"]) for name, archive in archives.items()}
    for name, held in listed.items():
        assert _searched(held, "Riverside") == {setting: ["Amina"] for setting in FUZZY}, name


def test_a_saved_choice_and_its_label_show_in_default_order_on_both_exports(android_documents, hq):
    document = android_documents["targeted-case-choice-values"]
    with _archives(document, _restored(document)) as (served, archives):
        for name, archive in archives.items():
            listed = _list(served, archive, name, "m0-f0", [])
            assert [_texts(row) for row in listed["rows"]] == [
                ["Ana", "West", "a", "River zone", "Priority", "Visit Ana"], ["Cy", "past", "past", "Unassigned", "Routine", "Visit Cy"], ["Bea", "East", "z", "Routine", "Visit Bea"],
            ], name


def test_reached_choice_columns_show_both_paths_in_each_android_language(android_documents, hq, android_walk_evidence):
    from proof.android import observe
    from proof.observe.record import Blobs

    document = android_documents["targeted-reached-choice-columns"]
    observations = {}
    with _archives(document, _restored(document)) as (served, archives):
        for label, archive in archives.items():
            blobs = Blobs()
            # Walking the worker's menu lets the Android harness choose each
            # language through its own picker. Command-only reads skip that.
            found = observe.app(served, blobs, label=label, archive=archive)
            answer = blobs.get_json(found["answer"])
            assert answer["install"] == "Installed", answer["install"]
            heard = {"en": [], "fr": []}
            for path, walk in answer["walks"].items():
                locale = "fr" if "@language:fr" in path else "en"
                for step in walk.get("steps", ()):
                    listed = step.get("list") or {}
                    # Passing through a list records the selected case. The
                    # walk that ends there owns the rows the worker saw.
                    if step["screen"] != LIST or "rows" not in listed:
                        continue
                    rows = [_texts(row) for row in listed["rows"]]
                    if rows not in heard[locale]:
                        heard[locale].append(rows)
            observations[label] = heard
    android_walk_evidence(observations)
    expected = {
        "en": [[["Ada", "East bank", "West bank", "Hello!"], ["Bea", "Hello!"]]],
        "fr": [[["Ada", "East bank", "West bank", "Bonjour!"], ["Bea", "Bonjour!"]]],
    }
    assert observations == {"hq": expected, "local": expected}


def test_android_shows_signed_relative_dates_on_both_exports(android_documents, hq):
    document = android_documents["targeted-relative-case-dates"]
    with _archives(document, _restored(document)) as (served, archives):
        for name, archive in archives.items():
            listed = _list(served, archive, name, "m0-f0", [])
            assert [_texts(row) for row in listed["rows"]] == [["Ana", "1", "-4", "**Bring** the card"], ["Bea", "0", "0", "*"], ["Cy", "*"]], name


def test_named_calculation_orders_without_adding_a_display_column(android_documents, hq):
    document = android_documents["targeted-independent-case-order"]
    with _archives(document, _restored(document)) as (served, archives):
        for label, archive in archives.items():
            held = _list(served, archive, label, "m0-f0", [])
            assert [_texts(row) for row in held["rows"]] == [["Caro"], ["Zuri"], ["Asha"], ["Beno"]], label
            assert held[f"{LIST}.getSortOptionsList"] == ["2 (^) Name", "1 (^) Appointment number"], label
            assert [(result["option"], result["rows"]) for result in held["sorted"]] == [
                ("2 (^) Name", ["Asha", "Beno", "Caro", "Zuri"]),
                ("1 (^) Appointment number", ["Caro", "Zuri", "Asha", "Beno"]),
            ], label


def test_android_applies_case_list_positions_before_its_display_order(android_documents, hq):
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.rules.conftest import published

    document = android_documents["targeted-independent-case-order"]
    database = _restored(document)
    held = {}
    with published(document, None) as app:
        for label, clause, custom_sort in (
            ("all", "true()", True),
            ("second", "2", True),
            ("second-without-calculated-sort", "2", False),
            ("fraction", "0.3 div 0.1", True),
            ("branch", "if(case_name = 'Asha', true(), 2)", True),
        ):
            def change(source):
                short = source["modules"][0]["case_details"]["short"]
                short["filter"] = clause
                if not custom_sort:
                    short["sort_elements"] = []

            with formplayer_hq.serve(app.unit, document, app.app_id, database=database, change=change) as served:
                listed = _list(served, observe.release_archive(served), f"case-position-{label}", "m0-f0", [])
                held[label] = [text for row in listed["rows"] for text in _texts(row)]
    assert held["all"] == ["Caro", "Zuri", "Asha", "Beno"], held
    assert len(held["second"]) == 1 and set(held["second"]).issubset(held["all"]), held
    assert held["second-without-calculated-sort"] == held["fraction"] == held["second"], held
    assert set(held["branch"]) == {"Asha", *held["second"]}, held


def test_android_draws_a_random_filter_for_each_case(android_documents, hq, android_evidence):
    """A list filter of ``random() > 0.5`` keeps the cases whose own draw passes: Android loads the list
    (``EntitySelectActivity.loadEntities``, on each ``refreshView``) by expanding the nodeset with the filter as its
    predicate (``EntityLoaderHelper.kt::loadEntities``, ``expandReferenceList``), so Core tests each case, and
    ``XPathRandomFunc`` draws a fresh value each time it is evaluated (``rootExpressionTypeIsCacheable`` is false).
    One draw for the whole list keeps all four cases or none. The reader seeds Core's random source from the
    session it starts (``Peer.java::seed``), so every install of this walk draws the same values, and the cases
    the list keeps are the same on every run."""
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.rules.conftest import published

    document = android_documents["targeted-independent-case-order"]
    every = {"Caro", "Zuri", "Asha", "Beno"}

    def change(source):
        source["modules"][0]["case_details"]["short"]["filter"] = "random() > 0.5"

    with (
        published(document, None) as app,
        formplayer_hq.serve(app.unit, document, app.app_id, database=_restored(document), change=change) as served,
    ):
        listed = _list(served, observe.release_archive(served), "random-filter", "m0-f0", [])
    kept = sorted(text for row in listed["rows"] for text in _texts(row)[:1])
    android_evidence("kept", kept)
    assert set(kept) <= every and 0 < len(kept) < len(every), kept


def test_android_tests_each_case_with_a_fresh_uuid(android_documents, hq, android_evidence):
    """A list filter of ``string-length(uuid()) > 0`` keeps every case: Android expands the nodeset with the filter as
    its predicate (``EntityLoaderHelper.kt::loadEntities``, ``expandReferenceList``), so Core tests each case, and
    ``XPathUuidFunc`` names a new identifier each time it is evaluated, never blank."""
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.rules.conftest import published

    document = android_documents["targeted-independent-case-order"]
    every = {"Caro", "Zuri", "Asha", "Beno"}

    def change(source):
        source["modules"][0]["case_details"]["short"]["filter"] = "string-length(uuid()) > 0"

    with (
        published(document, None) as app,
        formplayer_hq.serve(app.unit, document, app.app_id, database=_restored(document), change=change) as served,
    ):
        listed = _list(served, observe.release_archive(served), "uuid-filter", "m0-f0", [])
    kept = sorted(text for row in listed["rows"] for text in _texts(row)[:1])
    android_evidence("kept", kept)
    assert set(kept) == every, kept


@pytest.mark.parametrize("wait", ["5", "-1"], ids=["pause", "negative-wait"])
def test_android_waits_for_each_case_and_lists_by_the_value_sleep_gives(android_documents, hq, android_evidence, wait):
    """A list filter of ``sleep(ms, test)`` and a calculated sort of ``sleep(ms, value)`` list the cases the test
    keeps in the order of the value: Android expands the nodeset with the filter as its predicate
    (``EntityLoaderHelper.kt::loadEntities``, ``expandReferenceList``) and works out each case's sort value once
    (``NodeEntityFactory.getEntity``), and ``XPathSleepFunc.evalBody`` waits, then returns its second argument as it
    evaluated. A filter that keeps every case but Zuri and a sort by the case's name going down list Caro, Beno,
    Asha. A negative wait throws (``Thread.sleep``'s IllegalArgumentException) as the filter tests the first case,
    in the list's loading task (``EntityLoaderTask.doInBackground``), which nothing catches: the app crashes, which
    the reader reports as its own stop with the device's stack."""
    from proof.android import observe
    from proof.android.client import AndroidReaderError
    from proof.formplayer import hq as formplayer_hq
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents["targeted-independent-case-order"]

    def change(source):
        short = source["modules"][0]["case_details"]["short"]
        short["filter"] = f"sleep({wait}, case_name != 'Zuri')"
        short["sort_elements"] = [{
            "field": "", "type": "plain", "direction": "descending", "blanks": "first",
            "display": {"en": ""}, "sort_calculation": f"sleep({wait}, case_name)", "doc_type": "SortElement",
        }]

    with (
        published(document, None) as app,
        formplayer_hq.serve(app.unit, document, app.app_id, database=_restored(document), change=change) as served,
    ):
        blobs = Blobs()
        try:
            found = observe.app(
                served, blobs, label=f"sleep-list-{wait}", archive=observe.release_archive(served),
                commands=["m0-f0"], searches=[],
            )
            answer, stopped = blobs.get_json(found["answer"]), None
        except AndroidReaderError as error:
            answer, stopped = None, str(error)
    if wait == "-1":
        android_evidence("sleep-list", {"wait": wait, "stopped": (stopped or "")[-5000:]})
        assert stopped is not None, answer
        assert "IllegalArgumentException: timeout value is negative" in stopped, stopped[-5000:]
        assert "XPathSleepFunc.evalBody" in stopped and "EntityLoaderHelper.loadEntities" in stopped, stopped[-5000:]
        return
    assert answer is not None and answer["install"] == "Installed", stopped
    walk = answer["walks"]["m0-f0"]
    lists = [step["list"] for step in walk.get("steps", []) if step["screen"] == LIST]
    listed = [_texts(row)[0] for row in lists[0]["rows"] if _texts(row)] if lists else None
    android_evidence("sleep-list", {"wait": wait, "listed": listed})
    assert listed == ["Caro", "Beno", "Asha"], (listed, walk.get("raised"))


def test_android_orders_a_list_by_a_fresh_random_draw_on_each_load(android_documents, hq, android_evidence):
    """A calculated sort of ``random()`` orders the list by a draw for each case: Android loads the list
    (``EntityLoaderHelper.kt::loadEntities``), works out each case's sort value once (``NodeEntityFactory.getEntity``)
    and sorts by it (``EntitySorter``), and ``XPathRandomFunc`` draws a fresh value each time it is evaluated. The
    reader seeds Core's random source from the session it starts (``Peer.java::seed``), so each install draws the
    same values in the same order: the list ordered by the same draws going down is the list going up, reversed.
    One draw for the whole list would tie every case and give the same tie order both ways."""
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.rules.conftest import published

    document = android_documents["targeted-independent-case-order"]
    every = ["Asha", "Beno", "Caro", "Zuri"]

    def ordered(direction):
        def change(source):
            source["modules"][0]["case_details"]["short"]["sort_elements"] = [{
                "field": "", "type": "plain", "direction": direction, "blanks": "first",
                "display": {"en": ""}, "sort_calculation": "random()", "doc_type": "SortElement",
            }]

        return change

    orders = {}
    with published(document, None) as app:
        for direction in ("ascending", "descending"):
            with formplayer_hq.serve(
                app.unit, document, app.app_id, database=_restored(document), change=ordered(direction),
            ) as served:
                listed = _list(served, observe.release_archive(served), f"random-order-{direction}", "m0-f0", [])
            orders[direction] = [_texts(row)[0] for row in listed["rows"] if _texts(row)]
    android_evidence("orders", orders)
    assert all(sorted(order) == every for order in orders.values()), orders
    assert orders["descending"] == list(reversed(orders["ascending"])), orders
    assert orders["descending"] != orders["ascending"], orders


@pytest.mark.parametrize(("fix", "names"), [
    (None, ["Asha", "Zuri", "Beno"]),
    ([0, 0, 0, 5], ["Zuri", "Asha", "Beno"]),
    ([0, 0.002, 0, 5], ["Asha", "Zuri", "Beno"]),
], ids=["no-fix", "west", "east"])
def test_android_orders_clinics_from_the_workers_current_position(android_documents, hq, fix, names):
    document = android_documents["targeted-nearest-clinics"]
    with _archives(document, _restored(document)) as (served, archives):
        for label, archive in archives.items():
            held = _list(served, archive, label, "m0-f0", [], fix=fix, location_granted=True)
            distances = {} if fix is None else (
                {"Asha": "0.1 km", "Zuri": "0.4 km"} if fix[1] == 0 else {"Asha": "0.1 km", "Zuri": "0.2 km"}
            )
            assert [_texts(row) for row in held["rows"]] == [
                [name, distances[name]] if name in distances else [name] for name in names
            ], label


def test_list_first_waits_for_search_on_android_with_either_default_results_preference(
    android_documents, hq, android_walk_evidence
):
    """Both exported apps open each list-first menu on the worker's own cases and send HQ no search until the
    worker presses Search on the query screen, whether the menu asks HQ for default results or not."""
    from proof.android import observe
    from proof.formplayer.hq import SEARCHES
    from proof.observe import casedata
    from proof.observe.record import Blobs

    document = android_documents["targeted-search-workflow-android"]
    database = casedata.document_case_database(document)
    patients = sorted(case.name for case in database.cases if case.case_type == "patient")
    assert patients, "The document's case database holds no patient, so no list could show the worker's own cases."
    observed = {}
    with _archives(document, database) as (served, archives):
        for label, archive in archives.items():
            blobs = Blobs()
            result = observe.app(served, blobs, label=label, archive=archive)
            observed[label] = {"answer": blobs.get_json(result["answer"]), "hq": blobs.get_json(result["hq"])}
    android_walk_evidence(observed)
    for label, held in observed.items():
        walks = held["answer"]["walks"]
        exchanges = held["hq"]
        searched = {}
        for index, exchange in enumerate(exchanges):
            if exchange["url_name"] in SEARCHES:
                searched.setdefault(exchange["walk"], []).append(index)
        # A walk that goes on past a Search (to a case it found, a form of it) presses Search again on its way, in
        # a fork of its own. No other walk sends one: not the walks to the lists, nor a sign-in at the base.
        presses = tuple(f"{menu}/@action:0" for menu in ("m0", "m1"))
        assert all(walk in presses or walk.startswith(tuple(f"{press}/" for press in presses)) for walk in searched), (
            label, searched,
        )
        assert all(press in searched for press in presses), (label, searched)
        # Where each press of Search falls among the requests HQ answered the device (Queries.java, pressCounted):
        # the worker's, and each of the reader's own presses on a screen opened for a probe of it before
        # (``withAnswer``, ``typed``). Every search of a walk is placed between the counts just before and just
        # after one press of that walk, exactly one a press, so a search sent as a screen opened, outside any
        # press, is told from the ones the presses sent.
        for walk, indices in searched.items():
            queries = [step["query"] for step in walks[walk]["steps"] if step["screen"] == "QueryRequestActivity"]
            assert queries, (label, walk, indices)
            presses_of_walk = [
                pressed
                for query in queries
                for pressed in (query, query.get("withAnswer"), query.get("typed"))
                if pressed is not None and "hqAnsweredBeforePress" in pressed
            ]
            assert len(presses_of_walk) >= len(queries), (label, walk, queries)
            windows = [(pressed["hqAnsweredBeforePress"], pressed["hqAnsweredAfterPress"]) for pressed in presses_of_walk]
            assert all(0 <= before <= after <= len(exchanges) for before, after in windows), (label, walk, windows)
            outside = [index for index in indices if not any(before <= index < after for before, after in windows)]
            assert outside == [], (label, walk, windows, indices)
            per_press = [len([index for index in indices if before <= index < after]) for before, after in windows]
            assert per_press == [1] * len(windows), (label, walk, windows, indices)
            # HQ's answer reached the screen, which handed its result back as a search that found cases does.
            assert all(query["finishing"] and query["resultCode"] == RESULT_OK for query in queries), (label, walk)
        for menu in ("m0", "m1"):
            browse = walks[menu]["steps"]
            assert browse[-1]["screen"] == LIST, (label, menu, browse)
            assert all(step["screen"] != "QueryRequestActivity" for step in browse), (label, menu, browse)
            # The list the menu opens on is the device's own cases, and HQ saw no search on the way to it.
            shown = sorted(_texts(row)[0] for row in browse[-1]["list"]["rows"])
            assert shown == patients, (label, menu, shown)
            assert menu not in searched, (label, menu, searched.get(menu))
            pressed = f"{menu}/@action:0"
            [query] = [step["query"] for step in walks[pressed]["steps"] if step["screen"] == "QueryRequestActivity"]
            assert query["finishingBeforePress"] is False, (label, menu, query)
            assert query["opened"] and "patient_name" in query["prompts"], (label, menu, query)
            # The worker's own press sent exactly one of the walk's searches.
            before, after = query["hqAnsweredBeforePress"], query["hqAnsweredAfterPress"]
            assert len([index for index in searched[pressed] if before <= index < after]) == 1, (
                label, menu, before, after, searched[pressed],
            )


# The first rule's values, set by hand so its order is the reverse of the names'.
RANKS = {"targeted-amina-visit": "zulu", "targeted-baraka-visit": "mike", "targeted-chausiku-visit": "alpha"}
PLACED = [["Chausiku", "Lakeside"], ["Baraka", "Hilltop"], ["Amina", "Riverside"]]


def test_checkbox_search_sends_each_checked_value_on_both_archives(android_documents, hq):
    from proof.android import observe
    from proof.observe.record import Blobs

    from proof.observe import casedata

    document = android_documents["prompt-checkboxes"]
    # A prompt document is generated, so it holds no restore of its own: its cases are its document's.
    database = casedata.document_case_database(document)
    database = replace(
        database, user_data=(*((k, v) for k, v in database.user_data if k != "region_group"), ("region_group", "A"))
    )
    command = "search_command.m0"
    with _archives(document, database) as (served, archives):
        for label, archive in archives.items():
            blobs = Blobs()
            result = observe.app(served, blobs, label=label, archive=archive, commands=[command])
            answer = blobs.get_json(result["answer"])
            assert answer["install"] == "Installed", label
            walk = answer["walks"][command]
            [query] = [step["query"] for step in walk["steps"] if "typed" in step.get("query", {})]
            assert query["items"]["regions"] == ["East", "North & coast"], (label, query)
            assert query["RemoteQuerySessionManager.getRawQueryParams"]["regions"] == ["north"]
            typed = query["typed"]
            assert typed["given"]["regions"] == "East"
            assert typed["RemoteQuerySessionManager.getRawQueryParams"]["regions"] == ["east", "north"]


@pytest.mark.parametrize(("document_id","period","screen_text"), [
    ("prompt-periods","__range__2024-01-01__2024-12-31","2024-01-01 to 2024-12-31"),
    ("prompt-period-fallback","awaiting dates","awaiting dates"),
    ("prompt-period-spellings","2024-01-02__2024-02-12__2024-05-21","2024-01-02__2024-02-12__2024-05-21"),
])
def test_installed_app_sends_fixed_starting_dates_on_both_archives(android_documents, hq, document_id, period, screen_text):
    from proof.android import observe
    from proof.observe.record import Blobs

    from proof.observe import casedata

    document = android_documents[document_id]
    command = "search_command.m0"
    with _archives(document, casedata.document_case_database(document)) as (served, archives):
        for label, archive in archives.items():
            blobs = Blobs()
            result = observe.app(served, blobs, label=label, archive=archive, commands=[command])
            answer = blobs.get_json(result["answer"])
            assert answer["install"] == "Installed", (label, answer)
            [opened] = [step["query"] for step in answer["walks"][command]["steps"]
                        if "RemoteQuerySessionManager.getRawQueryParams" in step.get("query", {})]
            params = opened["RemoteQuerySessionManager.getRawQueryParams"]
            assert params["period"] == [period], (label, opened)
            assert opened["pickerText"]["period"] == screen_text, (label, opened)
            assert set(opened["prompts"]) >= {"period", "visit_date"}, (label, opened)


def _ranked(database):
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


def test_a_tiles_hidden_order_rules_order_the_rows_and_are_searched(android_documents, hq):
    document = android_documents["targeted-tile-hidden-order"]
    with _archives(document, _ranked(_restored(document))) as (served, archives):
        listed = {name: _list(served, archive, name, "m0-f0", ["zulu"]) for name, archive in archives.items()}
    for name, held in listed.items():
        # The first rule orders the rows, and each row lays out its two placed cells and no other.
        assert [_texts(row) for row in held["rows"]] == PLACED, name
        # The Sort menu offers the placed columns alone: the carriers have no header.
        assert held[f"{LIST}.getSortOptionsList"] == ["Name", "Village"], name
        # Only the first hidden column holds zulu, and the search finds Amina's row alone.
        assert _searched(held, "zulu") == {setting: ["Amina"] for setting in FUZZY}, name


def _gravities(view, texts):
    """Each of ``texts`` a laid-out view shows, by its text view's gravity (``Views.java::gravity``)."""
    found = {view["text"]: view["gravity"]} if view.get("text") in texts else {}
    for child in view.get("children", ()):
        found.update(_gravities(child, texts))
    return found


def test_a_tile_cell_takes_only_middle_vertical_alignment(android_documents, hq):
    """The visit list's tile draws Amina's name at the top, her village in the middle and her status ``open``,
    whose cell asked for the bottom, at the top too, on both exports."""
    document = android_documents["targeted-preview-android-renders"]
    cells = {"Amina", "Riverside", "open"}
    with _archives(document, _restored(document)) as (served, archives):
        listed = {name: _list(served, archive, name, "m1-f0", []) for name, archive in archives.items()}
    for name, held in listed.items():
        (row,) = held["rows"]
        gravities = _gravities(row, cells)
        assert set(gravities) == cells, (name, row)
        assert {text: gravity.split("|")[1] for text, gravity in gravities.items()} == {
            "Amina": "top",
            "Riverside": "center_vertical",
            "open": "top",
        }, (name, gravities)


def test_android_map_uses_locations_shapes_and_colors_from_both_installed_archives(android_documents, hq):
    document = android_documents["targeted-case-map"]
    with _archives(document, _restored(document)) as (served, archives):
        for name, archive in archives.items():
            listed = _list(served, archive, name, "m0-f0", [])
            cases = {item["label"]: item for item in listed["caseMap"]}
            assert cases["Ana"] == {
                "label": "Ana", "invalid": False, "location": [12, 24],
                "boundary": [[12, 24], [15, 24], [15, 20], [12, 24]],
                "boundaryColor": 0x80CBA018 - (1 << 32), "points": [[12, 24], [14, 22]],
                "pointColors": [0xFFAA2211 - (1 << 32), -16776961],
            }, name
            assert cases["Bea"] == {
                "label": "Bea", "invalid": True, "location": [28, 44],
                "boundary": [], "points": [[28, 44], [30, 46]],
            }, name


def test_named_tile_uses_the_rendered_location_on_each_android_archive(android_documents, hq, android_evidence):
    from proof.observe.visit_layout_data import named_heading_visits

    with _archives(android_documents["tile-named-headings"], named_heading_visits()) as (served, archives):
        for name, archive in archives.items():
            listed = _list(served, archive, name, "m0-f0", [])
            android_evidence(f"named-tile-{name}", listed)
            text = _texts(listed["rows"][0])
            assert "Village\u2005West" in text, (name, text)
            assert any("Site" in cell and "Open" in cell for cell in text), (name, text)
            assert any(cell.startswith("Due") for cell in text), (name, text)
            assert "Location\u20051.25 2.75" in text, (name, text)
            assert "12 24 15 24 15 20" in text, (name, text)
            assert "Points\u200512 24 14 22" in text, (name, text)
            # EntityMapUtils reads the whole location. Even the bare
            # boundary has a hyphenated format Android does not recognize.
            cases = {item["label"]: item for item in listed["caseMap"]}
            assert set(cases) == {"Amina", "Baraka"}, (name, cases)
            for item in cases.values():
                assert item["invalid"] and "location" not in item, (name, item)
                assert item["boundary"] == item["points"] == [], (name, item)


def test_installed_detail_tabs_read_each_nodeset_in_the_selected_case_context():
    from proof.android.selfcheck import DetailSelfCheck
    from proof.observe import services

    # The pinned Android repository supplies this archive. Its two tabs read
    # all of the chosen case's open children and just the first one.
    name = "test_a_detail_tab_that_lists_a_row_a_node_shows_a_row_for_each_node"
    DetailSelfCheck(name).check_detail_nodeset(services.android())


@pytest.mark.parametrize("scenario", ["detail-tabs", "detail-layout", "named-layout"])
def test_details_and_named_results_on_each_android_archive(android_documents, hq, scenario):
    from proof.observe.visit_layout_data import visits

    document = android_documents[f"tile-{scenario}"]
    with _archives(document, visits()) as (served, archives):
        for name, archive in archives.items():
            selected = _list(served, archive, name, "m0-f0", [])
            if scenario == "named-layout":
                text = _texts(selected["rows"][0])
                assert "Amina" in text and "Village\u2005West" in text, (name, text)
                assert "Visit part 7\u2005Amina 7" in text, (name, text)
                continue
            detail = selected["detail"]["tabs"]
            values = [[s for field in tab["fields"] for s in field["texts"]] for tab in detail]
            if scenario == "detail-tabs":
                assert [tab["title"] for tab in detail] == ["Visit", "Follow-up"], (name, detail)
                assert "Amina" in values[0] and "West" in values[0]
                assert "Monday" not in values[0] and "Monday" in values[1]
            else:
                # The Android long-detail adapter lays out ordinary labeled
                # fields even though the same long detail has Web Apps grid positions.
                assert len(detail) == 1
                assert all(label in values[0] for label in ["Name", "Amina", "Village", "West", "Last visit", "Monday"])


@pytest.mark.parametrize(
    ("scenario", "values", "expanded"),
    [("persistent-line", ["West"], None), ("persistent-inline", ["Amina", "West", "Monday"], "Village"),
     ("persistent-external", ["Monday"], "Previous visit")],
)
def test_selected_case_context_in_android_form_entry(android_documents, hq, scenario, values, expanded):
    from proof.android import observe
    from proof.observe.record import Blobs
    from proof.observe.visit_layout_data import visits

    with _archives(android_documents[f"tile-{scenario}"], visits()) as (served, archives):
        for name, archive in archives.items():
            blobs = Blobs()
            found = observe.app(served, blobs, label=name, archive=archive, commands=["m0-f0"], views=True)
            walk = blobs.get_json(found["answer"])["walks"]["m0-f0"]
            # Every screen of the form's entry the walk reads carries the context above it, the same on each.
            tiles = [step["form"]["caseContext"] for step in walk["steps"] if "caseContext" in step.get("form", {})]
            assert tiles, (name, walk["steps"])
            for tile in tiles:
                assert tile["values"] == values, (name, tile)
                assert tile["expands"] is bool(expanded)
                if expanded:
                    assert expanded in tile["detail"] and "Monday" in tile["detail"], (name, tile)



def _visible_query_buttons(view):
    if view.get("visibility") in {"gone", "invisible"}:
        return
    if view["class"].endswith("Button"):
        yield view
    for child in view.get("children", ()):
        yield from _visible_query_buttons(child)


def test_search_on_clear_keeps_androids_search_button_without_adding_a_clear_action(
    android_documents, hq, android_walk_evidence
):
    """Install each export. Search on the Android menu opens its query, with its sole visible Search button."""
    from proof.android import observe
    from proof.observe import casedata
    from proof.observe.record import Blobs

    document = android_documents["targeted-search-workflow"]
    # Recent patients enables search-on-clear. Nearby patients keeps it off.
    menus = (("m1", "area"), ("m2", "patient_name"))
    observed = {}
    with _archives(document, casedata.document_case_database(document)) as (served, archives):
        for label, archive in archives.items():
            blobs = Blobs()
            result = observe.app(served, blobs, label=label, archive=archive, views=True)
            walked = blobs.get_json(result["answer"])["walks"]
            observed[label] = {
                menu: {
                    "landing": walked[menu]["steps"][-1]["screen"],
                    "query": next(
                        (step["query"] for step in walked[f"{menu}/@action:0"]["steps"]
                         if step["screen"] == "QueryRequestActivity"),
                        None,
                    ),
                }
                for menu, _ in menus
            }
    android_walk_evidence(observed)
    for label, held in observed.items():
        for menu, prompt in menus:
            assert held[menu]["landing"] == LIST, (label, menu)
            query = held[menu]["query"]
            assert query is not None and query["opened"] and prompt in query["prompts"], (label, menu, query)
            buttons = list(_visible_query_buttons(query["controls"]))
            assert query["submitButton"]["text"].strip() and buttons == [query["submitButton"]], (label, menu, buttons)


def _step_summary(step):
    """One step of a walk, as a failure names it: its screen, the session's command and datum, and what it chose."""
    session = step.get("session") or {}
    listing = step.get("list") or {}
    detail = listing.get("detail") if isinstance(listing, dict) else None
    return (
        step.get("screen"),
        session.get("command"),
        session.get("datum"),
        step.get("chose") or (listing.get("chose") if isinstance(listing, dict) else None),
        bool(detail),
    )


def _sent_summary(instance):
    """A sent form, as a failure names it: its root and the case ids its blocks change."""
    from lxml import etree

    root = etree.fromstring(instance, etree.XMLParser(resolve_entities=False, no_network=True))
    blocks = root.iter("{http://commcarehq.org/case/transaction/v2}case")
    return (etree.QName(root).localname, root.get("name"), sorted(block.get("case_id") or "" for block in blocks))


def test_standalone_advanced_list_includes_cases_the_forms_two_choices_exclude(android_documents, hq):
    from lxml import etree

    from proof.android import observe
    from proof.android.navigation import nav
    from proof.observe import casedata
    from proof.observe.record import Blobs

    doc = android_documents["targeted-independent-form-choices"]
    database = casedata.document_case_database(doc)
    ordinary = [record for record in database.cases if record.case_type == "person"]
    only = replace(ordinary[0], case_id="proof-standalone-list", name="Standalone list only")
    # An owned claim restores its host onto the device even though another
    # worker owns it. Both form choices apply their list's owner exclusion.
    excluded = replace(ordinary[0], case_id="proof-excluded-person", name="Restored contact",
                       owner_id="proof-excluded-person-owner")
    claim = replace(ordinary[0], case_id="proof-contact-claim", name="Contact claim",
                    case_type="commcare-case-claim", properties=(),
                    indices=(("host", "person", excluded.case_id, "extension"),))
    database = replace(database, cases=(*database.cases, only, excluded, claim))
    own = ["m0", "m0-case-list"]
    first = ["m0", "m0-f0"]
    second = [*first, "@case:" + ordinary[0].case_id]
    completed = [*second, "@case:" + ordinary[1].case_id]
    with _archives(doc, database) as (served, archives):
        for name, archive in archives.items():
            blobs = Blobs()
            sent = []
            answer = nav(served, blobs, label="independent-choices-" + name, archive=archive,
                         paths=[own, first, second, completed], sent=sent)
            navs = blobs.get_json(answer["answer"])["navs"]

            def last_list(path):
                walk = navs["path:" + "/".join(path)]
                assert "raised" not in walk, walk
                last = walk["steps"][-1]
                assert last["screen"] == LIST, (name, path, last)
                return set(last["list"]["order"])

            expected = {record.case_id for record in ordinary}
            # The forms' choices read the list's filter, which leaves out a case of the list-only name (the
            # document's own cases hold one); the standalone list item reads none.
            chosen = {record.case_id for record in ordinary if record.name != only.name}
            assert last_list(own) == expected | {only.case_id, excluded.case_id}, name
            assert last_list(first) == chosen, name
            assert last_list(second) == chosen, name
            # Only the walk that completes the form sends it. A walk goes on past a form to where its
            # after-submit leads (Screens.follow, up to MAX_FORMS forms), here back to the second list, which it
            # answers with its own case, so it sends that one form each time it completes it.
            summaries = [_sent_summary(one) for one in sent]
            if not sent or any(one != summaries[0] for one in summaries):
                print(json.dumps({
                    "archive": name,
                    "sent": summaries,
                    "walks": {
                        "/".join(path): [_step_summary(step) for step in navs["path:" + "/".join(path)]["steps"]]
                        for path in (own, first, second, completed)
                    },
                }, indent=1))
            assert sent and all(one == summaries[0] for one in summaries), (name, len(sent))
            instance = sent[0]
            submitted = etree.fromstring(instance, etree.XMLParser(resolve_entities=False, no_network=True))
            assert [submitted.findtext("{*}" + node) for node in ("earlier_value", "first_record", "starting_record")] == [
                "Before", ordinary[0].name, ordinary[1].name
            ], name
            blocks = [block for block in submitted.iter("{http://commcarehq.org/case/transaction/v2}case")]
            assert {block.get("case_id") for block in blocks} >= {ordinary[0].case_id, ordinary[1].case_id}, name

            resumed = []
            again = observe.app(served, blobs, label="resume-independent-choices-" + name, archive=archive,
                                commands=[], questions={"/data/note": ["After resuming"]},
                                save_incomplete="m0-f0", reopen=True, sent=resumed)
            reopened = blobs.get_json(again["answer"])["savedIncomplete"]["reopened"]
            assert reopened["screen"] == "FormEntryActivity", reopened
            assert reopened["form"]["saved"]["finishing"] is True, reopened
            (instance,) = resumed
            submission = etree.fromstring(instance, etree.XMLParser(resolve_entities=False, no_network=True))
            names = {case.case_id: case.name for case in ordinary}
            chosen_ids = {block.get("case_id") for block in submission.iter("{http://commcarehq.org/case/transaction/v2}case")}
            # The incomplete-form driver picks the first available record in each list.
            (chosen,) = chosen_ids
            assert [submission.findtext("{*}" + node) for node in ("earlier_value", "first_record", "starting_record")] == [
                "Before", names[chosen], names[chosen]
            ], name


def test_three_commands_open_the_same_shared_visit_with_their_own_lists(android_documents, hq):
    from proof.android.navigation import nav
    from proof.observe.casedata import document_case_database
    from proof.observe.record import Blobs

    doc = android_documents["targeted-shared-visit-entries"]
    database = document_case_database(doc)
    people = [row.case_id for row in database.cases if row.case_type == "person"]
    assert len(people) >= 3, people
    choices = [
        ("m0-f0", [people[1], people[0]]),
        ("m0-f1", [people[1], people[2], people[0]]),
        ("m0-f2", [people[2]]),
    ]
    paths = [["m0", command, *["@case:" + person for person in picked]] for command, picked in choices]
    with _archives(doc, database) as (served, archives):
        for name, archive in archives.items():
            blobs = Blobs()
            result = nav(served, blobs, label="shared-visits-" + name, archive=archive, paths=paths)
            navs = blobs.get_json(result["answer"])["navs"]
            for (command, picked), path in zip(choices, paths, strict=True):
                walk = navs["path:" + "/".join(path)]
                assert "raised" not in walk, walk
                steps = walk["steps"]
                # The lists the walk chose at on its way to the form: a walk goes on past a form to where its
                # after-submit leads (Screens.follow), which is that form's last list again.
                entered = next(
                    (index for index, step in enumerate(steps) if step["screen"] == "FormEntryActivity"), len(steps)
                )
                on_the_way = [step for step in steps[:entered] if step["screen"] == LIST]
                if len(on_the_way) != len(picked):
                    print(json.dumps({"archive": name, "path": path, "steps": [_step_summary(s) for s in steps]}, indent=1))
                assert len(on_the_way) == len(picked), (path, len(steps))
                opened = next(step for step in steps if step["screen"] == "FormEntryActivity")
                assert opened["session"]["command"] == command, (path, opened)
                form = opened["form"]
                assert form["loaded"] is True and form["formTitle"] == "Visit", (path, form)
                # A navigation path walks the loaded form through save, where the reader records any alert.
                saved = form["saved"]
                assert saved["finishing"] is True and saved["alert"] is None, (path, saved)


def test_android_displays_the_web_apps_icon_as_a_path_without_submitting(android_documents, hq):
    """Inspect the Android rendering of the HQ archive even though Nova offers this action only in Web Apps."""
    from proof.android import observe
    from proof.formplayer.hq import serve
    from proof.rules.conftest import published

    document = android_documents["targeted-case-list-icon-action"]
    with published(document, None) as project:
        with serve(project.unit, document, project.app_id, database=_restored(document)) as served:
            path = served.doc["modules"][0]["case_details"]["short"]["columns"][1]["enum"][0]["value"]["en"]
            assert path.startswith("jr://file/"), path
            listed = _list(served, observe.release_archive(served), "web-list-icon-on-android", "m0-f0", [])
            assert [_texts(row)[:2] for row in listed["rows"]] == [["First visit", path], ["Second visit", path]]
            assert not served.hq.submissions
def test_android_keeps_named_search_results_without_prompt_answers(android_documents, hq, android_walk_evidence):
    """An HQ release exposes named results on Android, and Android leaves both prompt instances absent."""
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.observe import casedata
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents["search-named-parent"]
    # The form reads Search answers and declares Web Apps. Nova's Android
    # download correctly refuses it. HQ's release lets us witness the device
    # limit directly with the same search frame and the same XForm.
    assert document.local_ccz is None
    database = casedata.document_case_database(document)
    parent = next(record for record in database.cases if record.case_type == "parent_case")
    child = next(record for record in database.cases if record.case_type == "patient")
    parent = replace(parent, name="North")
    child = replace(child, properties=(("first_name", "West"),),
                    indices=(("parent", parent.case_type, parent.case_id, "child"),))
    database = replace(database, cases=(parent, child))
    family, member = "results:FamilyLookup", "results:MemberLookup"
    prompts = {family: {"first_name": "North"}, member: {"first_name": "West"}}
    with (
        published(document, None) as app,
        formplayer_hq.serve(app.unit, document, app.app_id, database=database) as served,
    ):
        blobs = Blobs()
        result = observe.app(served, blobs, label="hq", archive=observe.release_archive(served),
                             commands=["m0-f0"], search_answers=prompts)
        answer = blobs.get_json(result["answer"])
        assert answer["install"] == "Installed", answer
        android_walk_evidence({"walk": answer["walks"]["m0-f0"], "queries": answer["completedSearches"]})
        assert answer["completedSearches"] == [
            {
                "query": query,
                "submitted": prompts[query],
                "sources": {family: True, member: query == member, f"search-input:{family}": False,
                            f"search-input:{member}": False},
            }
            for query in (family, member)
        ], answer["walks"]


def test_grouped_search_uses_plain_ordered_fields_on_android(android_documents, hq, android_walk_evidence):
    from proof.android import observe
    from proof.observe import casedata
    from proof.observe.record import Blobs

    document = android_documents["search-remote-grouped-prompts"]
    command = "search_command.m0"
    observations = {}
    with _archives(document, casedata.document_case_database(document)) as (served, archives):
        for label, archive in archives.items():
            blobs = Blobs()
            result = observe.app(served, blobs, label=label, archive=archive, commands=[command], views=True)
            answer = blobs.get_json(result["answer"])
            assert answer["install"] == "Installed", label
            query = next(step["query"] for step in answer["walks"][command]["steps"] if "query" in step)
            assert query["opened"], (label, query)
            observations[label] = {
                "prompts": list(query["prompts"]),
                "display": _texts(query["controls"]),
            }

    android_walk_evidence(observations)
    for platform in observations.values():
        assert set(platform["prompts"]) == {"first_name", "case_name"}
        field_labels = [text for text in platform["display"] if text in {"Name", "Record name"}]
        assert field_labels == ["Name", "Record name"]
        assert "Personal details" not in platform["display"]
        assert "Case details" not in platform["display"]


ANDROID_HEADING_SHAPES = {
    "heading-name-with-equals": lambda rows: rows[0].update(name="ward=older"),
    "heading-name-with-trailing-space": lambda rows: rows[0].update(name="ward "),
    "heading-name-with-control-character": lambda rows: rows[0].update(name="ward\u0001"),
    "heading-name-blank": lambda rows: rows[0].update(name=""),
    "heading-label-number": lambda rows: rows[0].update(label={"en": 5}),
    "heading-label-list": lambda rows: rows[0].update(label={"en": ["Ward"]}),
    "field-key-with-line-break": lambda rows: rows[1].update(group_key="ward\nolder"),
    "field-key-with-carriage-return": lambda rows: rows[1].update(group_key="ward\rolder"),
}


def _rekey_heading(rows, key):
    old = rows[0]["group_key"]
    rows[0].update(name=key, group_key=key)
    for row in rows[1:]:
        if row.get("group_key") == old and not row.get("is_group"):
            row["group_key"] = key


ANDROID_HEADING_SHAPES["heading-key-and-name-with-equals"] = lambda rows: _rekey_heading(rows, "ward=older")
ANDROID_HEADING_SHAPES["heading-key-and-name-with-trailing-space"] = lambda rows: _rekey_heading(rows, "ward ")


@pytest.mark.parametrize("layout", [
    "field-under-a-different-heading", "group-key-with-no-heading", "heading-name-differs", "headings-only",
    *ANDROID_HEADING_SHAPES,
])
def test_android_reads_search_prompts_with_saved_heading_keys(android_documents, hq, android_walk_evidence, layout):
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents["search-remote-grouped-prompts"]
    command = "search_command.m0"
    with published(document, None) as app:
        unit, app_id = app.unit, app.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        config = operations.held_app(unit, app_id).get_module(0).search_config
        rows = [row.to_json() for row in config.properties]
        if layout == "field-under-a-different-heading":
            rows[1]["group_key"] = rows[2]["group_key"]
        elif layout == "group-key-with-no-heading":
            rows[1]["group_key"] = "older_unlabeled_group"
        elif layout == "heading-name-differs":
            rows[0]["name"] = "label_key_only"
        elif layout in ANDROID_HEADING_SHAPES:
            ANDROID_HEADING_SHAPES[layout](rows)
        else:
            rows = [row for row in rows if row.get("is_group")]
        ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)
        with formplayer_hq.serve(unit, document, app_id, database=casedata.document_case_database(document)) as served:
            blobs = Blobs()
            probe = observe.app(served, blobs, label=layout, archive=observe.release_archive(served), commands=[command], views=True)
            answer = blobs.get_json(probe["answer"])
            assert answer["install"] == "Installed", answer
            walk = answer["walks"][command]
            android_walk_evidence({"layout": layout, "walk": walk})
            query = next((step["query"] for step in walk["steps"] if "query" in step), None)
            if layout == "headings-only":
                assert query is None or not query["prompts"], walk
            else:
                assert query and query["opened"], walk
                assert set(query["prompts"]) == {"first_name", "case_name"}, query
                fields = [text for text in _texts(query["controls"]) if text in {"Name", "Record name"}]
                assert fields == ["Name", "Record name"], query


@pytest.mark.parametrize("layout", [
    "group-key-with-no-heading", "heading-name-differs", "group-key-with-equals", "group-key-with-trailing-space",
])
def test_published_android_search_keeps_the_saved_keys_when_web_apps_cannot_open_it(
    android_documents, hq, editor_driver, android_walk_evidence, layout,
):
    from corehq import privileges

    from proof.android import observe
    from proof.editors import pages
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents["search-remote-grouped-prompts"]
    command = "search_command.m0"
    with published(document, None) as app:
        unit, app_id = app.unit, app.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        module = operations.held_app(unit, app_id).get_module(0)
        identities = (module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
        rows = [row.to_json() for row in module.search_config.properties]
        if layout != "group-key-with-no-heading":
            rows[0]["name"] = "label_key_only"
            opaque_key = {"group-key-with-equals": "older=ward", "group-key-with-trailing-space": "older ward "}.get(layout)
            if opaque_key is not None:
                rows[0]["group_key"] = rows[1]["group_key"] = opaque_key
        else:
            rows[1]["group_key"] = "older_unlabeled_group"
        ops.set_json(author, app_id, "/modules/0/search_config/properties", rows)

        def reopen():
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, identities[0], unit=unit)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            menu = operations.held_app(unit, app_id).get_module(0)
            assert (menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) == identities
            assert [(row.name, row.group_key) for row in menu.search_config.properties] == [(row["name"], row["group_key"]) for row in rows]
            return menu

        def worker(stage, words):
            with formplayer_hq.serve(unit, document, app_id, database=casedata.document_case_database(document)) as served:
                blobs = Blobs()
                probe = observe.app(served, blobs, label=stage, archive=observe.release_archive(served), commands=[command], views=True)
                answer = blobs.get_json(probe["answer"])
                assert answer["install"] == "Installed", answer
                walk = answer["walks"][command]
                query = next(step["query"] for step in walk["steps"] if "query" in step)
                assert query["opened"] and set(query["prompts"]) == {"first_name", "case_name"}, query
                assert [text for text in _texts(query["controls"]) if text in {"Name", "Name in Nova", "Record name"}] == words
                android_walk_evidence({"layout": layout, "stage": stage, "walk": walk, "identities": identities})

        reopen()
        worker("before", ["Name", "Record name"])
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("android-search-saved-group:api-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                inputs = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
                inputs["declaration"] = {"runsOnlyOn": "android", "splitDatetime": False}
                (result,) = retain.run_bundle([{
                    "id": f"android-search-saved-group-{layout}-{stage}", "mode": "first-read", "input": inputs,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                raw = result["held"][0]["found"]
                return {key: value for key, value in raw.items() if key != "fieldParent"}, result

            imported, _ = read("source")
            menu = imported["moduleOrder"][0]
            config = imported["modules"][menu]["caseListConfig"]
            field = next(field for field in config["searchInputs"] if field["name"] == "first_name")
            if layout != "group-key-with-no-heading":
                heading = config["searchInputGroups"][0]
                assert heading["savedLabelKey"] == rows[0]["name"] and heading["savedGroupKey"] == rows[0]["group_key"]
            else:
                assert field["savedGroupKey"] == rows[1]["group_key"]
            content = {key: value for key, value in field.items() if key != "uuid"}
            content["label"] = "Name in Nova"
            _, edited = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{"kind": "updateSearchInput", "moduleUuid": menu, "uuid": field["uuid"], "searchInput": content}],
            })
            payload = edited["application"]
            with author.step("android-search-saved-group:publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
            assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
            reopen()
            worker("published", ["Name in Nova", "Record name"])
            reread, _ = read("published")
            changed = next(one for one in reread["modules"][menu]["caseListConfig"]["searchInputs"] if one["uuid"] == field["uuid"])
            assert changed["label"] == "Name in Nova"


@pytest.mark.parametrize("name", ['worker "zone"', "worker's zone"], ids=["double-quote", "apostrophe"])
def test_android_uses_a_single_quoted_xpath_reference_for_a_search_answer(android_documents, hq, android_walk_evidence, name):
    from proof.android import observe
    from proof.formplayer import hq as formplayer_hq
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents["search-remote-grouped-prompts"]
    command = "search_command.m0"
    with published(document, None) as app:
        unit, app_id = app.unit, app.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        ops.set_json(author, app_id, "/modules/0/search_config/properties", [
            {"doc_type": "CaseSearchProperty", "name": name, "label": {"en": "Zone"}, "exclude": True},
        ])
        with formplayer_hq.serve(unit, document, app_id, database=casedata.document_case_database(document)) as served:
            blobs = Blobs()
            probe = observe.app(served, blobs, label="search-key-quotes", archive=observe.release_archive(served), commands=[command], views=True)
            answer = blobs.get_json(probe["answer"])
            assert answer["install"] == "Installed", answer
            walk = answer["walks"][command]
            android_walk_evidence({"key": name, "walk": walk})
            if "'" in name:
                assert not any("query" in step for step in walk.get("steps", [])), walk
                raised = walk["raised"]
                assert raised["class"] == "java.lang.NullPointerException", raised
                assert 'Cannot invoke "Object.getClass()"' in raised["message"], raised
            else:
                query = next(step["query"] for step in walk["steps"] if "query" in step)
                assert query["opened"] and list(query["prompts"]) == [name], query


@pytest.mark.parametrize("expression", [".", "current()"], ids=["self", "original-context"])
def test_android_sends_search_answers_without_evaluating_the_saved_check(
    android_documents, hq, android_walk_evidence, editor_driver, expression,
):
    from corehq import privileges

    from proof.android import observe
    from proof.editors import pages
    from proof.formplayer import hq as formplayer_hq
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.author import READER
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata
    from proof.observe.record import Blobs
    from proof.rules.conftest import published

    document = android_documents["search-remote-grouped-prompts"]
    command = "search_command.m0"
    test = f"string-length({expression}) < {len(observe.QUERY_ANSWER)}"
    with published(document, None) as app:
        unit, app_id = app.unit, app.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        module = operations.held_app(unit, app_id).get_module(0)
        identities = (module.unique_id, [(form.unique_id, form.xmlns) for form in module.forms])
        ops.set_json(author, app_id, "/modules/0/search_config/properties", [{
            "doc_type": "CaseSearchProperty", "name": "case_name", "label": {"en": "Client name"},
            "validations": [{
                "doc_type": "Assertion", "test": test, "text": {"en": "The answer is too long"},
            }],
        }])

        def reopen(label):
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, identities[0], unit=unit)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
            menu = operations.held_app(unit, app_id).get_module(0)
            assert (menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) == identities
            [prompt] = menu.search_config.properties
            assert prompt.label["en"] == label
            assert prompt.validations[0].test == test

        def worker(stage, label):
            with formplayer_hq.serve(unit, document, app_id, database=casedata.document_case_database(document)) as served:
                blobs = Blobs()
                probe = observe.app(served, blobs, label=stage, archive=observe.release_archive(served), commands=[command], views=True)
                answer = blobs.get_json(probe["answer"])
                assert answer["install"] == "Installed", answer
                walk = answer["walks"][command]
                [query] = [step["query"] for step in walk["steps"] if "query" in step]
                assert label in _texts(query["controls"]), query
                typed = query["withAnswer"]
                assert typed["answer"] == observe.QUERY_ANSWER
                assert typed["RemoteQuerySessionManager.getErrors"] == {}, walk
                assert typed["RemoteQuerySessionManager.getRawQueryParams"]["case_name"] == [observe.QUERY_ANSWER], walk
                return {"stage": stage, "walk": walk, "exchanges": blobs.get_json(probe["hq"])}

        reopen("Client name")
        before = worker("source", "Client name")
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("android-search-validation-context:api-reader"):
                credential = operations.seed_api_user(unit, READER, mobile_access=True)

            def read(stage, **options):
                answers = retain.app_reads(author, app_id, credential)
                project_data, media = retain.project_data_reads(author, app_id, credential)
                inputs = retain.reading_input(answers, project_data, media, registry.base("hq-search"), claims="full")
                inputs["declaration"] = {"runsOnlyOn": "android", "splitDatetime": False}
                (result,) = retain.run_bundle([{
                    "id": f"android-search-validation-context-{stage}", "mode": "first-read", "input": inputs,
                    "holds": [{"key": "app", "pointer": "", "value": None}], **options,
                }])
                assert result["kind"] == "read", result.get("findings")
                return result["held"][0]["found"], result

            imported, _ = read("source")
            menu = imported["moduleOrder"][0]
            [field] = imported["modules"][menu]["caseListConfig"]["searchInputs"]
            content = {key: value for key, value in field.items() if key != "uuid"}
            content["label"] = "Name in Nova"
            _, edited = read("nova-edit", emitApplication={
                "appId": app_id, "domain": unit.domain,
                "mutations": [{"kind": "updateSearchInput", "moduleUuid": menu, "uuid": field["uuid"], "searchInput": content}],
            })
            payload = edited["application"]
            with author.step("android-search-validation-context:publish"):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(payload, payload["name"], app_id))
            assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded

            reopen("Name in Nova")
            after = worker("published", "Name in Nova")
            reread, _ = read("published")
            [changed] = reread["modules"][menu]["caseListConfig"]["searchInputs"]
            assert changed["uuid"] == field["uuid"] and changed["label"] == "Name in Nova"
            assert changed["validation"] == field["validation"]
        android_walk_evidence({"expression": expression, "before": before, "after": after, "identities": identities})


@pytest.mark.parametrize("variant_name", [
    "address-picker-with-stored-default",
    "address-picker-with-a-calculated-default",
    "address-picker-with-a-session-derived-default",
    "address-picker-with-a-worker-id-default",
    "address-picker-with-a-device-id-default",
    "address-picker-with-an-app-version-default",
])
def test_saved_address_default_stays_out_of_an_installed_android_search(
    android_documents, hq, android_walk_evidence, variant_name
):
    from urllib.parse import parse_qs, urlsplit

    from proof.android import observe
    from proof.matrix.registry import load_variants
    from proof.observe import services
    from proof.observe.record import Blobs
    from proof.observe.search_address import (
        address_default_database,
        built_address_default,
        enable_address_search,
        save_address_default,
    )
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-search"]
    variant = next(row for row in load_variants() if row.id == f"hq-search/{variant_name}")
    expected_default = variant.change["value"]["default_value"]
    command = "search_command.m0"
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        save_address_default(project, variant.change)
        with project.released(services.formplayer(), database=address_default_database(document)) as release:
            archive = observe.release_archive(release)
            built = built_address_default(archive, expected_default)
            blobs = Blobs()
            record = observe.app(
                release, blobs, label=variant_name, archive=archive,
                commands=[command], views=True, search_answers={built["storage"]: {"client_name": "Amina"}},
            )
            answer = blobs.get_json(record["answer"])
            exchanges = blobs.get_json(record["hq"])
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    walk = answer["walks"][command]
    android_walk_evidence({"built": built, "walk": walk, "exchanges": exchanges})
    (query,) = [step["query"] for step in walk["steps"] if "query" in step]
    params = query["RemoteQuerySessionManager.getRawQueryParams"]
    searches = [
        {"status": exchange["status"], "params": parse_qs(urlsplit(exchange["url"]).query)}
        for exchange in exchanges if "/phone/search/" in exchange["url"]
    ]

    android_walk_evidence({"built": built, "query": query, "searches": searches, "completed": answer["completedSearches"]})
    assert "client_name" in query["prompts"] and "village" not in query["prompts"]
    assert "Village" not in _texts(query["controls"])
    name_filter = "case_name = 'Amina'"
    assert name_filter in params["_xpath_query"] and "village" not in params, params
    assert answer["completedSearches"] == [{
        "query": built["storage"], "sources": {"results": True, "search-input:results": False},
        "submitted": {"client_name": "Amina"},
    }]
    assert all("village" not in search["params"] and "Old address" not in str(search["params"]) for search in searches), searches
    submitted = [search for search in searches if name_filter in search["params"].get("_xpath_query", [])]
    assert len(submitted) == 1 and submitted[0]["status"] == 200, searches


@pytest.mark.parametrize(("pairs", "widget", "expected", "isolated"), [
    ((("0", "Plain"), ("1", "Upper valley")), "select1", "0", False),
    ((("shared", "Plain"), ("shared", "Upper valley")), "select1", None, False),
    ((("shared", "Plain"), ("shared", "Upper valley")), "select", "omitted", False),
    ((("shared", "Plain"), ("shared", "Upper valley")), "checkbox", "shared", False),
    ((("shared", "Plain"), ("shared", "Upper valley")), "select1", None, True),
    ((("shared", "Plain"), ("shared", "Upper valley")), "checkbox", "shared", True),
], ids=["positional", "single-duplicate", "multiple-duplicate", "checkbox-duplicate", "isolated-single", "isolated-checkbox"])
def test_installed_address_receiver_offers_the_saved_values_for_manual_choice(
    android_documents, editor_driver, hq, android_walk_evidence, pairs, widget, expected, isolated,
):
    from proof.editors import pages
    from proof.android import observe
    from proof.observe import casedata, services
    from proof.observe.record import Blobs
    from proof.matrix.search_address_publication import saved_receiver_source
    from proof.observe.search_address import enable_address_search, save_search_prompts, set_district_choices
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-search"]
    def add_address(app):
        fields = app["modules"][0]["search_config"]["properties"]
        fields.insert(0, {"name": "home", "doc_type": "CaseSearchProperty", "label": {"en": "Find an address"},
                          "appearance": "address", "exclude": True})
        district = next(f for f in fields if f["name"] == "district")
        district.update(input_=widget, receiver_expression="home-region")
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        if isolated:
            from proof.hq import operations
            with project.unit.operation("isolated-search", widget.encode()), project.unit.app_save():
                app = operations.held_app(project.unit, project.app_id)
                for module in list(app.modules[1:])[::-1]:
                    app.delete_module(module.unique_id)
                search = app.modules[0].search_config
                search.properties = [field for field in search.properties if field.name == "district"]
                search.default_properties = []
                app.save()
        set_district_choices(project, pairs)
        menu = save_search_prompts(project, add_address)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
        with saved_receiver_source(project) as (_, _, source):
            assert source["source"]["status"] == 200 and source["projectData"]["fixtureRows"]["districts"]["status"] == 200
        with project.released(services.formplayer(), database=casedata.document_case_database(document)) as served:
            blobs = Blobs()
            command = "search_command.m0"
            record = observe.app(served, blobs, label="manual-address-choice", archive=observe.release_archive(served),
                                 commands=[command], views=True,
                                 checkbox_sequence=[0, 1, 0] if widget == "checkbox" else None)
            answer = blobs.get_json(record["answer"])
            assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
            walk = answer["walks"][command]
            android_walk_evidence({"walk": walk, "requests": blobs.get_json(record["hq"]), "source": source})
            if expected is None:
                stack = (walk.get("raised") or {}).get("stack", "")
                assert "InvalidPromptValueException" in stack and "Can't set multiple values to Spinner" in stack, walk
                assert "QueryRequestUiController.setSpinnerData" in stack, stack
                return
            assert "steps" in walk, walk
            (query,) = [s["query"] for s in walk["steps"] if "typed" in s.get("query", {})]
            assert "home" not in query["prompts"]
            if expected == "omitted":
                assert "district" not in query["prompts"] and "district" not in query["typed"]["RemoteQuerySessionManager.getRawQueryParams"], query
                return
            assert [label for label in query["items"]["district"] if label in {"Plain", "Upper valley"}] == ["Plain", "Upper valley"]
            if widget == "checkbox":
                steps = query["typed"]["checkboxSequence"]
                assert [s["checked"] for s in steps] == [["Plain"], ["Plain", "Upper valley"], ["Upper valley"]], steps
                assert [s["sent"]["district"] for s in steps] == [["shared"], ["shared", "shared"], ["shared"]], steps
            if widget == "select1":
                assert query["typed"]["given"]["district"] == "Plain"
            assert query["typed"]["RemoteQuerySessionManager.getRawQueryParams"]["district"] == [expected]


@pytest.mark.parametrize(("widget", "translation_label", "hidden"), [
    ("select1", False, False), ("select1", True, False), ("checkbox", True, False),
    ("select1", True, True),
], ids=["text-label", "spinner-translation-label", "checkbox-translation-label", "hidden-in-web-apps"])
def test_android_picker_reads_calculated_search_choices(
    hq, android_documents, android_walk_evidence, editor_driver, widget, translation_label, hidden,
):
    from proof.android import observe
    from proof.editors import pages
    from proof.observe import casedata, services
    from proof.observe.record import Blobs
    from proof.observe.search_address import enable_address_search, save_search_prompts, set_district_choices
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-search"]
    def configure_search(source):
        prompt = next(row for row in source["modules"][0]["search_config"]["properties"]
                      if row["name"] == "district")
        prompt["input_"] = widget
        if hidden:
            prompt["hidden"] = True
        prompt["itemset"].update(
            nodeset="instance('item-list:districts')/districts_list/*",
            label="jr:itext(name)" if translation_label else "name",
            value="id", sort="name",
        )

    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        set_district_choices(project, [("d1", "Upper valley"), ("d2", "Plain")])
        menu = save_search_prompts(project, configure_search)
        saved = pages.fresh_section_save(editor_driver, project.unit, pages.CASE_SEARCH, project.app_id, menu)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        with project.released(services.formplayer(), database=casedata.document_case_database(document)) as served:
            blobs = Blobs()
            command = "search_command.m0"
            record = observe.app(served, blobs, label="calculated-picker", archive=observe.release_archive(served),
                                 commands=[command], views=True)
            answer = blobs.get_json(record["answer"])
            assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
            walk = answer["walks"][command]
            android_walk_evidence({"walk": walk, "requests": blobs.get_json(record["hq"])})
            if translation_label:
                stack = (walk.get("raised") or {}).get("stack", "")
                control = "ArrayAdapter" if widget == "select1" else "buildCheckbox"
                assert "NullPointerException" in stack and control in stack, walk
            else:
                [query] = [step["query"] for step in walk["steps"] if "typed" in step.get("query", {})]
                assert [label for label in query["items"]["district"] if label in {"Plain", "Upper valley"}] == ["Plain", "Upper valley"]
                assert query["typed"]["RemoteQuerySessionManager.getRawQueryParams"]["district"] == ["d2"]


@pytest.mark.parametrize("prompt", ["village", "dob", "district"])
def test_android_does_not_supply_the_prompt_to_a_wrapped_results_column(
    android_documents, hq, android_walk_evidence, prompt,
):
    from io import BytesIO
    from zipfile import ZipFile

    from lxml import etree

    from proof.android import observe
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata, services
    from proof.observe.record import Blobs
    from proof.observe.search_address import enable_address_search
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-search"]
    variant = next(
        row for row in registry.load_variants()
        if row.id == "hq-search/search-input-wrapped-in-the-results-detail"
    )
    source = variant.change["value"].replace("@name = 'village'", f"@name = '{prompt}'")
    seed = casedata.document_case_database(document)
    client = next(case for case in seed.cases if case.case_type == "client")
    client = replace(client, name="Wrapped answer witness", properties=(
        ("village", "north"), ("last_visit", "2025-01-01"),
        ("dob", "2020-01-01"), ("district", "d1"),
    ))
    database = replace(seed, cases=(client,))
    command = "search_command.m0"
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        ops.set_json(author, project.app_id, variant.change["pointer"], source)
        if prompt == "district":
            properties = operations.held_app(project.unit, project.app_id).modules[0].search_config.properties
            position, = [i for i, field in enumerate(properties) if field.name == prompt]
            ops.set_json(author, project.app_id, f"/modules/0/search_config/properties/{position}/default_value", "'d1'")
        with project.released(services.formplayer(), database=database) as release:
            archive = observe.release_archive(release)
            with ZipFile(BytesIO(archive)) as emitted:
                suite = etree.fromstring(emitted.read("suite.xml"))
            storage, = suite.xpath(f".//remote-request[command/@id='{command}']//query/@storage-instance")
            assert source in suite.xpath(
                ".//field/template/text/xpath/variable[@name='calculated_property']/xpath/@function"
            )
            typed = {"client_name": "Wrapped answer witness"}
            if prompt == "village":
                typed[prompt] = "north"
            blobs = Blobs()
            record = observe.app(
                release, blobs, label="wrapped-results-answer", archive=archive,
                commands=[command], views=True, search_answers={storage: typed},
            )
            answer = blobs.get_json(record["answer"])
    observation = {"completed": answer.get("completedSearches"), "walk": answer.get("walks", {}).get(command)}
    android_walk_evidence(observation)
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    if prompt in {"dob", "district"}:
        [search] = [step["query"] for step in answer["walks"][command]["steps"] if "query" in step]
        if prompt == "dob":
            assert prompt not in search["prompts"], search
        else:
            assert search["prompts"][prompt].endswith("Spinner"), search
    submitted = {**typed, **({"district": "d1"} if prompt == "district" else {})}
    assert answer["completedSearches"] == [{
        "query": storage,
        "sources": {storage: True, f"search-input:{storage}": False},
        "submitted": submitted,
    }], observation


def test_android_sorted_inline_answer_survives_both_publishes(
    android_documents, hq, editor_driver, android_evidence,
):
    from proof.android import observe
    from proof.matrix import inline_search_order as inline
    from proof.matrix.search_order_calculations import returned_cases
    from proof.observe import services
    from proof.observe.record import Blobs
    from proof.observe.search_address import enable_address_search
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-search"]
    database = inline.database(document)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        for stage, header in inline.stages(project, editor_driver, android_evidence):
            with project.released(services.formplayer(), database=database, label=stage) as release:
                archive = observe.release_archive(release)
                command = inline.check_suite(archive, stage)
                for village in ("safe", "10"):
                    label = f"inline-{stage}-{village}"
                    blobs = Blobs()
                    fixtures = []
                    submitted = {"village": village}
                    record = observe.app(
                        release, blobs, label=label, archive=archive, commands=[command], views=True,
                        search_answers={inline.STORAGE: submitted}, search_fixtures=fixtures,
                    )
                    answer = blobs.get_json(record["answer"])
                    searches = returned_cases(fixtures)
                    android_evidence(label, {"answer": answer, "searches": searches})
                    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
                    *probes, request = searches
                    assert all(not probe["returned"] for probe in probes), probes
                    inline.check_hits(request, village)
                    assert answer["completedSearches"] == [{
                        "query": inline.STORAGE, "submitted": submitted,
                        "sources": {inline.STORAGE: True, "search-input:results:inline": False},
                    }]
                    walk = answer["walks"][command]
                    assert not walk.get("raised"), walk
                    step = next(step for step in walk["steps"] if step["screen"] == LIST)
                    if village == "safe":
                        listing = step["list"]
                        assert listing and not listing["alert"] and listing["order"] == ["ada-safe"], step
                        assert _texts(listing["header"][0]) == ["Name", header, inline.SAVED, inline.VILLAGE, inline.BACKUP]
                        assert [_texts(row) for row in listing["rows"]] == [["Ada", "2", "Ada", "safe", "2"]]
                    else:
                        # The guard counts rows of the same unloaded instance as the original expression.
                        assert step["list"] is None and step["alert"]["title"] == "List failed to load", step
                        message = step["alert"]["msg"]
                        assert "instance(search-input:results:inline)" in message and "has not been loaded" in message
                        assert not any(step.get("form", {}).get("loaded") for step in walk["steps"]), walk


@pytest.mark.parametrize("inline, held, prompt_read", [
    (False, True, None), (False, True, "unguarded"), (False, True, "row-only"),
    (True, True, None), (True, False, None),
    (True, True, "guarded"), (True, True, "reached"), (True, True, "short-column"),
    (True, True, "guarded-short-column"), (True, True, "guarded-long-column"),
    (True, True, "conditional-short-column"), (True, True, "sorted-inline"), (True, True, "sorted-string"),
], ids=["standalone", "standalone-unguarded", "standalone-row-only", "inline-held", "inline-unheld",
        "inline-form-guards-prompt", "inline-form-needs-prompt",
        "inline-short-column-needs-prompt", "inline-short-column-guards-prompt", "inline-long-column-guards-prompt",
        "inline-short-column-sometimes-needs-prompt", "sorted-inline-sometimes-needs-prompt",
        "sorted-inline-guard-added-inside-string"])
def test_android_result_columns_read_the_returned_cases_without_search_answers(
    android_documents, hq, editor_driver, android_walk_evidence, inline, held, prompt_read,
):
    from corehq import privileges

    from proof.android import observe
    from proof.editors import pages
    from proof.formplayer.hq import SEARCHES
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix.authoring import Authoring
    from proof.matrix import ops, registry, retain
    from proof.observe import casedata, services
    from proof.observe.record import Blobs
    from proof.observe.search_address import enable_address_search
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-search"]
    seed = casedata.document_case_database(document)
    template = next(case for case in seed.cases if case.case_type == "client")
    database = replace(seed, cases=(
        replace(template, case_id="roster-alpha", name="Alpha clinic",
                owner_id=template.owner_id if held else "android-search-away-owner",
                properties=tuple({**dict(template.properties), "client_name": "Alpha clinic"}.items())),
        replace(template, case_id="roster-beta", name="Beta clinic",
                properties=tuple({**dict(template.properties), "client_name": "Beta clinic"}.items())),
    ))
    storage = "results:inline" if inline else "results"
    roster = f"instance('{storage}')/results/case"
    count = f"concat('Roster ', count({roster}[true()]), ' for ', count({roster}))"
    own_result = f"concat('Picked ', {roster}[@case_id = current()/@case_id]/case_name)"

    def with_local(formula):
        return f"if(count(current()/../../results) > 0, {formula}, concat('Local ', case_name))"

    unguarded = prompt_read == "unguarded"
    row_only = prompt_read == "row-only"
    sorted_inline = prompt_read in ("sorted-inline", "sorted-string")
    if row_only:
        # Keep the roster guard and both ordinary alternatives. Only the
        # reference to the separate Search's returned cases goes away.
        count = "concat('Selected ', case_name)"
        own_result = "concat('Picked ', case_name)"
    own = own_result if unguarded else with_local(own_result)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        author = Authoring(project.unit, {}, document.id, editor_driver, operation=project.unit.operation)
        app = operations.held_app(project.unit, project.app_id)
        # Keep this installed app focused on the two result routes. The full
        # HQ Search corpus separately exercises Web-only prompts and menus.
        app.modules = app.modules[:1]
        menu = app.modules[0]
        app.cloudcare_enabled = False
        menu.search_config.properties = [
            prompt for prompt in menu.search_config.properties if prompt.name == "client_name"
        ]
        menu.search_config.properties[0].exclude = False
        menu.search_config.default_properties = []
        menu.search_config.inline_search = inline
        if inline:
            menu.case_details.short.instance_name = "casedb"
            menu.case_details.long.instance_name = "casedb"
        else:
            assert menu.search_config.auto_launch
            menu.case_details.short.filter = None
        app.save()
        if prompt_read in ("guarded", "reached"):
            from lxml import etree
            def prompt_relevance(root, _form):
                model, = root.xpath("//*[local-name()='model']")
                etree.SubElement(model, f"{{{etree.QName(model).namespace}}}instance", {
                    "id": "search-input:results:inline", "src": "jr://instance/search-input/results:inline",
                })
                etree.SubElement(model, f"{{{etree.QName(model).namespace}}}instance", {
                    "id": "results:inline", "src": "jr://instance/remote/results:inline",
                })
                prompt = "instance('search-input:results:inline')/input/field[@name = 'client_name']"
                if prompt_read == "guarded":
                    expressions = (f"if(count({roster}[true()]) > 0, true(), {prompt} = 'Alpha clinic')",
                                   f"if(count({roster}[true()]) > 0, false(), {prompt} = 'Alpha clinic')")
                else:
                    expressions = (f"count({prompt}) = 0", f"{prompt} = 'Alpha clinic'")
                for field, expression in zip(("visit_note", "note_again"), expressions):
                    bind, = model.xpath("./*[local-name()='bind' and @nodeset=$ref]", ref=f"/data/{field}")
                    bind.set("relevant", expression)
            ops.set_form_source(author, project.app_id, 0, 1, prompt_relevance, what="branch on the Search answer in the form")
            ops.builder_save(author, project.app_id, 0, 1)
        prompt_column = "instance('search-input:results:inline')/input/field[@name = 'client_name']"
        short = prompt_column if prompt_read == "short-column" else count
        if sorted_inline:
            from proof.matrix.bases.case_lists import _sort
            # A sorted calculation uses the ordinary expression slot, but its rows
            # still come from the inline query, without a submitted prompt instance.
            fields = "instance('search-input:results:inline')/input/field"
            guarded = f"if(count({fields}) > 0, {prompt_column}, '')"
            value = f"string({prompt_column})" if prompt_read == "sorted-string" else guarded
            short = f"if(case_name = 'Alpha clinic', 2, {value})"
            ops.set_json(author, project.app_id, "/modules/0/case_details/short/sort_elements", [
                _sort("_cc_calculated_0", "plain", "descending", "first", display={"en": ""}),
            ])
        if not inline and not unguarded:
            short = with_local(short)
        if prompt_read in ("guarded-short-column", "guarded-long-column", "conditional-short-column"):
            def guard_answer(value):
                predicate = "case_name = 'Alpha clinic'" if prompt_read == "conditional-short-column" else "true()"
                return (f"if(count(current()/../../results) > 0,"
                        f"if(count({roster}[{predicate}]) > 0, {value}, {prompt_column}),"
                        "concat('Local ', case_name))")
            if prompt_read != "guarded-long-column":
                short = guard_answer(short)
            else:
                own = guard_answer(own_result)
        for side, title, formula in [("short", "Returned matches", short), ("long", "Result record name", own)]:
            detail = getattr(menu.case_details, side)
            rows = [column.to_json() for column in detail.columns]
            rows[0].update(field=formula, useXpathExpression=True, header={"en": title})
            ops.set_json(author, project.app_id, f"/modules/0/case_details/{side}/columns", rows)
        sections = [(pages.CASE_DETAIL, project.module_id(0))]
        observations = {}

        def run_worker(release, stage, *, local=False, reaches_missing=False):
            from io import BytesIO
            from zipfile import ZipFile
            from lxml import etree
            archive = observe.release_archive(release)
            with ZipFile(BytesIO(archive)) as files:
                suite = etree.fromstring(files.read("suite.xml"))
            commands = suite.xpath(
                "//entry[session/query/@storage-instance=$storage]/command/@id", storage=storage,
            )
            if local:
                # Android can open Follow-up on local cases even with auto-launch enabled.
                command = "m0-f1"
                assert not suite.xpath("//entry[command/@id=$command]/session/query", command=command)
            elif inline:
                command = next(command for command in commands if command.startswith("m0-f"))
            else:
                command = "search_command.m0"
            blobs = Blobs()
            submitted = {"client_name": "Beta clinic" if reaches_missing else "Alpha clinic"} if inline and prompt_read else {}
            fixtures = [] if local else None
            record = observe.app(
                release, blobs, label=f"android-search-roster-{storage}-{stage}", archive=archive,
                commands=[command], search_answers={storage: submitted}, search_fixtures=fixtures, views=True,
            )
            answer = blobs.get_json(record["answer"])
            walk = answer.get("walks", {}).get(command)
            observations[stage] = {
                "walk": walk, "completed": answer.get("completedSearches"),
                "requests": blobs.get_json(record["hq"]),
            }
            android_walk_evidence(observations)
            assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
            if local:
                assert walk and not walk.get("raised"), walk
                assert not any(step["screen"] == "QueryRequestActivity" for step in walk["steps"]), walk
                assert not [req for req in observations[stage]["requests"] if req["url_name"] in SEARCHES]
                assert not fixtures and answer["completedSearches"] == [], observations[stage]
                first = next(step for step in walk["steps"] if step["screen"] == LIST)
                # Core also counts the local case database as the root in
                # current()/../../results. The saved guard selects the same
                # unavailable instance as the unguarded calculation.
                if row_only:
                    assert first["list"] and not first["list"]["alert"], first
                    assert any("Selected Alpha clinic" in _texts(row) for row in first["list"]["rows"]), first
                    return
                assert first["list"] is None and first["alert"]["title"] == "List failed to load", first
                message = first["alert"]["msg"]
                assert "instance(results)" in message and "has not been loaded" in message, first
                assert not any(item.get("form", {}).get("loaded") for item in walk["steps"]), walk
                return
            if prompt_read == "short-column" or reaches_missing:
                assert answer.get("completedSearches"), walk
                assert answer["completedSearches"][0]["sources"].get("search-input:results:inline") is False, walk
                alerts = [step["alert"] for step in walk["steps"] if "alert" in step]
                [alert] = alerts
                assert alert["title"] == "List failed to load", walk
                assert "instance(search-input:results:inline)" in alert["msg"] and "has not been loaded" in alert["msg"], walk
                assert not any(step.get("form", {}).get("loaded") for step in walk["steps"]), walk
                return
            if prompt_read == "reached":
                assert answer.get("completedSearches"), walk
                assert "search-input:results:inline" in str(walk), walk
                assert not any(step.get("form", {}).get("loaded") for step in walk["steps"]), walk
                return
            assert walk and not walk.get("raised"), walk
            lists = [step["list"] for step in walk["steps"] if "list" in step]
            roster_title = "2" if sorted_inline else f"Roster {1 if submitted else 2} for 1"
            if row_only:
                roster_title = "Selected Alpha clinic"
            assert any(roster_title in _texts(row) for listing in lists for row in listing["rows"]), lists
            assert any("Picked Alpha clinic" in str(listing.get("detail")) for listing in lists), lists
            heading = "Result record name" if stage == "source" else "Result record checked"
            assert any(heading in str(listing.get("detail")) for listing in lists), lists
            if inline:
                opened = [step["form"] for step in walk["steps"] if "form" in step]
                synced = [step for step in walk["steps"] if "post" in step]
                assert not synced, walk
                if held:
                    assert any(form["loaded"] for form in opened), walk
                    if prompt_read == "guarded":
                        questions = [question["reference"] for form in opened for screen in form["screens"]
                                     for question in screen.get("questions", [])]
                        assert "/data/visit_note[1]" in questions and "/data/note_again[1]" not in questions, walk
                else:
                    assert not opened, walk
                    assert walk["steps"][-1]["alert"]["title"] == "Session Refresh Required", walk
                    assert walk["steps"][-1]["session"]["command"] is None, walk

        with project.released(services.formplayer(), database=database, driver=editor_driver, saves=sections) as release:
            if not inline:
                run_worker(release, "source-local", local=True)
            run_worker(release, "source")
            if sorted_inline or prompt_read == "conditional-short-column":
                run_worker(release, "source-missing", reaches_missing=True)
        unit = project.unit
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("android-search-results-reader"):
                credential = operations.seed_api_user(unit, "android-search-results@example.invalid", mobile_access=True)
            answers = retain.app_reads(author, project.app_id, credential)
            data, media = retain.project_data_reads(author, project.app_id, credential)
        source = retain.reading_input(answers, data, media, registry.base(document.id), claims="full")
        source["declaration"] = {"runsOnlyOn": "android", "splitDatetime": False}
        request = {"id": "android-search-roster", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        from proof.editors.conftest import write_evidence
        case_scope = prompt_read or ("held" if held else "unheld")
        write_evidence(f"android-search-roster-{storage.replace(':', '-')}-{case_scope}-hq-source", source)
        [reading] = retain.run_bundle([request])
        if (not inline and not row_only) or prompt_read == "short-column":
            assert reading["kind"] == "declaration-not-offered", reading
            assert reading["offered"] == [{"runsOnlyOn": "web-apps", "splitDatetime": False}], reading
            return
        assert reading["kind"] == "read", reading.get("findings") or reading.get("offered")
        doc = reading["held"][0]["found"]
        module_uuid = doc["moduleOrder"][0]
        if sorted_inline:
            [ordered] = [item for item in doc["modules"][module_uuid]["caseListConfig"]["columns"]
                         if item["header"] == "Returned matches"]
            assert ordered["expression"]["kind"] == "if" and ordered["sort"]["priority"] == 0, ordered
            assert "searchResultCalculation" not in ordered, ordered
        [column] = [item for item in doc["modules"][module_uuid]["caseListConfig"]["columns"]
                    if item["header"] == "Result record name"]
        if row_only:
            assert "searchOnly" not in column["searchResultCalculation"]
            assert column["searchResultCalculation"]["expression"] != column["expression"]
        [edited] = retain.run_bundle([{**request, "emitApplication": {
            "appId": project.app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateColumn", "moduleUuid": module_uuid, "uuid": column["uuid"],
                "column": {**{key: column[key] for key in ("kind", "expression", "searchResultCalculation") if key in column},
                           "header": "Result record checked"},
            }],
        }}])
        application = edited["application"]
        if sorted_inline:
            field = "/menu/0/case_details/short/columns/0/field"
            changes = [change["id"] for change in edited["firstPublishPlaces"] if field in change["places"]]
            assert changes == (["empty-rows-guard"] if prompt_read == "sorted-string" else []), changes
            observations["changes"] = edited["firstPublishPlaces"]
            android_walk_evidence(observations)
        before = operations.held_app(unit, project.app_id)
        identities = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in before.modules]
        with author.step("publish-android-search-roster"):
            uploaded = operations.apply_upload(unit, nova_shaped_upload(application, application["name"], app_id=project.app_id))
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        after = operations.held_app(unit, project.app_id)
        if sorted_inline:
            from proof.observe.manifest import expression_tree
            saved = after.modules[0].case_details.short
            expected = short.replace(f"string({prompt_column})", f"string({guarded})")
            assert expression_tree(saved.columns[0].field) == expression_tree(expected), saved.columns[0].field
            assert saved.sort_elements[0].field == "_cc_calculated_0"
        assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms]) for menu in after.modules] == identities
        if prompt_read in ("guarded", "reached"):
            reopened = ops.builder_save(author, project.app_id, 0, 1)
            assert not reopened.question_errors(), reopened.question_errors()
            assert "search-input:results:inline" in reopened.stored_source
        with project.released(services.formplayer(), database=database, driver=editor_driver, saves=sections) as release:
            if not inline:
                run_worker(release, "nova-reopened-local", local=True)
            run_worker(release, "nova-reopened")
            if sorted_inline or prompt_read == "conditional-short-column":
                run_worker(release, "nova-reopened-missing", reaches_missing=True)


def test_an_hq_authored_empty_search_opens_registration_only_in_web_apps(
    android_documents, hq, editor_driver, android_walk_evidence,
):
    from corehq import privileges
    from corehq.form_processor.models import CommCareCase
    from lxml import etree

    from proof.android import observe
    from proof.editors import pages
    from proof.hq import operations, redis as hq_redis
    from proof.hq.conftest import nova_shaped_upload
    from proof.hq.seams import also_granted, api_rate_limits
    from proof.matrix import ops, registry, retain
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata, services
    from proof.observe.record import Blobs
    from proof.webapps import hq as webapps_hq
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = android_documents["hq-empty-search"]
    database = replace(casedata.document_case_database(document), cases=())
    with webapps_hq.authored_project(document, "A") as project:
        unit = project.unit
        author = Authoring(unit, {}, document.id, editor_driver, operation=unit.operation)
        edited_name = "Name to register"
        received_name = "Taylor check-in"
        sections = [(pages.MODULE_SETTINGS, project.module_id(0))]

        def walk(stage, label):
            with project.released(
                services.formplayer(), database=database, driver=editor_driver, saves=sections,
            ) as release:
                blobs, stored = Blobs(), []
                record = observe.app(
                    release, blobs, label=stage, archive=observe.release_archive(release),
                    delivered=True, stored=stored,
                    search_answers={"results:inline": {"patient_name": "Missing patient"}},
                    questions={"/data/case_name": [received_name]}, views=True,
                )
                answer = blobs.get_json(record["answer"])
                android_walk_evidence({stage: {"answer": answer, "stored": stored}})
                assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
                assert not answer["completedSearches"] and not stored, answer
                menu = answer["walks"]["m0"]["steps"]
                query, = [step["query"] for step in menu if "query" in step]
                assert query["toast"] == "Query response had no results", query
                assert not query["finishing"] and not query.get("errorText"), query
                assert "m0/@action:0" not in answer["walks"], answer

            with project.released(services.formplayer(), database=database) as release, release.run(stage):
                session = Session(release, editor_driver)
                run = session._run([
                    *steps.open_app(release.doc["name"]), *steps.choose("Patients"),
                    *steps.type_prompt(0, "Missing patient"), *steps.run_search(), steps.SCREEN,
                    *steps.click(steps.LIST_ACTION, "Register patient"), *steps.answer("0", received_name),
                    steps.SCREEN, *steps.submit_and_land(), steps.SCREEN,
                ], release.acting, deadline=180)
                assert not run.page_errors, run.page_errors
                searched, form, returned = run.screens
                assert label in str(form["form"]), form
                assert searched["list"]["rows"] == returned["list"]["rows"] == []
                submission, = session.hq.submissions
                case_id = etree.fromstring(submission.instance).xpath("string(//*[local-name()='case']/@case_id)")
                saved = CommCareCase.objects.get_case(case_id, unit.domain)
                assert (saved.type, saved.name) == ("patient", received_name)
                android_walk_evidence({f"{stage}-web-apps": {"form": form, "case": case_id}})

        walk("hq-source", "Name")
        original = operations.held_app(unit, project.app_id)
        identifiers = [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                       for menu in original.modules]
        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("read-empty-search"):
                credential = operations.seed_api_user(unit, "empty-search-android@example.invalid", mobile_access=True)
            captured = retain.app_reads(author, project.app_id, credential)
            data, media = retain.project_data_reads(author, project.app_id, credential)
        source = retain.reading_input(captured, data, media, registry.base(document.id), claims="full")
        source["declaration"] = {"runsOnlyOn": None, "splitDatetime": False}
        request = {"id": "android-empty-search", "mode": "first-read", "input": source,
                   "holds": [{"key": "app", "pointer": "", "value": None}]}
        [read] = retain.run_bundle([request])
        assert read["kind"] == "read", read.get("findings") or read.get("offered")
        [field] = [question for question in read["held"][0]["found"]["fields"].values()
                   if question["id"] == "case_name"]
        [edited] = retain.run_bundle([{**request, "emitApplication": {
            "appId": project.app_id, "domain": unit.domain, "mutations": [{
                "kind": "updateField", "uuid": field["uuid"], "targetKind": "text",
                "patch": {"label": {"parts": [{"kind": "text", "text": edited_name}]}},
            }],
        }}])
        assert edited["kind"] == "read", edited
        application = edited["application"]
        with author.step("publish-empty-search"):
            uploaded = operations.apply_upload(
                unit, nova_shaped_upload(application, application["name"], app_id=project.app_id),
            )
        assert uploaded.status == 200 and uploaded.response["success"], uploaded
        ops.builder_save(author, project.app_id, 1, 0)
        reopened = operations.held_app(unit, project.app_id)
        assert [(menu.unique_id, [(form.unique_id, form.xmlns) for form in menu.forms])
                for menu in reopened.modules] == identifiers
        walk("nova-reopened", edited_name)


def test_android_shows_a_linked_search_receiver_as_an_ordinary_field(android_documents, hq, android_walk_evidence):
    from proof.android import observe
    from proof.observe import casedata
    from proof.observe.record import Blobs

    document = android_documents["search-remote-address-picker"]
    command = "search_command.m0"
    observations = {}
    with _archives(document, casedata.document_case_database(document)) as (served, archives):
        for label, archive in archives.items():
            blobs = Blobs()
            result = observe.app(served, blobs, label=label, archive=archive, commands=[command], views=True)
            answer = blobs.get_json(result["answer"])
            assert answer["install"] == "Installed", label
            query = next(step["query"] for step in answer["walks"][command]["steps"] if "query" in step)
            assert query["opened"], (label, query)
            observations[label] = {"prompts": list(query["prompts"]), "display": _texts(query["controls"])}

    android_walk_evidence(observations)
    for observed in observations.values():
        assert observed["prompts"] == ["first_name"]
        assert "Name" in observed["display"] and "Find an address" not in observed["display"]


def test_android_reads_the_generated_label_of_a_search_field_hidden_in_web_apps(
    hq, editor_driver, android_documents, android_walk_evidence,
):
    from proof.android import observe
    from proof.editors import pages
    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata, services
    from proof.observe.record import Blobs
    from proof.observe.search_address import enable_address_search
    from proof.webapps import hq as webapps_hq

    document = android_documents["hq-search"]
    key = "search_property.m0.village"
    wording = "Village on this phone"
    command = "search_command.m0"
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        unit, app_id = project.unit, project.app_id
        app = operations.held_app(unit, app_id)
        village = next(prompt for prompt in app.modules[0].search_config.properties if prompt.name == "village")
        village.hidden = True
        village.exclude = True
        village.default_value = "'north'"
        app.save()
        author = Authoring(unit, {}, document.id, operation=unit.operation, driver=editor_driver)
        ops.upload_commcare_translation(unit, app_id, key, wording, language="en")
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_SEARCH, app_id, project.module_id(0))
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        database = casedata.document_case_database(document)
        with project.released(services.formplayer(), database=database) as release:
            archive = observe.release_archive(release)
            blobs = Blobs()
            recorded = observe.app(release, blobs, label="hidden-prompt-generated-label", archive=archive,
                                   commands=[command], views=True)
            answer = blobs.get_json(recorded["answer"])
    assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
    query, = [step["query"] for step in answer["walks"][command]["steps"] if "query" in step]
    display = _texts(query["controls"])
    android_walk_evidence({"display": display, "query": query})
    assert "village" in query["prompts"] and wording in display and "Village" not in display, query


@pytest.mark.parametrize("layout", [
    "list", "localized-shadowed-list", "localized-sparse-list", "localized-profile-list",
    "named-tile", "named-tile-shadowed-order",
])
def test_hq_generated_wording_names_an_independent_calculation(hq, editor_driver, layout):
    """The worker's calculation keeps the wording and priority that HQ builds for the saved list."""
    from copy import deepcopy

    from lxml import etree

    from corehq.apps.app_manager import id_strings
    from corehq.apps.app_manager.util import create_temp_sort_column, get_sort_and_sort_only_columns

    from proof.android import observe
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.hq import serve
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.hq.test_installation_profiles import profile_payload
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.case_lists import BASE
    from proof.matrix.variants.menus_and_case_lists import all_named_tile_positions
    from proof.matrix.variants.questions import _edit
    from proof.observe import casedata
    from proof.observe.record import Blobs

    stamp = "2025-12-01T08:00:00.000Z"
    database = casedata.CaseDatabase(
        casedata.USER_ID, casedata.USERNAME, (), (
            casedata.CaseRecord("case-ash", "patient", "Ash", casedata.USER_ID, stamp, stamp, None,
                                (("dob", "2010-01-01"), ("visits", "7"))),
            casedata.CaseRecord("case-birch", "patient", "Birch", casedata.USER_ID, stamp, stamp, None,
                                (("dob", "2011-01-01"), ("visits", "2"))),
        ),
    )
    configuration = replace(BASE.configuration, flags={
        *BASE.configuration.flags, "SORT_CALCULATION_IN_CASE_LIST", "CASE_LIST_TILE",
    })
    named_tile = layout.startswith("named-tile")
    shadowed_tile = layout == "named-tile-shadowed-order"
    localized = layout.startswith("localized-")
    profiled = layout == "localized-profile-list"
    spanish = ("Prioridad de visita", "Orden inverso")
    languages = ["en", "es", "fr"] if profiled else ["en", "fr"]
    if profiled:
        configuration = replace(configuration, privileges=configuration.privileges | {"BUILD_PROFILES"})
    names = {"visits + 1": ("Visit score", "Visit priority")}
    if layout != "list":
        names["0 - visits"] = ("Reverse visits", "Reverse priority")

    def name_keys(menu):
        short = menu.case_details.short
        only, _joined = get_sort_and_sort_only_columns(list(short.get_columns()), short.sort_elements)
        return {
            rule.sort_calculation: id_strings.detail_column_header_locale(
                menu, "case_short", create_temp_sort_column(rule, order),
            )
            for _, rule, order in only if rule.sort_calculation in names and not rule.field
        }
    with hq_check(configuration) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        if named_tile:
            all_named_tile_positions(author, app_id)
        if localized:
            ops.set_json(author, app_id, "/langs", languages)
            ops.set_json(author, app_id, "/build_langs", languages)
        if profiled:
            def add_spanish(source):
                root = etree.fromstring(source.encode())
                [english] = root.xpath("//*[local-name()='translation' and @lang='en']")
                spanish = deepcopy(english)
                spanish.set("lang", "es")
                spanish.attrib.pop("default", None)
                english.getparent().append(spanish)
                return etree.tostring(root, encoding="unicode")

            for mi, module in enumerate(operations.held_app(unit, app_id).modules):
                for fi, _ in enumerate(module.forms):
                    _edit(author, app_id, "add a Spanish form translation", add_spanish, menu=mi, form=fi)
            ops.set_json(author, app_id, "/build_profiles", {
                "local": profile_payload("Francophone team with Spanish support", ["es", "fr"]),
            })
        blank_french = {"fr": ""} if localized and layout != "localized-sparse-list" else {}
        rows = [{
            "field": "", "sort_calculation": formula, "type": "int",
            "direction": "ascending", "blanks": "last", "display": {"en": name, **blank_french},
            "doc_type": "SortElement",
        } for formula, (name, _) in names.items()]
        if localized:
            rows.insert(0, {**rows[0], "display": {"en": "Earlier name", **blank_french}})
        if shadowed_tile:
            rows[:0] = [{**rows[0], "display": {"en": "Earlier name"}} for _ in range(8)]
        ops.set_json(author, app_id, "/modules/0/case_details/short/sort_elements", rows)
        menu = operations.held_app(unit, app_id).get_module(0)
        saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, menu.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        menu = operations.held_app(unit, app_id).get_module(0)
        keys = name_keys(menu)
        assert keys.keys() == names.keys(), keys
        with author.step("sort-only-translation"):
            for formula, key in keys.items():
                ops.upload_commcare_translation(unit, app_id, key, names[formula][1])
                if profiled:
                    words = dict(zip(names, spanish))
                    ops.upload_commcare_translation(unit, app_id, key, words[formula], language="es")
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(author, BASE, app_id, 0, 1, "/data/visit_note",
                                                     "generated-calculated-sort-wording")
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, menu.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            held = operations.held_app(unit, app_id)
            menu = held.get_module(0)
            keys = name_keys(menu)
            assert keys.keys() == names.keys(), keys
            for formula, key in keys.items():
                assert held.translations["en"][key] == names[formula][1], (formula, key, held.translations)
                displayed = [row.display["en"] for row in menu.case_details.short.sort_elements
                             if row.sort_calculation == formula]
                assert displayed[-1] == names[formula][0], displayed
            with serve(unit, None, app_id, database=database, label=phase) as served:
                archive = observe.release_archive(served)
                if localized:
                    blobs = Blobs()
                    installed = observe.app(served, blobs, label=phase, archive=archive)
                    answer = blobs.get_json(installed["answer"])
                    assert answer["install"] == "Installed", answer["install"]
                    lists = {
                        language: _first_list(answer["walks"][path])
                        for language, path in (("en", "m0/m0-f1"), ("fr", "@language:fr/m0/m0-f1"))
                    }
                    if profiled:
                        profile_archive = observe.release_archive(served, profile_key="local")
                        installed = observe.app(served, blobs, label=phase + "-profile", archive=profile_archive,
                                                installation_languages=["es", "fr"])
                        answer = blobs.get_json(installed["answer"])
                        assert answer["install"] == "Installed", answer["install"]
                        lists["profile-fr"] = _first_list(answer["walks"]["@language:fr/m0/m0-f1"])
                else:
                    lists = {layout: _list(served, archive, phase, "m0-f1", [])}
                write_evidence(f"generated-calculated-sort-wording-{layout}-{phase}", {"keys": keys, "lists": lists})
                for language, result in lists.items():
                    wanted = ["case-ash", "case-birch"] if shadowed_tile else ["case-birch", "case-ash"]
                    assert result["order"] == wanted
                    options = result[f"{LIST}.getSortOptionsList"]
                    for position, (ordinary, wording) in enumerate(names.values()):
                        expected = int(not named_tile or position == int(shadowed_tile))
                        visible = spanish[position] if language == "profile-fr" else (
                            ordinary if layout == "localized-sparse-list" and language == "fr" else wording
                        )
                        assert sum(visible in option for option in options) == expected, options
                        if visible != ordinary:
                            assert all(ordinary not in option for option in options), options
        later_review()


@pytest.mark.parametrize("source_shape,first_rank", [
    *(pytest.param(shape, rank, id=f"{shape}-{rank}")
      for shape in ("distinct-source-keys", "same-source-key", "two-keys-on-one-column",
                    "typed-positional", "sort-only-alias")
      for rank in (2, 9)),
    pytest.param("single-positional", 2, id="single-positional"),
    pytest.param("reorder-two-positional", 9, id="reorder-two-positional"),
])
def test_named_tile_uses_one_sort_for_two_fields_that_display_the_same_xpath(
    hq, editor_driver, source_shape, first_rank,
):
    from io import BytesIO
    from zipfile import ZipFile

    from lxml import etree

    from proof.android import observe
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.hq import serve
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.case_lists import BASE
    from proof.matrix.variants.menus_and_case_lists import all_named_tile_positions
    from proof.observe import casedata

    config = replace(BASE.configuration, flags=BASE.configuration.flags | {"CASE_LIST_TILE"})
    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        all_named_tile_positions(author, app_id)
        held = operations.held_app(unit, app_id).modules[0]
        columns = [column.to_json() for column in held.case_details.short.columns]
        same_source_key = source_shape != "distinct-source-keys"
        single_column = source_shape == "two-keys-on-one-column"
        alias_carrier = source_shape == "sort-only-alias"
        typed = source_shape == "typed-positional"
        reorder = source_shape == "reorder-two-positional"
        simple_field = ("case_name" if typed else "external_id" if alias_carrier else
                        "collision_rank" if same_source_key else "external-id")
        expression = ("case_name" if typed else
                      "collision_rank" if same_source_key else "external_id")
        if typed:
            # Other slots must not consume the comparison before Rank column.
            for index, column in enumerate(columns):
                if index not in (1, 3):
                    column["field"] = "dob"
        if not single_column:
            columns[1].update(field=simple_field, header={"en": "Rank column"})
        if reorder:
            columns[1].update(field=expression, format="markdown", useXpathExpression=True)
        if not alias_carrier:
            columns[3].update(field=expression, format="markdown", useXpathExpression=True,
                              header={"en": "Rank calculation"})
        ops.set_json(author, app_id, "/modules/0/case_details/short/columns", columns)
        ascending = {"field": "_cc_calculated_1" if reorder else simple_field, "type": "plain", "direction": "ascending",
                     "blanks": "last", "display": {"en": ""}, "doc_type": "SortElement"}
        descending = {
            **ascending, "field": "external-id" if alias_carrier else "_cc_calculated_3",
            "direction": "descending", "type": "int" if typed else "plain",
            **({"display": {"en": "Hidden ID sort"}} if alias_carrier else {}),
        }
        sort_rows = [descending] if source_shape == "single-positional" else [ascending] * first_rank + [descending]
        ops.set_json(author, app_id, "/modules/0/case_details/short/sort_elements", sort_rows)
        stamp = "2025-12-01T08:00:00.000Z"
        database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
            casedata.CaseRecord(case_id, "patient", name, casedata.USER_ID, stamp, stamp, rank,
                                (("dob", "2010-01-01"), ("collision_rank", rank)))
            for case_id, name, rank in (("case-ash", "2" if typed else "Ash", "a"),
                                        ("case-birch", "12" if typed else "Birch", "b"))
        ))
        def swap_priorities(doc):
            menu = doc["moduleOrder"][0]
            configured = doc["modules"][menu]["caseListConfig"]["columns"]
            return [{
                "kind": "updateColumn", "moduleUuid": menu, "uuid": column["uuid"],
                "sortPatch": {**column["sort"], "priority": 1 - column["sort"]["priority"]},
            } for column in configured if "sort" in column]

        for phase in ("source", "published"):
            edited_order = reorder and phase == "published"
            ascending_wins = ((not same_source_key or alias_carrier) and first_rank == 2) or edited_order
            wanted = ["case-ash", "case-birch"] if ascending_wins else ["case-birch", "case-ash"]
            if phase == "published":
                later_review = republish_linked_form(
                    author, BASE, app_id, 0, 1, "/data/visit_note", f"named-tile-colliding-property-sort-{source_shape}-{first_rank}",
                    capture_source=lambda source: write_evidence(f"named-tile-colliding-sort-source-{source_shape}-{first_rank}", source),
                    extra_mutations=swap_priorities if reorder else None,
                )
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, held.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            with serve(unit, None, app_id, database=database, label=phase) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as files:
                    suite = etree.fromstring(files.read("suite.xml"))
                sorts = suite.xpath("./detail[@id='m0_case_short']/field/sort")
                expected = (str(2 if edited_order else first_rank), "ascending") if ascending_wins else (
                    str(len(sort_rows)), "descending",
                )
                assert [(node.get("order"), node.get("direction")) for node in sorts] == [expected], [
                    etree.tostring(node, encoding="unicode") for node in sorts
                ]
                if typed:
                    assert sorts[0].get("type") == "int"
                result = _list(served, archive, phase, "m0-f1", [])
                assert result["order"] == wanted
                choices = result[f"{LIST}.getSortOptionsList"]
                arrow = "(^)" if ascending_wins else "(v)"
                if single_column:
                    assert [choice for choice in choices if "Rank calculation" in choice] == [
                        f"{arrow} Rank calculation",
                    ], choices
                else:
                    assert [choice for choice in choices if "Rank column" in choice] == [f"{arrow} Rank column"], choices
                    expected_calculation = [] if alias_carrier else ["Rank calculation"]
                    assert [choice for choice in choices if "Rank calculation" in choice] == expected_calculation, choices
        later_review()


def test_named_tile_picks_one_order_for_images_with_the_same_case_conditions(
    hq, editor_driver,
):
    from io import BytesIO
    from zipfile import ZipFile

    from lxml import etree

    from proof.android import observe
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.hq import serve
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.case_lists import BASE
    from proof.matrix.variants.menus_and_case_lists import all_named_tile_positions
    from proof.observe import casedata

    config = replace(BASE.configuration, flags=BASE.configuration.flags | {"CASE_LIST_TILE"})
    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        all_named_tile_positions(author, app_id)
        module = operations.held_app(unit, app_id).modules[0]
        columns = [column.to_json() for column in module.case_details.short.columns]
        for column_index, case_key, stem in ((0, "external-id", "left"), (2, "external_id", "right")):
            rows = []
            for value in ("a", "b"):
                asset = f"jr://file/commcare/image/{stem}-{value}.png"
                _pages.attach_media(author, app_id, asset)
                rows.append({
                    "doc_type": "MappingItem", "key": value,
                    "value": {"en": asset}, "alt_text": {"en": f"{stem} {value}"},
                })
            columns[column_index].update(field=case_key, format="enum-image", enum=rows)
        root = "/modules/0/case_details/short"
        ops.set_json(author, app_id, root + "/columns", columns)
        first = {"doc_type": "SortElement", "field": "external-id", "type": "plain",
                 "direction": "ascending", "blanks": "last", "display": {"en": ""}}
        second = {**first, "field": "external_id", "direction": "descending"}
        ops.set_json(author, app_id, root + "/sort_elements", [first] * 9 + [second])
        stamp = "2025-12-01T08:00:00.000Z"
        database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
            casedata.CaseRecord(case_id, "patient", name, casedata.USER_ID, stamp, stamp, token, (("dob", "2010-01-01"),))
            for case_id, name, token in (("case-ash", "Ash", "a"), ("case-birch", "Birch", "b"))
        ))
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    author, BASE, app_id, 0, 1, "/data/visit_note", "named-tile-image-order",
                    capture_source=lambda source: write_evidence("named-tile-image-sort-source", source),
                )
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, module.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            with serve(unit, None, app_id, database=database, label=phase) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as files:
                    suite = etree.fromstring(files.read("suite.xml"))
                fields = suite.xpath("./detail[@id='m0_case_short']/field")
                image_xpath = [fields[index].find("template/text/xpath").get("function") for index in (0, 2)]
                ordered = [(index, field.find("sort")) for index, field in enumerate(fields)
                           if field.find("sort") is not None and field.find("sort").get("order") is not None]
                assert image_xpath[0] == image_xpath[1], image_xpath
                assert [(index, sort.get("order"), sort.get("direction")) for index, sort in ordered] == [
                    (0, "10", "descending"),
                ]
                result = _list(served, archive, phase, "m0-f1", [])
                assert result["order"] == ["case-birch", "case-ash"]
                write_evidence(f"named-tile-image-sort-{phase}", {"xpath": image_xpath, "result": result})
        later_review()


def test_named_tile_sorts_by_displayed_dates_when_a_slot_has_no_sort_node(
    hq, editor_driver,
):
    from io import BytesIO
    from zipfile import ZipFile

    from lxml import etree

    from proof.android import observe
    from proof.editors import pages
    from proof.editors.conftest import write_evidence
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.hq import serve
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.case_lists import BASE
    from proof.matrix.variants.menus_and_case_lists import all_named_tile_positions
    from proof.observe import casedata

    config = replace(BASE.configuration, flags=BASE.configuration.flags | {"CASE_LIST_TILE"})
    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        all_named_tile_positions(author, app_id)
        module = operations.held_app(unit, app_id).modules[0]
        columns = [column.to_json() for column in module.case_details.short.columns]
        for index, label in ((3, "Visit date"), (5, "Visit day text")):
            columns[index].update(field="date_opened", header={"en": label}, format="date", date_format="%d/%m/%y")
        extra = {**columns[5], "field": "next_visit", "header": {"en": "Next visit"}}
        # The editor offers only named positions. The later slot assignment
        # wins placement. The earlier date still contributes a sort field.
        extra["case_tile_field"] = "top_left_image"
        columns.insert(0, extra)
        root = "/modules/0/case_details/short"
        ops.set_json(author, app_id, root + "/columns", columns)
        first = {"doc_type": "SortElement", "field": columns[1]["field"], "type": "plain",
                 "direction": "ascending", "blanks": "last", "display": {"en": ""}}
        ops.set_json(author, app_id, root + "/sort_elements", [first])
        stamp = "2025-12-01T08:00:00.000Z"
        database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
            casedata.CaseRecord(case_id, "patient", name, casedata.USER_ID, opened, stamp, None,
                                (("dob", "2010-01-01"), ("next_visit", following)))
            for case_id, name, opened, following in (
                ("case-jan", "Anaya", "2025-01-31T09:00:00.000Z", "2025-02-03"),
                ("case-feb", "Amaya", "2025-02-01T09:00:00.000Z", "2025-02-02"),
            )
        ))
        for phase in ("source", "published"):
            if phase == "published":
                later_review = republish_linked_form(
                    author, BASE, app_id, 0, 1, "/data/visit_note", "named-tile-date-slots",
                    capture_source=lambda source: write_evidence("named-tile-date-slots-native-source", source),
                )
            saved = pages.fresh_section_save(editor_driver, unit, pages.CASE_LIST, app_id, module.unique_id)
            assert saved.save and saved.save.status == 200 and not saved.refused, saved
            with serve(unit, None, app_id, database=database, label=phase) as served:
                archive = observe.release_archive(served)
                with ZipFile(BytesIO(archive)) as files:
                    suite = etree.fromstring(files.read("suite.xml"))
                    app_strings = files.read("en/app_strings.txt").decode()
                fields = suite.xpath("./detail[@id='m0_case_short']/field")
                result = _list(served, archive, phase, "m0-f1", [])
                xml = [etree.tostring(field, encoding="unicode") for field in fields]
                write_evidence(f"named-tile-date-slots-{phase}", {"list": result, "fields": xml})
                def field_for(heading):
                    [locale] = [line.split("=", 1)[0] for line in app_strings.splitlines() if line.endswith("=" + heading)]
                    matches = [field for field in fields if field.xpath(f"header/text/locale[@id='{locale}']")]
                    assert len(matches) == 1, (heading, locale, xml)
                    return matches[0]
                slot = field_for("Visit date")
                text = field_for("Visit day text")
                assert slot.find("sort") is not None and slot.find("sort").get("order") is None
                assert text.find("sort") is None
                appended = field_for("Next visit")
                assert appended.find("sort") is not None and appended.find("sort").get("order") is None
                by_label = {one["option"]: one["rows"] for one in result["sorted"]
                            if one["option"] in ("Visit date", "Visit day text", "Next visit")}
                assert by_label == {
                    "Visit date": ["Anaya", "Amaya"],
                    "Visit day text": ["Amaya", "Anaya"],
                    "Next visit": ["Amaya", "Anaya"],
                }
        later_review()


MENU_SLOTS = ("menu-condition", "badge")


@pytest.mark.parametrize(("slot", "search_first"), [
    pytest.param("filter", True, id="filter-search-first"),
    *(pytest.param(slot, False, id=f"{slot}-list-first")
      for slot in ("filter", "menu-condition", "search-button-condition", "badge", "context-line")),
])
def test_android_reads_search_answers_outside_the_results_detail(
    android_documents, hq, android_walk_evidence, slot, search_first,
):
    from io import BytesIO
    from zipfile import ZipFile

    from lxml import etree

    from proof.android import observe
    from proof.android.client import AndroidReaderError
    from proof.observe import services
    from proof.observe.record import Blobs
    from proof.observe.search_address import enable_address_search
    from proof.webapps import hq as webapps_hq
    from proof.webapps.test_search import NOT_LOADED, _search_read_outside_the_results

    document = android_documents["hq-search"]
    database, apply = _search_read_outside_the_results(document, slot, search_first)
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        with project.released(services.formplayer(), database=database, change=apply) as release:
            archive = observe.release_archive(release)
            with ZipFile(BytesIO(archive)) as emitted:
                suite = etree.fromstring(emitted.read("suite.xml"))
            storage, = suite.xpath(".//remote-request[command/@id='search_command.m0']//query/@storage-instance")
            blobs = Blobs()
            try:
                # A menu's display condition and badge are read as the app's menus are listed, so those walks
                # start at the app's first menu; every other slot is read under the form's own command.
                listed = slot in MENU_SLOTS
                record = observe.app(
                    release, blobs, label="search-read", archive=archive,
                    commands=None if listed else ["m0-f1"], search_answers={storage: {"village": "north"}},
                )
                answer = blobs.get_json(record["answer"])
                observation = {"install": answer.get("install"),
                               "walk": answer.get("walks", {}).get("root" if listed else "m0-f1"),
                               "home": answer.get("home"), "completed": answer.get("completedSearches")}
            except AndroidReaderError as stopped:
                observation = {"stopped": str(stopped)[-5000:]}
    android_walk_evidence({"slot": slot, "searchFirst": search_first, **observation})
    assert observation.get("install") == "Installed", observation
    walk = observation["walk"]
    steps = walk.get("steps", [])
    screens = [step.get("screen") for step in steps]
    alerts = [step["alert"] for step in steps if step.get("alert")]
    detail_alerts = [
        step["list"]["detail"]["alert"] for step in steps
        if (step.get("list") or {}).get("detail") and step["list"]["detail"].get("alert")
    ]
    if slot == "filter":
        # The menu's own case list fails where the answers were never loaded.
        assert any(alert["title"] == "List failed to load" and NOT_LOADED in alert["msg"] for alert in alerts), alerts
    elif slot == "search-button-condition":
        # The list's search action asks its condition as the list loads, and the app stops there.
        assert walk["raised"]["class"] == "org.javarosa.xpath.XPathMissingInstanceException", walk.get("raised")
        assert "Action.isRelevant" in walk["raised"]["stack"], walk.get("raised")
    elif slot == "context-line":
        # The line is read when the case is chosen: the worker is shown the error, the form opens, and the form
        # cannot be saved: its end reads the line again and stops there, and the device keeps no record of it.
        assert any(alert["title"] == "Error Occurred" and NOT_LOADED in alert["msg"] for alert in detail_alerts), steps
        form, = [step["form"] for step in steps if step.get("screen") == "FormEntryActivity"]
        assert form["ended"] == "alert" and NOT_LOADED in form["saved"]["alert"]["msg"], form
        assert form["saved"]["records"] == [] and not form["saved"]["finishing"], form
    else:
        # The app's first menu is the one these walks read: Core reads every listed menu's display condition and
        # badge there (MenuLoader, MenuAdapter.setupBadgeView), where no search has loaded the answers.
        menu = steps[0].get("menu") or {}
        assert screens[0] == "MenuActivity", screens
        if slot == "menu-condition":
            # The loader stops at the condition and lists nothing; the worker is shown its error.
            assert menu["items"] == [] and NOT_LOADED in (menu.get("alert") or {}).get("msg", ""), menu
        else:
            # The menu is listed, and its badge shows the worker the error.
            item, = [item for item in menu["items"] if item["id"] == "m0"]
            assert item["badge"] == "" and NOT_LOADED in (item.get("badgeAlert") or {}).get("msg", ""), item
