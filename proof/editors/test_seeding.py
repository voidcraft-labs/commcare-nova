"""A page's clock and randomness are fixed by its run's spec, and fixing them changes nothing an editor shows.

Contract (``driver/steps/page/seed.js``): a seeded page reads the HQ pin's
epoch from ``Date`` and draws ``Math.random`` and ``crypto.getRandomValues``
from a generator seeded by its run's spec, the same draws for the same seed
and others for another; timers and ``performance`` stay the browser's, and
the page keeps the API its origin gives it (no ``crypto.randomUUID``: the
origin is not a secure context). A seeded Vellum run, on a host loaded for
it or on the warm host, restarts the generator from its own seed as Vellum
starts (``steps/vellum/start.js``): it reads the epoch and its seed's first
draw (computed apart from the page, ``conftest.first_draw``), and an
unseeded run reads neither. Seeding is an input, not an observation:
every fixture view and form, run seeded and unseeded, records the same:
what the browser showed (every section's Save button and alerts, the page's
requests, errors, console errors and dialogs, Vellum's record of the form,
its save and its state after) and every request HQ answered with HQ's answer. The case management editor
uses the deprecated properties and the property descriptions dictionaries by case type, and the second by
property within a type. Their object order follows database queries without ordering
(``data_dictionary/util.py::get_case_property_deprecated_dict``, ``get_case_property_description_dict``), so
compare their keys by name. The plausible failures: a seed that never reaches the page
(the init script dropped on the reused page or the Vellum host, a warm
host's generator never restarted, a warm host of one seededness reused for
a run of the other), one that reaches it too late
(after the page's own scripts drew), a clock that freezes timers, a seed
that changes what a save sends, and a frozen clock that changes what a page
shows or asks (a debounce or an animation that never ends, which
``steps/page/seed.js`` describes).
"""

from __future__ import annotations

import html
import json
import re

import pytest

from proof.editors import pages, seeding, transcripts, vellum
from proof.editors.client import EditorDriver, PageResponse
from proof.editors.conftest import (
    TWO_LANGUAGE_APP,
    advanced_app,
    app_views,
    first_draw,
    publish_hq_app,
    suite_app,
    user_properties_form,
)
from proof.editors.hq import HQAnswers, request_digest, response_digest
from proof.editors.units import CheckUnit
from proof.editors.vellum import HOST_PAGE
from proof.hq import operations
from proof.hq.check import hq_check
from proof.hq.configuration import Configuration

CONFIGURATION = Configuration(privileges={"CLOUDCARE"})
USERCASE_CONFIGURATION = Configuration(privileges={"CLOUDCARE", "USERCASE"})

EPOCH = 1790374313000
DRAWS = """() => ({
    now: Date.now(),
    made: new Date().getTime(),
    random: [Math.random(), Math.random()],
    bytes: Array.from(crypto.getRandomValues(new Uint8Array(6))),
    randomUUID: typeof crypto.randomUUID,
    timerRan: null,
})"""
# A timer still runs on the browser's own clock: a zero-delay timeout fires.
TIMER = """() => new Promise((resolve) => setTimeout(() => resolve(true), 0))"""


def _nothing_from_hq(request):
    return PageResponse(404, [("Content-Type", "text/plain")], b"")


def _draws(driver, seed):
    run = driver.run(
        [
            {"goto": HOST_PAGE},
            {"waitFor": "document.readyState === 'complete' && !!window.proofVellumHost"},
            {"eval": DRAWS},
            {"eval": TIMER},
        ],
        answer=_nothing_from_hq,
        seed=seed,
    )
    draws = run["outcomes"][2]["value"]
    draws["timerRan"] = run["outcomes"][3]["value"]
    return draws


