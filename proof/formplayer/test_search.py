"""Formplayer's search screen over a Nova search: what it sends HQ for an answer holding both quote marks, and the
description it hands the client.

Finding 48 (``targeted-search-hq-compile``), on HQ's release of a real Nova
export served to Formplayer by HQ's own views (``proof.formplayer.hq``).
Contract: Formplayer queries only while the screen holds no error
(``MenuSessionRunnerService.doQuery``), so the answer Nova's validation
refuses never reaches HQ: Formplayer answers the search screen again with
the validation's message on that prompt, and sends HQ nothing. Plausible
failures: a search sent anyway (HQ would get Nova's fail-closed
``match-none()``), or a harness whose search never sends at all, which the
accepted answer (one quote mark) rules out: it is sent, HQ's own search view
answers it whole (its reading of the request, its compile of the query and
its results), and HQ's compiler compiles every string of the request, the
one that holds the answer and the document's default filter on
``date_opened`` (defect 6).

Finding 54, on the same document. HQ's Case List save writes a search
description of no text for the page's language, and HQ's build then writes a
``<description>`` whose app string is a non-breaking space. Nova now stores
that description and writes the element on both paths. Contract: Nova's
export stores ``description`` as ``{en: ""}``, the Case List page saved
without a change leaves it and ``title_label`` as they were, and Formplayer
hands the client the non-breaking space on HQ's build of Nova's export, on
the build after the save and on Nova's local archive. Plausible failures: a
save that still writes the maps (Nova's would differ from what it stores),
and an archive whose search writes no description (Formplayer would hand
``""``, as it did before).

A menu that skips to the results of its default search runs that search only
until the worker asks for the search again (``targeted-search-workflow``'s
"Recent patients", a visible field and no hidden one). Contract
(``MenuSessionRunnerService.handleQueryScreen``: ``autoSearch = replay ||
(doDefaultSearch && !forceManualSearch)``, and a search runs where its query
data says ``execute`` or where ``autoSearch`` holds): entering the menu with
no query data answers its results and sends HQ one search, the default one,
which holds nothing a worker typed, and hands the results the search beside
them (``EntityListResponse``'s ``queryResponse``, set where the screen before
the list was the query, which the client's ``menus/utils.js::
isSidebarEnabled`` reads); the same entry with ``force_manual_search`` and no
``execute`` (what the client sends to check the prompts as the worker types
in the search beside the results, ``query.js::_updateModelsForValidation``,
and ``router.js``'s ``menu:select`` with no index) answers the Search screen
and sends HQ nothing; and with the worker's
answer and ``execute`` (the client's Search beside the list, ``menu:query``,
which forces the manual search there) answers the results again with one more
search, the one that carries the answer. Preview's ``manual`` search state
(``lib/preview/searchStanding.ts::previewSearchReopened``) plays this switch.
Plausible failures: a default search that still runs under
``force_manual_search`` (the Search screen never shows), or one that runs
again with the worker's search (two searches where one was asked).

A lookup-backed Search question lists its choices in the order of their
labels (``prompt-widgets``): each itemset holds a ``<sort>`` on its label
column, which HQ's Case List save requires (``views/modules.py::
_update_search_properties``), and Core orders the choices by it
(``ItemsetBinding.sortChoices``). Contract: Formplayer hands the client the
choices of both of the document's lookup prompts in label order, where the
table's row order differs. The plausible failure: an itemset without its
sort, whose choices Formplayer hands in row order.
"""

from __future__ import annotations

import pytest

import dataclasses
import json

import pytest
from lxml import etree

from proof.formplayer import apps
from proof.formplayer.walk import screen_kind
from proof.hq.operations import with_runtime_app_id
from proof.observe.sessions import csql_compile

# Search first is the default workflow; opening the menu opens its prompts.
SEARCH = ["0"]
# HQ's case search views (``ota/urls.py``).
SEARCH_VIEWS = ("remote_search", "app_aware_remote_search")
MIXED = 'it\'s "x"'
ONE_MARK = "it's"
NBSP = "\u00a0"
# The search maps the Case List save writes for the page's language.
SEARCH_MAPS = ("description", "title_label")


# "Recent patients", the third menu of ``targeted-search-workflow``, skips to the results of its default search.
SKIPS_TO_RESULTS = ["2"]
TYPED = "Amina"


def _query_data(key, inputs):
    return {key: {"inputs": inputs, "execute": True}}


def _carries(search, text):
    """Whether any parameter of the search HQ received holds ``text``."""
    return any(text in value for _, values in search.params for value in values)