def test_a_seeded_page_reads_the_epoch_and_draws_from_its_seed():
    one = {"seed": "0123456789abcdef0123456789abcdef", "epoch": EPOCH}
    other = {"seed": "fedcba9876543210fedcba9876543210", "epoch": EPOCH}
    with EditorDriver() as driver:
        first, again, different = _draws(driver, one), _draws(driver, one), _draws(driver, other)
        unseeded, unseeded_again = _draws(driver, None), _draws(driver, None)
    assert first == again
    assert first["now"] == first["made"] == EPOCH
    assert different["now"] == EPOCH and different["random"] != first["random"] and different["bytes"] != first["bytes"]
    assert all(0 <= value < 1 for value in first["random"])
    assert unseeded["now"] != EPOCH and unseeded["random"] != unseeded_again["random"]
    assert first["randomUUID"] == unseeded["randomUUID"] == "undefined"
    assert first["timerRan"] is True and unseeded["timerRan"] is True


def _case_config_answer(body):
    """HQ's CaseType query, and each type's property query, leave dictionary order undefined. The editor indexes
    both dictionaries by name, so each is compared with its keys in order and everything else as HQ wrote it."""
    config = re.compile(rb'(<div data-name="case_config_options" data-value=")([^"]+)("></div>)')
    decoder = json.JSONDecoder()

    def ordered(match):
        text = html.unescape(match[2].decode())
        for name in ("propertyDescriptions", "deprecatedProperties"):
            key = f'"{name}": '
            at = text.find(key)
            if at < 0:
                continue
            start = at + len(key)
            value, end = decoder.raw_decode(text, start)
            if isinstance(value, dict):
                text = text[:start] + json.dumps(value, sort_keys=True) + text[end:]
        return match[1] + html.escape(text, quote=True).encode() + match[3]

    return config.sub(ordered, body)


def test_case_config_comparison_only_normalizes_dictionary_order():
    def page(value):
        escaped = html.escape(json.dumps(value), quote=True)
        return f'<div data-name="case_config_options" data-value="{escaped}"></div>'.encode()

    one = page({"deprecatedProperties": {"clinic": ["location", "staff"], "visit": []}, "questions": [1, 2]})
    reordered = page({"deprecatedProperties": {"visit": [], "clinic": ["location", "staff"]}, "questions": [1, 2]})
    changed = page({"deprecatedProperties": {"visit": [], "clinic": ["staff", "location"]}, "questions": [1, 2]})
    assert _case_config_answer(one) == _case_config_answer(reordered)
    assert _case_config_answer(one) != _case_config_answer(changed)
    assert _case_config_answer(one) != _case_config_answer(one.replace(b"[1, 2]", b"[2, 1]"))
    assert _case_config_answer(one.replace(b"case_config_options", b"other")) == one.replace(b"case_config_options", b"other")

    def described(descriptions):
        return page({"propertiesMap": {"b": ["x"], "a": ["y"]}, "propertyDescriptions": descriptions, "deprecatedProperties": {}})

    types = described({"clinic": {}, "visit": {"name": "", "plain": "a {brace} and a \"quote\""}})
    types_reordered = described({"visit": {"plain": "a {brace} and a \"quote\"", "name": ""}, "clinic": {}})
    described_otherwise = described({"clinic": {}, "visit": {"name": "", "plain": "another"}})
    assert _case_config_answer(types) == _case_config_answer(types_reordered)
    assert _case_config_answer(types) != _case_config_answer(described_otherwise)
    assert _case_config_answer(types) != _case_config_answer(types.replace(b"&quot;b&quot;: [&quot;x&quot;], &quot;a&quot;: [&quot;y&quot;]", b"&quot;a&quot;: [&quot;y&quot;], &quot;b&quot;: [&quot;x&quot;]"))


def _exchange(e):
    answer = e.response_digest
    if e.url_name == "view_form" and e.method == "GET" and e.response is not None:
        answer = response_digest(PageResponse(e.status, e.response_headers, _case_config_answer(e.response)))
    return (e.phase, e.method, e.url, request_digest(e.method, e.url, e.headers, e.body).hex(), answer)


def _answered(exchanges):
    """A run's exchanges in an order every run gives, as the lane's records order them
    (``proof.observe.proof4._answered_alike``): the page sends several reads at once as it loads, and they reach
    HQ in either order, so each run of reads no write or phase separates is put in an order of its own. A seeded
    and an unseeded run of a form's page recorded its build validation and the read beside it in either order,
    about once in four hundred runs on a busy box, and this test failed a whole lane for it."""
    from proof.observe.proof4 import _answered_alike

    return _answered_alike(exchanges, key=_exchange)


def _view_record(view):
    """What a view run records: what the browser showed (its outputs), and every request HQ answered and its answer."""
    return {"outputs": view.outputs, "exchanges": [_exchange(e) for e in _answered(view.exchanges)]}


def _vellum_record(run):
    """What a Vellum run records: its outputs (the parse's own scheduling left out, which depends on when HQ's
    data sources arrive: vellum._comparable_events), and every request HQ answered and its answer."""
    outputs = dict(run.outputs)
    outputs["after"] = {key: value for key, value in outputs["after"].items() if key != "events"}
    outputs["events"] = vellum._comparable_events(run.events)
    return {"outputs": outputs, "exchanges": [_exchange(e) for e in _answered(run.exchanges)]}


def _where_they_differ(seeded, unseeded):
    """Where a seeded and an unseeded run's exchanges differ, for a failure to say: each exchange the two did
    not make alike, with the request headers and the body that differ and where HQ's answers part."""
    from proof.editors.hq import request_headers

    found = []
    ours, theirs = _answered(seeded.exchanges), _answered(unseeded.exchanges)
    if len(ours) != len(theirs):
        found.append(f"{len(ours)} exchanges seeded, {len(theirs)} unseeded")
    for index, (a, b) in enumerate(zip(ours, theirs, strict=False)):
        if (a.phase, a.method, a.url) != (b.phase, b.method, b.url):
            found.append(f"exchange {index}: {a.phase} {a.method} {a.url} != {b.phase} {b.method} {b.url}")
            continue
        sent_a, sent_b = request_headers(a.headers), request_headers(b.headers)
        for name in sorted(set(sent_a) | set(sent_b)):
            if sent_a.get(name) != sent_b.get(name):
                found.append(
                    f"exchange {index} ({a.method} {a.url}) header {name}: {sent_a.get(name)!r} != {sent_b.get(name)!r}"
                )
        if a.body != b.body:
            found.append(f"exchange {index} ({a.method} {a.url}) body: {a.body!r:.400} != {b.body!r:.400}")
        if a.response_digest != b.response_digest:
            one, other = a.response or b"", b.response or b""
            at = next((i for i, pair in enumerate(zip(one, other, strict=False)) if pair[0] != pair[1]), None)
            at = min(len(one), len(other)) if at is None else at
            found.append(
                f"exchange {index} ({a.method} {a.url}) answer: status {a.status} != {b.status}, headers"
                f" {a.response_headers!r:.600} != {b.response_headers!r:.600}, bodies part at byte {at}:"
                f" {one[max(0, at - 80) : at + 160]!r} != {other[max(0, at - 80) : at + 160]!r}"
            )
    return "\n".join(found[:20])


def _seeded_and_unseeded(run):
    """``run(seeded)`` for both, each in a fork of the same state."""
    return {seeded: run(seeded) for seeded in (True, False)}


def _views_seeded_and_unseeded(driver, unit, specs):
    compared = 0
    for spec in specs:

        def view(seeded, spec=spec):
            variant = pages.ViewSpec(spec.view, spec.app_id, spec.target, spec.cookies, spec.sections, seeded)
            with unit.fork():
                return pages.run_view(driver, HQAnswers(unit.state, unit), variant, on_section=lambda _i: unit.fork())

        runs = _seeded_and_unseeded(view)
        assert runs[True].page_clock == seeding.epoch_ms() != runs[False].page_clock
        for seeded, unseeded in zip(runs[True].sections, runs[False].sections, strict=True):
            assert pages.section_differences(seeded, unseeded) == [], seeded.page.name
        differing = _where_they_differ(runs[True], runs[False])
        assert _view_record(runs[True]) == _view_record(runs[False]), f"{spec}\n{differing}"
        compared += len(spec.sections)
    return compared