def test_formplayer_keeps_a_mixed_quote_answer_from_hq_and_sends_a_one_mark_answer(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    with apps.published(formplayer_documents["targeted-search-hq-compile"], core_runner) as published:
        with apps.served(published, formplayer_runner) as served, served.run("search"):
            web = apps.web(formplayer_runner, served)
            screen = web.navigate(SEARCH)
            assert screen_kind(screen) == "query"
            key = screen["queryKey"]
            assert [display["id"] for display in screen["displays"]] == ["owner_id"]
            assert served.hq.searches == []

            refused = web.navigate(SEARCH, query_data=_query_data(key, {"owner_id": MIXED}))
            errors = {display["id"]: display["error"] for display in refused["displays"]}
            sent_for_refused = [list(search.params) for search in served.hq.searches]

            accepted = web.navigate(SEARCH, query_data=_query_data(key, {"owner_id": ONE_MARK}))
            sent = list(served.hq.searches)
            answered = [
                (asked.url_name, asked.status) for asked in served.hq.exchanges if asked.url_name in SEARCH_VIEWS
            ]
        queries = list(sent[-1].values("_xpath_query")) if sent else []
        compiled = [csql_compile(published.unit, query, ("patient",)) for query in queries]
        evidence(
            "mixed-quote",
            {
                "refused": {"screen": screen_kind(refused), "errors": errors, "sentHq": sent_for_refused},
                "accepted": {
                    "screen": screen_kind(accepted),
                    "sentHq": [list(search.params) for search in sent],
                    "hqCompile": compiled,
                },
            },
        )
        # The refusal: the search screen again, the message on the prompt, and nothing sent to HQ.
        assert screen_kind(refused) == "query"
        assert list(errors) == ["owner_id"] and errors["owner_id"]
        assert sent_for_refused == []
        # The accepted counterpart: the search is sent, HQ receives the answer inside the CSQL, and compiles it.
        assert len(sent) == 1
        # HQ's own search view read the request, compiled the whole query and answered it (the document's default
        # filter compares ``date_opened`` with a date turned into a date and time, which HQ's compiler takes;
        # defect 6), and Formplayer shows the results.
        assert answered == [("app_aware_remote_search", 200)], answered
        assert screen_kind(accepted) != "query", accepted
        assert sent[0].values("owner_id") == ()
        assert any(ONE_MARK in query for query in queries)
        assert "date_opened >= datetime('2026-01-01')" in queries, queries
        assert not any("search-value-mixes-quote-marks" in query or "match-none()" in query for query in queries)
        # HQ's own compiler takes every string of the request.
        assert compiled == [{"compiled": True}] * len(queries), compiled


def _stored_maps(published):
    """The first menu's search description and title as HQ stores them."""
    from proof.hq import operations

    search = operations.held_app(published.unit, published.app_id).to_json()["modules"][0]["search_config"]
    return {key: search.get(key) for key in SEARCH_MAPS}


def _description(web):
    """The description Formplayer hands the client on the search screen."""
    screen = web.navigate(SEARCH)
    assert screen_kind(screen) == "query", screen
    return screen.get("description")


def test_formplayer_hands_a_non_breaking_space_for_the_empty_description_on_every_build(
    hq, core_runner, formplayer_runner, editor_driver, formplayer_documents, evidence
):
    from proof.editors import pages

    document = formplayer_documents["targeted-search-hq-compile"]
    with apps.published(document, core_runner) as published:
        nova_stored = _stored_maps(published)
        local = with_runtime_app_id(document.local_ccz.read_bytes(), published.app_id)
        local_id = apps.build_id(published.app_id, local)
        handed = {}
        with apps.served(published, formplayer_runner, label="nova") as served:
            served.hq.archives[local_id] = local
            with served.run("build"):
                handed["build"] = _description(apps.web(formplayer_runner, served))
            with served.run("local"):
                handed["local"] = _description(apps.web(formplayer_runner, served, app_id=local_id))
        with published.unit.fork():
            apps.saved_page(published, editor_driver, pages.CASE_LIST, published.module_id(0))
            saved_stored = _stored_maps(published)
            with apps.served(published, formplayer_runner, label="saved") as served, served.run("saved"):
                handed["saved"] = _description(apps.web(formplayer_runner, served))
    evidence("search-description", {"stored": {"nova": nova_stored, "saved": saved_stored}, "handed": handed})

    assert nova_stored["description"] == {"en": ""}
    # The Case List save writes nothing new into either map.
    assert saved_stored == nova_stored
    assert handed == {"build": NBSP, "local": NBSP, "saved": NBSP}


@pytest.mark.parametrize(("document_id", "period", "visit"), [
    ("prompt-periods", "__range__2024-01-01__2024-12-31", "__range__2024-03-10__2024-03-11"),
    ("prompt-period-fallback", "awaiting dates", "__range__2024-12-31__2024-01-01"),
    ("prompt-period-spellings", "2024-01-02__2024-02-12__2024-05-21", "2024-03-10"),
])
def test_formplayer_carries_both_starting_dates_and_the_worker_replacement(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence, document_id, period, visit
):
    document = formplayer_documents[document_id]
    with apps.published(document, core_runner) as published:
        with apps.served(published, formplayer_runner) as served, served.run("starting-dates"):
            web = apps.web(formplayer_runner, served)
            screen = web.navigate(SEARCH)
            assert screen_kind(screen) == "query", screen
            answers = {display["id"]: display["value"] for display in screen["displays"]}
            assert answers == {
                "period": period,
                "visit_date": visit,
            }
            replacement = "__range__2025-05-01__2025-05-15"
            result = web.navigate(SEARCH, query_data=_query_data(screen["queryKey"], {**answers, "period": replacement}))
            [request] = served.hq.searches
            evidence("starting-date-search", {"opening": answers, "request": list(request.params)})
            assert screen_kind(result) != "query", result
            assert request.values("period") == (replacement,)
            assert request.values("visit_date") == (answers["visit_date"],)


def test_formplayer_hands_a_lookup_prompts_choices_in_label_order(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    from proof.observe import casedata

    document = formplayer_documents["prompt-widgets"]
    # The prompts list the table's rows of the worker's group (``group_name`` against their ``region_group``):
    # "North & coast" and then "East" in the table's row order.
    database = casedata.document_case_database(document)
    database = dataclasses.replace(
        database,
        user_data=(
            *((key, value) for key, value in database.user_data if key != "region_group"),
            ("region_group", "A"),
        ),
    )
    with apps.published(document, core_runner) as published:
        with apps.served(published, formplayer_runner, database=database) as served, served.run("choices"):
            screen = apps.web(formplayer_runner, served).navigate(SEARCH)
    assert screen_kind(screen) == "query", screen
    choices = {
        display["id"]: {"labels": display.get("itemsetChoices"), "keys": display.get("itemsetChoicesKey")}
        for display in screen["displays"]
        if display["id"] in ("region", "regions")
    }
    evidence("lookup-choices", choices)
    assert choices == {
        prompt: {"labels": ["East", "North & coast"], "keys": ["east", "north"]} for prompt in ("region", "regions")
    }


def test_formplayer_runs_the_default_search_unless_search_again_forces_its_screen(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    with apps.published(formplayer_documents["targeted-search-workflow"], core_runner) as published:
        with apps.served(published, formplayer_runner) as served, served.run("manual-search"):
            web = apps.web(formplayer_runner, served)
            # (a) The menu entered with no query data: its default search runs.
            defaulted = web.navigate(SKIPS_TO_RESULTS)
            sent_by_default = list(served.hq.searches)
            key = defaulted.get("queryKey")
            beside = defaulted.get("queryResponse") or {}
            prompts = [display["id"] for display in beside.get("displays") or ()]
            # (b) The same entry with the search forced to wait for the worker, and nothing to run.
            forced = web.navigate(
                SKIPS_TO_RESULTS,
                query_data={
                    key: {
                        "inputs": None,
                        "execute": False,
                        "force_manual_search": True,
                        "selections": SKIPS_TO_RESULTS,
                    }
                },
            )
            sent_when_forced = list(served.hq.searches)
            # (c) The worker's answer, searched, with the search still forced to be the worker's.
            searched = web.navigate(
                SKIPS_TO_RESULTS,
                query_data={
                    key: {
                        "inputs": {prompt: TYPED for prompt in prompts},
                        "execute": True,
                        "force_manual_search": True,
                        "selections": SKIPS_TO_RESULTS,
                    }
                },
            )
            sent_when_searched = list(served.hq.searches)
    evidence(
        "forced-manual-search",
        {
            "defaulted": {
                "screen": screen_kind(defaulted),
                "queryKey": key,
                "beside": prompts,
                "sentHq": [list(search.params) for search in sent_by_default],
            },
            "forced": {"screen": screen_kind(forced), "sentHq": len(sent_when_forced)},
            "searched": {
                "screen": screen_kind(searched),
                "sentHq": [list(search.params) for search in sent_when_searched],
            },
        },
    )
    # (a) The results of the one default search, which carries nothing typed, with the search beside them.
    assert screen_kind(defaulted) == "entities", defaulted
    assert key, defaulted
    assert len(sent_by_default) == 1
    assert not _carries(sent_by_default[0], TYPED)
    assert len(prompts) == 1, beside
    # (b) The Search screen, and no search sent.
    assert screen_kind(forced) == "query", forced
    assert forced.get("queryKey") == key
    assert len(sent_when_forced) == 1
    # (c) The results again, and exactly one more search: the worker's.
    assert screen_kind(searched) == "entities", searched
    assert len(sent_when_searched) == 2
    assert _carries(sent_when_searched[1], TYPED)


def _open_registration_from_an_empty_search(web, *, prefilled):
    """Find no case and enter the one form its Results offers."""
    search = web.navigate(SEARCH)
    assert screen_kind(search) == "query", search
    given = "Empty search patient"
    data = _query_data(search["queryKey"], {"patient_name": given})
    results = web.navigate(SEARCH, query_data=data)
    assert screen_kind(results) == "entities" and results["entities"] == [], results
    assert len(results["actions"]) == 1, results
    form = web.navigate([*results["selections"], "action 0"], query_data=data)
    assert screen_kind(form) == "form" and form["title"] == "Register patient", form
    (name,) = [node for node in form["tree"] if node.get("caption") == "Name"]
    if prefilled:
        assert name.get("answer") == given, name
    return form, name


def _creation_choice(form, answer):
    (choice,) = [node for node in form["tree"] if node.get("caption") == "Create a patient record?"]
    return {choice["ix"]: str(choice["choices"].index(answer) + 1)}


def _register_from_an_empty_search(web, served, *, prefilled, conditional=False):
    """Submit the registration and return the case HQ processed and the screen Formplayer shows."""
    form, name = _open_registration_from_an_empty_search(web, prefilled=prefilled)
    corrected = "Name on the case"
    answers = {name["ix"]: corrected}
    if conditional:
        answers.update(_creation_choice(form, "Yes"))
    submitted = web.submit(form["session_id"], answers)
    assert submitted["status"] == "success", submitted
    (receipt,) = served.hq.submissions
    case_ns = "{http://commcarehq.org/case/transaction/v2}"
    (created,) = etree.fromstring(receipt.instance).findall(f"{case_ns}case")
    assert created.findtext(f"{case_ns}create/{case_ns}case_name") == corrected
    return created.attrib["case_id"], submitted["nextScreen"]


def _asked(served):
    """Every request Formplayer made of HQ in the run, with the status HQ answered."""
    return "\n".join(
        f"{exchange.method} {exchange.path} {exchange.status} {exchange.refusal or ''}" for exchange in served.hq.exchanges
    )


@pytest.mark.parametrize(("scenario", "landing"), [("basic", "entities"), ("new-case", "commands")])
def test_empty_search_registration_returns_to_its_results_or_selects_its_created_case(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence, scenario, landing
):
    """The two case-list settings on the same hidden physical form, through real submission and HQ's case fixture."""
    with apps.published(formplayer_documents[f"no-matches-{scenario}"], core_runner) as published:
        with apps.served(published, formplayer_runner) as served, served.run("empty-search"):
            web = apps.web(formplayer_runner, served)
            case_id, next_screen = _register_from_an_empty_search(
                web, served, prefilled=True, conditional=scenario == "new-case"
            )
            # Every request Formplayer made of HQ in the run, with the status HQ answered, so a landing that
            # differs says what the return frame asked (the case fixture keyed to the created case).
            landed = f"{json.dumps(next_screen)[:1500]}\nFormplayer asked HQ:\n{_asked(served)}"
            assert screen_kind(next_screen) == landing, landed
            if landing == "entities":
                # The return frame ends on the search keyed to the new case, and Formplayer rebuilds it counting no
                # query step toward a full entity screen (``MenuSessionFactory.rebuildSessionFromFrame``), so Core
                # lists no reference (``EntityScreen.initListSubScreen``): the list is empty though HQ's case fixture
                # answered with the case, as it is for the same journey made on HQ's own pages (below).
                assert next_screen["entities"] == [], landed
            else:
                assert case_id in next_screen["selections"], next_screen
                assert [command["displayText"] for command in next_screen["commands"]] == ["Visit"], next_screen
            fixture_reads = [asked.status for asked in served.hq.exchanges if asked.url_name == "case_fixture"]
            assert fixture_reads and all(status == 200 for status in fixture_reads), fixture_reads
            evidence("registered-case", {"case": case_id, "landing": landing, "caseFixture": fixture_reads})


def _author_visit_after_registration(project, editor_driver, document, read, *, starting_name=None):
    """Patients returns to the registered patient and Visit reads the query that supplied it. With
    ``starting_name``, the Search screen starts with that name, which the registered patient does not hold."""
    from proof.editors import vellum
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.empty_search import FIELD, NAME_ROW
    from proof.matrix.bases.search import field, save_search

    unit, app_id = project.unit, project.app_id
    author = Authoring(unit, {}, registry.base(document.id).id, driver=editor_driver, operation=unit.operation)
    followup = operations.held_app(unit, app_id).get_module(0).get_form(0).unique_id
    _pages.save_module_attributes(author, app_id, 0, [("case_list_post_form_workflow", "default")],
                                  "select the patient registered from the empty Search")
    if starting_name is not None:
        save_search(
            author,
            app_id,
            0,
            fields=[field("patient_name", "Patient name", exclude=True, default_value=f"'{starting_name}'")],
            rows=[NAME_ROW],
            auto_launch=True,
            inline_search=True,
            step="search-starts-with-another-name",
        )

    def start_with_search_value(root, _form):
        model = root.find(".//{*}model")
        namespace = etree.QName(model).namespace
        instance_id, source, value = (
            ("results:inline", "jr://instance/remote/results:inline",
             "string(count(instance('results:inline')/results/case))")
            if read == "records" else
            ("search-input:results:inline", "jr://instance/search-input/results:inline", f"string({FIELD})")
        )
        model.insert(1, etree.Element(f"{{{namespace}}}instance", id=instance_id, src=source))
        model.append(etree.Element(f"{{{namespace}}}setvalue", ref="/data/note", event="xforms-ready",
                                   value=value))

    ops.set_form_source(author, app_id, 0, 0, start_with_search_value, what="show the query that supplied Visit")
    opened = vellum.fresh_open_and_save(editor_driver, unit, app_id, followup)
    assert opened.loaded and opened.saved, (opened.load_error, opened.save_refusal, opened.form_errors)


@pytest.mark.parametrize("read", ["records", "answer"])
def test_the_visit_after_empty_search_registration_reads_the_return_query(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, read,
):
    """The return chooses the new case and opens Visit against its query context."""
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, read)
        with project.released(formplayer_runner) as served, served.run(f"register-then-read-{read}"):
            web = apps.web(formplayer_runner, served)
            case_id, returned = _register_from_an_empty_search(web, served, prefilled=False)
            evidence("registration-return", {"caseId": case_id, "screen": returned, "asked": _asked(served)})
            assert screen_kind(returned) == "commands", returned
            commands = [command["displayText"] for command in returned["commands"]]
            assert commands == ["Visit"] and case_id in returned["selections"], returned
            visit = web.navigate([*returned["selections"], str(commands.index("Visit"))])
            evidence("form-from-registered-case", {"screen": visit, "asked": _asked(served)})
            if read == "answer":
                assert screen_kind(visit) == "notification", visit
                assert "patient_name" in visit["exception"] and "not a valid question or value" in visit["exception"], visit
            else:
                assert screen_kind(visit) == "form", visit
                (note,) = [node for node in visit["tree"] if node.get("caption") == "Note"]
                assert note.get("answer") == "4", note
            assert [query.url_name for query in served.hq.exchanges if query.url_name in (*SEARCH_VIEWS, "case_fixture")] == [
                "app_aware_remote_search", "case_fixture", "app_aware_remote_search",
            ]


def _author_registration_reading_the_search(project, editor_driver, document):
    """Register patient shown on the home screen as well, and its Name starting from the answer the worker gave
    Patients' Search (``search-input:results:inline``), which HQ's form editor keeps."""
    from proof.editors import vellum
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.empty_search import FIELD

    unit, app_id = project.unit, project.app_id
    author = Authoring(unit, {}, registry.base(document.id).id, driver=editor_driver, operation=unit.operation)
    registration = operations.held_app(unit, app_id).get_module(1).get_form(0).unique_id
    _pages.save_module_attributes(author, app_id, 1, [("module_filter", "")], "show Register patient on its own")

    def start_with_search_answer(root, _form):
        model = root.find(".//{*}model")
        namespace = etree.QName(model).namespace
        model.insert(1, etree.Element(f"{{{namespace}}}instance", id="search-input:results:inline",
                                      src="jr://instance/search-input/results:inline"))
        model.append(etree.Element(f"{{{namespace}}}setvalue", ref="/data/case_name", event="xforms-ready",
                                   value=f"string({FIELD})"))

    ops.set_form_source(author, app_id, 1, 0, start_with_search_answer,
                        what="start the registration's name from the Search answer")
    opened = vellum.fresh_open_and_save(editor_driver, unit, app_id, registration)
    assert opened.loaded and opened.saved, (opened.load_error, opened.save_refusal, opened.form_errors)


def test_a_registration_reading_the_search_opens_only_from_the_empty_search(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """A registration Patients offers after an empty Search, whose Name starts from that Search's answer, also
    listed on its own menu. Contract: offered from the empty results, Formplayer opens it with the Search's query
    in its frame (``CommCareInstanceInitializer.setupExternalDataInstance``) and Name holds the answer; opened from
    its own menu, no query step supplies the instance, so Core refuses the read of an instance that has not been
    loaded (``XPathMissingInstanceException``), and Formplayer opens no form and answers with the error. Plausible
    failures: a direct opening that starts Name blank (the read answered as an empty node), or one that reads the
    Search answer of an earlier visit to Patients."""
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_registration_reading_the_search(project, editor_driver, document)
        with project.released(formplayer_runner) as served, served.run("registration-reads-search"):
            web = apps.web(formplayer_runner, served)
            offered, name = _open_registration_from_an_empty_search(web, prefilled=True)
            home = web.navigate([])
            menus = [command["displayText"] for command in home.get("commands") or []]
            evidence("registration-reading-search-home", {"home": home})
            assert menus == ["Patients", "Register patient"], home
            own_menu = web.navigate(["1"])
            assert screen_kind(own_menu) == "commands", own_menu
            assert [command["displayText"] for command in own_menu["commands"]] == ["Register patient"], own_menu
            direct = web.navigate(["1", "0"])
            evidence("registration-reading-search", {"offered": offered, "direct": direct, "asked": _asked(served)})
            assert name.get("answer") == "Empty search patient", name
            assert screen_kind(direct) != "form", direct
            message = (direct.get("notification") or {}).get("message") or direct.get("exception") or ""
            assert "instance(search-input:results:inline)" in message and "has not been loaded" in message, direct


STARTING_NAME = "Nobody registered"


def test_the_visit_after_registration_fails_where_the_starting_search_lacks_the_new_case(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """The registration's commit clears the selections Formplayer holds as confirmed (``RestoreFactory.commit``),
    so Visit's replay looks the registered case up in what the Search screen's starting values find
    (``MenuSession.handleInput`` → ``EntityScreen.setSelectedEntity``). Contract: where they find other cases,
    Formplayer runs that search, opens no form and answers with "Could not select case". Plausible failure: the
    case standing as chosen, which would make Preview's refusal a claim about something Web Apps never does."""
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, "records", starting_name=STARTING_NAME)
        with project.released(formplayer_runner) as served, served.run("register-then-miss"):
            web = apps.web(formplayer_runner, served)
            case_id, returned = _register_from_an_empty_search(web, served, prefilled=False)
            assert screen_kind(returned) == "commands", returned
            assert case_id in returned["selections"], returned
            visit = web.navigate([*returned["selections"], "0"])
            searches = [query for query in served.hq.exchanges if query.url_name in (*SEARCH_VIEWS, "case_fixture")]
            evidence("registration-return-missing-case", {"caseId": case_id, "screen": visit, "asked": _asked(served)})
            assert [query.url_name for query in searches] == [
                "app_aware_remote_search", "case_fixture", "app_aware_remote_search",
            ], _asked(served)
            starting = served.hq.searches[-1]
            assert _carries(starting, STARTING_NAME), starting.params
            assert screen_kind(visit) != "form", visit
            message = (visit.get("notification") or {}).get("message") or visit.get("exception") or ""
            assert f"Could not select case {case_id}" in message, visit


@pytest.mark.parametrize("require_name", [False, True], ids=["address", "required-by-worker-pattern"])
def test_visit_replays_the_starting_address_and_empty_answer_without_a_widget_post(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, require_name,
):
    """Opening Visit replays the Search without the browser's widget dictionary.
    The manager's initial address filters out the patient just registered. A
    submitted Search with the address left out sent neither starting value.
    A required condition on the worker and the initialized blank must stop
    that replay before HQ receives even the address."""
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.empty_search import NAME_ROW
    from proof.matrix.bases.search import field, save_search
    from proof.observe.search_address import enable_address_search
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A", configure=enable_address_search) as project:
        _author_visit_after_registration(project, editor_driver, document, "records")
        unit = project.unit
        author = Authoring(unit, {}, registry.base(document.id).id, driver=editor_driver, operation=unit.operation)
        requirement = {}
        if require_name:
            district = "instance('search-input:results:inline')/input/field[@name = 'district']"
            username = "instance('commcaresession')/session/context/username"
            requirement = {
                "required_test": f"count({district}) = 1 and regex({username}, '.+')",
                "required_text": "Enter a patient name.",
            }
        save_search(
            author, project.app_id, 0, rows=[NAME_ROW], auto_launch=True, inline_search=True,
            fields=[
                field("patient_name", "Patient name", exclude=True, **requirement),
                field("village", "Village", appearance="address", default_value="'Market street'"),
                field("district", "District", default_value="''"),
            ],
            step="search-starts-with-address-and-blank",
        )
        with project.released(formplayer_runner) as served, served.run("register-then-address"):
            web = apps.web(formplayer_runner, served)
            opening = web.navigate(SEARCH)
            assert screen_kind(opening) == "query", opening
            [name] = [display for display in opening["displays"] if display["id"] == "patient_name"]
            assert bool(name["required"]) is require_name, name
            case_id, returned = _register_from_an_empty_search(web, served, prefilled=False)
            assert screen_kind(returned) == "commands" and case_id in returned["selections"], returned
            visit = web.navigate([*returned["selections"], "0"])
            evidence("registration-return-address", {
                "caseId": case_id, "name": name, "screen": visit,
                "requests": [item.params for item in served.hq.searches],
            })
            if require_name:
                (manual,) = served.hq.searches
                assert manual.values("village") == manual.values("district") == ()
                # doQuery leaves the invalid query on screen. Formplayer hands
                # the next selection (a case ID) to Core as a single answer
                # for three prompts. Only this failure witnesses the stop.
                assert visit["status"] == "error" and visit["type"] == "text", visit
                assert visit["exception"].startswith("Screen QueryScreen["), visit
                assert (f"handling input {case_id} threw exception Index 1 out of bounds for length 1."
                        in visit["exception"]), visit
                return
            manual, starting = served.hq.searches
            assert manual.values("village") == manual.values("district") == ()
            assert starting.values("village") == ("Market street",)
            assert starting.values("district") == ("",)
            assert _could_not_select(visit, case_id), visit


def test_confirmed_visit_keeps_its_case_when_history_changes_search_answers(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    from proof.observe import casedata
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
        casedata.CaseRecord(
            case_id, "patient", name, casedata.USER_ID,
            "2025-12-01T08:00:00.000Z", "2025-12-01T08:00:00.000Z", None, (),
        )
        for case_id, name in (("patient-old", "Amina"), ("patient-new", "Berta"))
    ))
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, "answer")
        with project.released(formplayer_runner, database=database) as served, served.run("history-confirmed-case"):
            web = apps.web(formplayer_runner, served)
            question = web.navigate(SEARCH)
            assert screen_kind(question) == "query", question
            key = question["queryKey"]
            original = _query_data(key, {"patient_name": "Amina"})
            latest = _query_data(key, {"patient_name": "Berta"})
            results = web.navigate(SEARCH, query_data=original)
            assert screen_kind(results) == "entities" and [r["id"] for r in results["entities"]] == ["patient-old"], results
            menu = web.navigate([*results["selections"], "patient-old"], query_data=original)
            assert screen_kind(menu) == "commands" and menu["commands"][0]["displayText"] == "Visit", menu
            address = [*menu["selections"], "0"]
            opened = web.navigate(address, query_data=original)
            assert screen_kind(opened) == "form", opened
            replayed = web.navigate(address, query_data=latest)
            evidence("history-confirmed-case", {"original": opened, "replayed": replayed, "asked": _asked(served)})
            assert screen_kind(replayed) == "form", replayed
            assert "patient-old" in replayed["selections"], replayed
            (note,) = [node for node in replayed["tree"] if node.get("caption") == "Note"]
            assert note.get("answer") == "Berta", note
            # A submission's commit clears the selections Formplayer holds as confirmed (``RestoreFactory.commit``):
            # the same step back past the list now looks the chosen case up in what the latest answers find
            # (``MenuSession.handleInput`` → ``EntityScreen.setSelectedEntity``), which lacks it.
            submitted = web.submit(replayed["session_id"], {note["ix"]: "Seen"})
            assert submitted["status"] == "success", submitted
            after = web.navigate(address, query_data=latest)
            evidence("history-after-commit", {"after": after, "asked": _asked(served)})
            assert screen_kind(after) != "form", after
            message = (after.get("notification") or {}).get("message") or after.get("exception") or ""
            assert "Could not select case patient-old" in message, after

def _optional_creation(stored):
    """The supported HQ Case Management shape that makes the basic open conditional."""
    (registration,) = [
        form for menu in stored["modules"] for form in menu["forms"]
        if form["name"].get("en") == "Register patient"
    ]
    registration["actions"]["open_case"]["condition"] = {
        "type": "if", "question": "/data/create_record", "answer": "yes",
    }


@pytest.mark.parametrize("scenario", ["basic", "new-case"])
def test_empty_search_registration_without_a_created_case_saves_then_reports_the_missing_case(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence, scenario
):
    """The implicit return asks HQ for the missing ID under either case-list workflow."""
    with apps.published(formplayer_documents[f"no-matches-{scenario}"], core_runner) as published:
        with apps.served(published, formplayer_runner, change=_optional_creation) as served, served.run("empty-search-no-create"):
            web = apps.web(formplayer_runner, served)
            form, name = _open_registration_from_an_empty_search(web, prefilled=True)
            submitted = web.submit(
                form["session_id"], {name["ix"]: "Consultation only", **_creation_choice(form, "No")}
            )
            asked = _asked(served)
            evidence("not-created", {"response": submitted, "asked": asked})
            (receipt,) = served.hq.submissions
            instance = etree.fromstring(receipt.instance)
            assert instance.findtext("{*}case_name") == "Consultation only"
            case_ns = "{http://commcarehq.org/case/transaction/v2}"
            assert list(instance.iter(f"{case_ns}create")) == []
            assert submitted["status"] == "error", (submitted, asked)
            assert not submitted.get("nextScreen"), submitted
            assert [request.status for request in served.hq.exchanges if request.url_name == "case_fixture"] == [404], asked


def test_a_list_action_without_a_created_case_returns_to_an_ordinary_case_list(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    """The ordinary list's return does not query for the case the form never created."""
    with apps.published(formplayer_documents["no-matches-second-list"], core_runner) as published:
        with apps.served(published, formplayer_runner, change=_optional_creation) as served, served.run("ordinary-no-create"):
            web = apps.web(formplayer_runner, served)
            results = web.navigate(["1"])
            assert screen_kind(results) == "entities" and len(results["actions"]) == 1, results
            form = web.navigate([*results["selections"], "action 0"])
            assert screen_kind(form) == "form" and form["title"] == "Register patient", form
            (name,) = [node for node in form["tree"] if node.get("caption") == "Name"]
            submitted = web.submit(
                form["session_id"], {name["ix"]: "Consultation only", **_creation_choice(form, "No")}
            )
            asked = _asked(served)
            evidence("ordinary-no-create", {"response": submitted, "asked": asked})
            (receipt,) = served.hq.submissions
            assert etree.fromstring(receipt.instance).findtext("{*}case_name") == "Consultation only"
            assert submitted["status"] == "success", (submitted, asked)
            assert screen_kind(submitted["nextScreen"]) == "entities", submitted
            assert all(request.url_name != "case_fixture" for request in served.hq.exchanges), asked


def _landing(screen):
    """What a worker lands on: the screen's kind, the rows it lists and the commands it offers."""
    return {
        "kind": screen_kind(screen),
        "rows": [row["id"] for row in screen.get("entities") or []],
        "commands": [command["displayText"] for command in screen.get("commands") or []],
    }


def test_an_app_made_in_hq_lands_where_novas_publish_lands_after_registering_from_an_empty_search(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    """``hq-empty-search`` is the journey of ``no-matches-basic`` made on CommCare HQ's own pages
    (``proof/matrix/bases/empty_search.py``): a search that finds nothing offers "Register patient", which returns to
    the case list. Contract: after the registration, Formplayer lands a worker on the same screen, listing the same
    rows, on HQ's build of either, the created case standing where the other's does. Plausible failure: a landing
    that differs, which names a member of the two apps Nova writes otherwise than HQ's pages save it."""
    from proof.hq.check import hq_check
    from proof.observe import publish
    from proof.webapps import hq as webapps_hq

    landed = {}
    document = formplayer_documents["hq-empty-search"]
    export = document.exports["minimum"]
    with hq_check(export.configuration.hq()) as (unit, _):
        with unit.operation("formplayer:authored", document.id.encode()):
            app_id, _, _ = publish.create_authored(unit, document)
        project = webapps_hq.Project(document, export, unit, app_id)
        with project.released(formplayer_runner, label="hq-made") as served, served.run("empty-search"):
            web = apps.web(formplayer_runner, served)
            case_id, screen = _register_from_an_empty_search(web, served, prefilled=False)
            landed["hq"] = {"created": case_id, **_landing(screen), "asked": _asked(served)}
    with apps.published(formplayer_documents["no-matches-basic"], core_runner) as published:
        with apps.served(published, formplayer_runner) as served, served.run("empty-search"):
            web = apps.web(formplayer_runner, served)
            case_id, screen = _register_from_an_empty_search(web, served, prefilled=True)
            landed["nova"] = {"created": case_id, **_landing(screen), "asked": _asked(served)}
    evidence("landings", landed)

    def shown(one):
        return {
            "kind": one["kind"],
            "rows": ["the created case" if row == one["created"] else row for row in one["rows"]],
            "commands": one["commands"],
        }

    assert shown(landed["hq"]) == shown(landed["nova"]), json.dumps(landed, indent=1)


@pytest.mark.parametrize("reads_search", [False, True], ids=["no-search-read", "count-guard"])
def test_registration_offered_from_two_lists_needs_a_search_supplier_for_the_read(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence, reads_search,
):
    from proof.editors import vellum
    from proof.hq import operations
    from proof.matrix import ops, registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.case_lists import _column, save_list
    from proof.matrix.bases.empty_search import FIELD
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, registry.base(document.id).id, driver=editor_driver, operation=unit.operation)
        registration = operations.held_app(unit, app_id).get_module(1).get_form(0).unique_id
        _pages.new_case_module(author, app_id, name="All patients", case_type="patient")
        _pages.delete_form(author, app_id, 2, 0)
        save_list(author, app_id, 2, columns=[_column("name", "Name")], sort_elements=[])
        _pages.save_module_attributes(author, app_id, 2, [
            ("case_list_form_id", registration), ("case_list_form_label", "Register patient"),
            ("case_list_post_form_workflow", "case_list"),
        ], "offer the same registration from a second list")

        def search_start(root, _form):
            model = root.find(".//{*}model")
            namespace = etree.QName(model).namespace
            instance = etree.Element(f"{{{namespace}}}instance", id="search-input:results:inline",
                                     src="jr://instance/search-input/results:inline")
            model.insert(1, instance)
            model.append(etree.Element(f"{{{namespace}}}setvalue", ref="/data/case_name", event="xforms-ready",
                                       value=f"if(count(instance('search-input:results:inline')/input/field) > 0, {FIELD}, '')"))

        if reads_search:
            ops.set_form_source(author, app_id, 1, 0, search_start, what="use the Search answer when it exists")
        opened = vellum.fresh_open_and_save(editor_driver, unit, app_id, registration)
        assert opened.loaded and opened.saved, (opened.load_error, opened.save_refusal, opened.form_errors)
        with project.released(formplayer_runner) as served:
            with served.run("own-search-registration"):
                web = apps.web(formplayer_runner, served)
                own, name = _open_registration_from_an_empty_search(web, prefilled=reads_search)
                if not reads_search:
                    assert name.get("answer") in (None, ""), name
                done = web.submit(own["session_id"], {name["ix"]: "Name from the empty Search"})
                assert done["status"] == "success", done
                (receipt,) = served.hq.submissions
                assert etree.fromstring(receipt.instance).findtext(".//{*}create/{*}case_name") == "Name from the empty Search"
            with served.run("shared-registration-without-search"):
                before = len(served.hq.submissions)
                web = apps.web(formplayer_runner, served)
                home = web.navigate([])
                commands = [command["displayText"] for command in home["commands"]]
                result = web.navigate([str(commands.index("All patients"))])
                evidence("registration-second-list", {"home": home, "result": result})
                assert screen_kind(result) == "entities" and len(result["actions"]) == 1, result
                form = web.navigate([*result["selections"], "action 0"])
                evidence("registration-second-form", {"form": form, "asked": _asked(served)})
                if reads_search:
                    assert screen_kind(form) == "notification", form
                    assert "Instance referenced by instance(search-input:results:inline)/input/field has not been loaded" in form["exception"], form
                    assert len(served.hq.submissions) == before
                    return
                assert screen_kind(form) == "form" and form["title"] == "Register patient", form
                (name,) = [node for node in form["tree"] if node.get("caption") == "Name"]
                assert name.get("answer") in (None, ""), name
                done = web.submit(form["session_id"], {name["ix"]: "Name from the other list"})
                assert done["status"] == "success", done
                (receipt,) = served.hq.submissions[before:]
                assert etree.fromstring(receipt.instance).findtext(".//{*}create/{*}case_name") == "Name from the other list"


@pytest.mark.parametrize("entry", ["basic", "advanced"])
def test_a_list_button_updates_the_selected_household_and_a_second_button_creates_the_member(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence, entry
):
    case_ns = "{http://commcarehq.org/case/transaction/v2}"
    with apps.published(formplayer_documents[f"case-list-action-{entry}"], core_runner) as published:
        with apps.served(published, formplayer_runner) as served:
            records = {}
            for index, title in [("2", "Edit household"), ("1", "Register household and member")]:
                with served.run(title):
                    web = apps.web(formplayer_runner, served)
                    parents = web.navigate([index])
                    assert screen_kind(parents) == "entities", parents
                    assert any(row["id"] == "household-2" for row in parents["entities"]), parents
                    members = web.navigate([*parents["selections"], "household-2"])
                    assert screen_kind(members) == "entities" and len(members["actions"]) == 1, members
                    form = web.navigate([*members["selections"], "action 0"])
                    assert screen_kind(form) == "form" and form["title"] == title, form
                    answers = {node["ix"]: node["caption"] for node in form["tree"] if node["type"] == "question"}
                    posted = len(served.hq.submissions)
                    result = web.submit(form["session_id"], answers)
                    assert result["status"] == "success", result
                    (saved,) = served.hq.submissions[posted:]
                    cases = list(etree.fromstring(saved.instance).iter(f"{case_ns}case"))
                    records[title] = [row.attrib["case_id"] for row in cases]
                    if index == "2":
                        assert records[title] == ["household-2"], records
                        assert cases[0].findtext(f"{case_ns}update/{case_ns}last_note") == "Note"
                        assert cases[0].find(f"{case_ns}create") is None
                    else:
                        types = {row.findtext(f"{case_ns}create/{case_ns}case_type"):row.attrib["case_id"] for row in cases}
                        assert set(types) == {"household","person"}, types
                        assert types["person"] in result["nextScreen"]["selections"], result
                        # The return opens the members of the household the form created, not the one chosen
                        # before the list (``workflow.py::_find_best_match`` keys the household datum to it).
                        assert types["household"] in result["nextScreen"]["selections"], result
                        assert "household-2" not in result["nextScreen"]["selections"], result
            evidence("list-action-records", records)


def _could_not_select(screen, case_id):
    message = (screen.get("notification") or {}).get("message") or screen.get("exception") or ""
    return screen_kind(screen) != "form" and f"Could not select case {case_id}" in message


def _search_exchanges(served):
    return [query.url_name for query in served.hq.exchanges if query.url_name in (*SEARCH_VIEWS, "case_fixture")]


def test_the_visit_after_registration_reads_the_starting_search_formplayer_kept(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """Formplayer keeps each search's results for the worker by its request (``CaseSearchHelper.getCacheKey``:
    the user, the URL and every parameter) and a replay reads them without asking HQ (``autoAdvanceSession``:
    ``skipCache`` is false where the address goes on past the query; ``getExternalRoot`` posts only on a miss).
    The only results a form's end lets go are those of the query steps its own frame held
    (``MenuSessionRunnerService.clearVolatiles``). Contract: where the worker ran the Search screen as it starts
    before searching again and registering, Visit's replay of the starting search reads the results that first
    run kept, which lack the new patient, so Formplayer asks HQ no third search, opens no form and answers
    "Could not select case". Plausible failure: a replay that searches again, which would make Preview's fresh
    run the native one."""
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, "records")
        with project.released(formplayer_runner) as served, served.run("start-then-register"):
            web = apps.web(formplayer_runner, served)
            question = web.navigate(SEARCH)
            assert screen_kind(question) == "query", question
            everyone = web.navigate(SEARCH, query_data=_query_data(question["queryKey"], {}))
            assert screen_kind(everyone) == "entities" and len(everyone["entities"]) == 3, everyone
            case_id, returned = _register_from_an_empty_search(web, served, prefilled=False)
            assert screen_kind(returned) == "commands" and case_id in returned["selections"], returned
            visit = web.navigate([*returned["selections"], "0"])
            evidence("kept-starting-search", {"caseId": case_id, "screen": visit, "asked": _asked(served)})
            assert _search_exchanges(served) == [
                "app_aware_remote_search", "app_aware_remote_search", "case_fixture",
            ], _asked(served)
            assert _could_not_select(visit, case_id), visit


def test_the_visit_after_registration_on_a_skip_to_results_menu_reads_its_kept_default_search(
    hq, formplayer_runner, editor_driver, formplayer_documents, evidence,
):
    """The same menu skipping to the results of its default search (``auto_launch``, ``default_search``). Opening
    the menu runs the default search, which sends no prompt's answer (``doQuery`` with ``isDefaultSearch``,
    ``RemoteQuerySessionManager.getRawQueryParams(true)``), and Formplayer keeps its results. The worker searches
    again by name (the client's Search beside the list, ``force_manual_search``), finds nothing and registers.
    Contract: Visit's replay is the default search again, with the same request, so it reads the results the menu
    opened on, which lack the new patient: no third search, no form, "Could not select case". Plausible failure:
    a replay that runs the default search afresh and opens Visit on the new patient."""
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases.empty_search import NAME_ROW
    from proof.matrix.bases.search import field, save_search
    from proof.webapps import hq as webapps_hq

    document = formplayer_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A") as project:
        _author_visit_after_registration(project, editor_driver, document, "records")
        unit = project.unit
        author = Authoring(unit, {}, registry.base(document.id).id, driver=editor_driver, operation=unit.operation)
        save_search(
            author,
            project.app_id,
            0,
            fields=[field("patient_name", "Patient name", exclude=True)],
            rows=[NAME_ROW],
            auto_launch=True,
            default_search=True,
            inline_search=True,
            step="search-skips-to-results",
        )
        with project.released(formplayer_runner) as served, served.run("default-then-register"):
            web = apps.web(formplayer_runner, served)
            opened = web.navigate(SEARCH)
            assert screen_kind(opened) == "entities" and len(opened["entities"]) == 3, opened
            searched = {
                opened["queryKey"]: {
                    "inputs": {"patient_name": "Empty search patient"},
                    "execute": True,
                    "force_manual_search": True,
                    "selections": SEARCH,
                }
            }
            results = web.navigate(SEARCH, query_data=searched)
            assert screen_kind(results) == "entities" and results["entities"] == [], results
            form = web.navigate([*results["selections"], "action 0"], query_data=searched)
            assert screen_kind(form) == "form" and form["title"] == "Register patient", form
            (name,) = [node for node in form["tree"] if node.get("caption") == "Name"]
            submitted = web.submit(form["session_id"], {name["ix"]: "Name on the case"})
            assert submitted["status"] == "success", submitted
            (receipt,) = served.hq.submissions
            case_ns = "{http://commcarehq.org/case/transaction/v2}"
            (created,) = etree.fromstring(receipt.instance).findall(f"{case_ns}case")
            case_id, returned = created.attrib["case_id"], submitted["nextScreen"]
            assert screen_kind(returned) == "commands" and case_id in returned["selections"], returned
            visit = web.navigate([*returned["selections"], "0"])
            evidence("kept-default-search", {
                "caseId": case_id,
                "screen": visit,
                "asked": _asked(served),
                "sentHq": [list(search.params) for search in served.hq.searches],
            })
            assert _search_exchanges(served) == [
                "app_aware_remote_search", "app_aware_remote_search", "case_fixture",
            ], _asked(served)
            assert _could_not_select(visit, case_id), visit