def _forms_seeded_and_unseeded(driver, unit, forms):
    """Every form unseeded, then every form seeded, each in a fork of the same state.

    The first seeded run loads the host afresh (the host's document was not
    seeded) and the rest reuse it, so seeded runs on a fresh host and on the
    warm host are both compared.
    """
    runs = {}
    for seeded in (False, True):
        for app_id, form_id, lang in forms:
            with unit.fork():
                runs[seeded, form_id] = vellum.open_and_save(
                    driver, HQAnswers(unit.state, unit), app_id, form_id, lang=lang, seeded=seeded
                )
    seeded_runs = [runs[True, form_id] for _, form_id, _ in forms]
    # The rest reuse the host, or would but for its recycle period, and so at least two do.
    assert not seeded_runs[0].warm and all(run.warm or run.recycled for run in seeded_runs[1:])
    assert sum(run.warm for run in seeded_runs) >= len(forms) - 2
    for _, form_id, _ in forms:
        seeded, unseeded = runs[True, form_id], runs[False, form_id]
        assert seeded.saved and vellum.vellum_differences(seeded, unseeded) == [], form_id
        differing = _where_they_differ(seeded, unseeded)
        assert _vellum_record(seeded) == _vellum_record(unseeded), f"{form_id}\n{differing}"
        # The seeded run's page read the epoch and its own seed's first draw as Vellum started; the seed is
        # its spec's. The unseeded run's read the browser's clock and randomness.
        assert seeded.seed == {"seed": transcripts.digest(seeded.spec)[:32], "epoch": seeding.epoch_ms()}
        assert (seeded.page_clock, seeded.page_draw) == (seeding.epoch_ms(), first_draw(seeded.seed["seed"]))
        assert unseeded.seed is None and unseeded.page_clock != seeding.epoch_ms()
        assert unseeded.page_draw != first_draw(seeded.seed["seed"])
    # Each run read a draw of its own: no two seeds, and no unseeded runs, drew alike.
    assert len({run.page_draw for run in runs.values()}) == len(runs)


@pytest.mark.under_determinism
def test_seeded_and_unseeded_runs_record_the_same_on_every_fixture(hq, core_runner, editor_driver):
    """Every fixture view (basic and advanced modules, case search, UI translations, a second display language,
    user properties) and their forms in Vellum, seeded and unseeded: the same outputs and the same HQ exchanges."""
    sections = 0
    with hq_check(CONFIGURATION) as (state, _):
        unit = CheckUnit(state)
        suite = operations.held_app(state, suite_app(state))
        advanced = operations.held_app(state, advanced_app(state))
        bilingual = operations.held_app(state, publish_hq_app(state, TWO_LANGUAGE_APP))
        specs = (
            app_views(state, suite)
            + app_views(state, advanced, modules={1}, forms={(1, 0)})
            + app_views(state, bilingual, cookies={"lang": "es"})
        )
        sections += _views_seeded_and_unseeded(editor_driver, unit, specs)
        _forms_seeded_and_unseeded(
            editor_driver,
            unit,
            [
                (suite._id, suite.modules[0].forms[0].unique_id, None),
                (suite._id, suite.modules[0].forms[1].unique_id, None),
                (advanced._id, advanced.modules[1].forms[0].unique_id, None),
                (bilingual._id, bilingual.modules[0].forms[0].unique_id, "es"),
            ],
        )
    with hq_check(USERCASE_CONFIGURATION) as (state, _):
        unit = CheckUnit(state)
        app_id, form_id = user_properties_form(state)
        spec = pages.ViewSpec("view_form", app_id, form_id, sections=(pages.USER_PROPERTIES,))
        sections += _views_seeded_and_unseeded(editor_driver, unit, [spec])
    names = {page.name for spec in specs for page in spec.sections} | {pages.USER_PROPERTIES.name}
    assert names == {page.name for page in pages.PAGES} - {pages.CASE_SEARCH.name}, names
    assert sections >= 20, sections
