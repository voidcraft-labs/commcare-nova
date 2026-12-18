"""The value expectations written by hand for each base hold the rules that make them positive controls.

Each base holds ``proof/matrix/hand/<base>/expectations.json`` and the
``restore.xml`` its expectations run over, written by hand from what the
base's builder authors and never from a reading. A focused expectation can
use a second restore file named restore-*.xml in the same directory. An expectation is
``proof/targeted/expected.ts::Expectation`` less ``export``, with ``form`` as
HQ's ``{menu, form}``, and ``entry`` and ``exports`` beside it. The rules,
each failing by base with what is missing:

1. the restore parses; a form's expectation gives every datum HQ's build of
   the form reads from its session (``_session_datums``: a case the form
   creates, the worker's own case, the cases a several-case list chose); every
   datum value an expectation's session names is a case of the restore, but a
   case the form creates, which is one the restore lacks, and the worker's own
   case, which is its ``commcare-user`` case; a case list's values are
   expected only of a request that opens the list, a form's only of one that
   opens the form; every case type it writes is in the base's ``seed.json``
   catalog, and every property it writes is one the catalog gives the type
   (what the app's forms write) or one a form of the app loads into a
   question for it (a ``case_preload`` or an advanced load's ``preload``), so
   a hand restore cannot drift from its app. A list runs on the local archive
   alone or as a first-publish pair on the installed HQ builds and local archive;
2. every form of the base has at least one expectation;
3. every HELD entry the base exhibits whose claim sits in a form
   (``form:<m>.<f>``) has an expectation naming it on that form;
4. every HELD entry the base exhibits whose claim sits in the app's JSON under
   a case list or a case detail has a ``caseList`` expectation naming it, run
   on the local archive, and the base is read under a declaration that
   includes Android. Two Web Apps-only shapes use their own native list
   observations: the unstated Visits filter and the 101-case flat close;
5. every first-publish id of the base whose entry holds a ``proof3`` row in
   ``proof/first-publish-changes.json`` has a ``<id>:before`` expectation run
   on A alone and an ``<id>:after`` one run on B and the archive, whose values
   differ, but for a row that names a media reference a trace read, a value
   a search sent HQ, the count of cases HQ answered a search with, a form's
   title, a menu's entry, a Web Apps home tile or a question's renamed image
   URL, a case list's headers and offered sorts, or an Android install and its
   missing-resource request.
   Proof 3 compares those screen and request differences directly (``_shows_a_value``);
6. a multi-select question an expression tests has an expectation answering
   it with two choices;
7. a base whose app holds more than one language is read under a declaration
   that includes Android.

Where a claim sits is read from the base's claim log, which the reader bundle
gives for its committed answers (``proof.matrix.lane_input``). The plausible
failures: a datum naming a case the restore lacks; a registration form's
expectation that gives no id for the case it creates, which Core raises on at
A; a hand restore writing a
property the app does not hold; a held entry with no value fixed by hand, in a
form or on a case list; a declared change with no before and after; a base of
several languages, or one with an Android case list expectation, read as Web Apps only.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from proof.matrix import lane_input
from proof.matrix.registry import BASES, HAND, HQ_APPS

PROOF = Path(__file__).resolve().parents[1]
ENTRIES = PROOF.parent / "lib" / "commcare" / "surface" / "entries"
FIRST_PUBLISH_CHANGES = PROOF / "first-publish-changes.json"
WEB_APPS_SEARCH_FILTER = PROOF / "webapps" / "fixtures" / "web-apps-search-filter.json"
BOUNDED_CLOSE_CASE_LIST = PROOF / "formplayer" / "fixtures" / "bounded-flat-close-case-list.json"
BOUNDED_CLOSE_MAXIMUM = "menus-and-case-lists/detail-max-select-value-for-flat-close"
UNRESTATED_SEARCH_FILTER = "case-search/case-list-filter-clause-the-search-does-not-restate"
CASE_XMLNS = "http://commcarehq.org/case/transaction/v2"
XFORMS = "http://www.w3.org/2002/xforms"
EXPORTS = ("A", "B", "local")


def _held_entries():
    found = set()
    for path in sorted(ENTRIES.glob("*.json")):
        if path.name == "gates.json":
            continue
        found.update(
            entry["id"] for entry in json.loads(path.read_text(encoding="utf-8")) if entry["disposition"] == "HELD"
        )
    return found


# The last step of a trace path that names a media reference Core read for a screen (a question's, a choice's or a
# menu entry's picture, sound or video), not a value.
MEDIA_REFERENCES = frozenset({"image", "audio", "video"})
# Trace paths to query and order values sent to HQ, on the Search step or its request.
SEARCH_REQUEST_PARAMS = frozenset({"_xpath_query", "commcare_sort"})
# The last step of a trace path that names how many cases HQ's search view answered one of a search's requests with
# (``.../requests/*/answered``, ``ProofSessionUtils.java``'s count of HQ's answer).
SEARCH_ANSWER = ("requests", "*", "answered")
# The last steps of a trace path that names a form step's title as Core read it from the form
# (``FormDef.getTitle``): the comparison keys a step's title by its screen, and a form's is ``title/form``.
FORM_TITLE = ("title", "form")
# A trace step's own screen text. A header-only difference is checked by the
# trace. A changed row still needs the list's value pair on all three builds.
SCREEN_ONLY = frozenset({"choices", "headers"})

# Core's form evaluation cannot see a missing Android install resource, a rendered menu icon, or the
# URL Web Apps displays for a renamed question image. Proof 3 verifies these native observations.
# An unclassified media change or install failure still needs its own review.
NATIVE_PICTURE_OBSERVATIONS = {
    ("webapps@B", "/runs/*/screens/*/form/questions/*/media/*/src:renamed-file", "changed"),
    ("formplayer@B", "/runs/*/steps/*/response/commands/*/imageUri:broken-picture", "removed"),
    ("formplayer@local.ccz", "/runs/*/steps/*/response/commands/*/imageUri:broken-picture", "removed"),
    ("webapps@B", "/runs/*/screens/*/commands/*/image:broken-picture", "changed"),
    ("webapps@B", "/runs/*/screens/*/commands/*/icon:broken-picture", "changed"),
    ("android@A", "/hq/hqmedia_download/404/missing-required-picture", "error"),
    ("android@B", "/install:missing-required-picture", "changed"),
    ("android@local.ccz", "/install:missing-required-picture", "changed"),
}


def _native_screen_only(row):
    """Core evaluates a form on A and B. It never runs Web Apps' home, a native menu or media widget,
    or the installed app's list headers and sort chooser. A question's label and the instance it submits
    are available to evaluate even where the native reader is the only one with a registered row."""
    artifact, path = row.get("artifact", ""), row.get("path", "")
    if (artifact, path, row.get("kind")) in NATIVE_PICTURE_OBSERVATIONS:
        return True
    reader = artifact.partition("@")[0]
    steps = path.split("/")[1:]
    if steps:
        steps[-1] = steps[-1].partition(":")[0]
    if reader == "webapps":
        return steps == ["home", "releaseListed"] or (len(steps) == 3 and steps[:2] == ["home", "tiles"])
    if reader == "formplayer" and steps[:4] == ["runs", "*", "steps", "*"]:
        content = steps[4:]
        if content in (["response", "commands", "*", "displayText"], ["response", "headers", "*"]):
            return True
        query = content[2:] if content[:2] == ["response", "queryResponse"] else content[1:]
        if content[:1] == ["response"] and query in (["displays", "*", "groupKey"], ["groupHeaders", "*"]):
            # The Formplayer client uses these identities to group Search inputs; Core's form evaluator
            # never reads them. The paired native observation compares the heading value independently.
            return True
        tree = content[:2] == ["response", "tree"] or content[:1] == ["tree"]
        return tree and content[-1] in {"caption_image", "caption_audio", "caption_video"}
    if reader in ("android", "android-tablet") and steps[:5] == ["walks", "*", "steps", "*", "form"]:
        return steps[5:] in (
            ["formTitle"],
            ["FormEntryInstanceState.getDefaultFormTitle"],
            ["saved", "records", "*", "FormRecord.getDisplayName"],
        )
    if reader in ("android", "android-tablet") and steps[:5] == ["walks", "*", "steps", "*", "list"]:
        return steps[5:] in (["EntitySelectActivity.getSortOptionsList"], ["sorted", "*"])
    return False


def _shows_a_value(row):
    """Whether a ``proof3`` row names something Core's evaluate can fix by hand: anything but a media reference a
    trace read, a value a search sent HQ, the count of cases HQ answered a search's request with, or a form's title.
    Core's evaluate, which runs an expectation, answers expressions, answers and a case list's rows, reads no
    question's or menu's media, no form's title and sends no search (``proof/core/src/nova/proof/core/Evaluate.java``),
    so a change whose behavior is a media reference moving or going (``media-files-renamed``,
    ``broken-pictures-removed``), a value a search sends HQ (``search-today-device-day``,
    ``search-restates-list-filter``), the cases HQ's search answers it with (``search-restates-list-filter``, whose
    restated filter narrows HQ's answer to the cases the list keeps) or a form's title (``form-titles-written``), is
    shown before and after by proof 3's own comparison of A's trace with B's and the archive's, each side's
    reference, request, answer or title. A change to screen text alone (``SCREEN_ONLY``), the text
    of a menu's entry (``text-spaces-dropped``) or of a
    list's header (``sort-by-entry-with-a-blank-name-dropped``) is shown so too, each side's text."""
    if _native_screen_only(row):
        return False
    steps = row.get("path", "").split("/")
    search_request_parameter = (
        steps[1:5] == ["runs", "*", "trace", "*"]
        and steps[5:-2] in (["params"], ["requests", "*", "params"])
        and steps[-2] in SEARCH_REQUEST_PARAMS
        and steps[-1] == "*"
    )
    return (
        row.get("check") == "proof3"
        and steps[-1] not in MEDIA_REFERENCES
        and tuple(steps[-len(FORM_TITLE) :]) != FORM_TITLE
        and not search_request_parameter
        and tuple(steps[-len(SEARCH_ANSWER) :]) != SEARCH_ANSWER
        and not (steps[1:5] == ["runs", "*", "trace", "*"] and len(steps) > 5 and steps[5] in SCREEN_ONLY)
    )


def _proof3_changes():
    """The changes whose rows hold a ``proof3`` row a value expectation can show (``_shows_a_value``)."""
    if not FIRST_PUBLISH_CHANGES.is_file():
        return set()
    return {
        change["change"]
        for change in json.loads(FIRST_PUBLISH_CHANGES.read_text(encoding="utf-8"))
        if any(_shows_a_value(row) for row in change.get("rows") or [])
    }


def _restore_cases(text):
    """``{case id: (case type, {property})}`` of a restore's cases, parsed with lxml."""
    from lxml import etree

    root = etree.fromstring(text)
    cases = {}
    for case in root.iter(f"{{{CASE_XMLNS}}}case"):
        create = case.find(f"{{{CASE_XMLNS}}}create")
        case_type = create.findtext(f"{{{CASE_XMLNS}}}case_type") if create is not None else None
        update = case.find(f"{{{CASE_XMLNS}}}update")
        written = {etree.QName(child).localname for child in update} if update is not None else set()
        cases[case.get("case_id")] = (case_type, written)
    return cases


def _loaded_properties(app):
    """``{case type: {property}}`` each form of the app loads into a question by name: a basic form's
    ``case_preload`` of its menu's case type, and an advanced form's load (``load_update_cases``) of the load's own.
    HQ's property map counts a case's writes alone (``get_all_case_properties``, which ``seed.json``'s catalog is), so
    a property the app only reads is in no catalog and still one the app holds."""
    loaded = {}
    for module in app.get("modules", []):
        for form in module.get("forms", []):
            actions = form.get("actions") or {}
            preload = (actions.get("case_preload") or {}).get("preload") or {}
            if preload and module.get("case_type"):
                loaded.setdefault(module["case_type"], set()).update(preload.values())
            for load in actions.get("load_update_cases") or []:
                if load.get("case_type"):
                    loaded.setdefault(load["case_type"], set()).update((load.get("preload") or {}).values())
    return loaded


def _forms(app):
    return [(m, f) for m, module in enumerate(app.get("modules", [])) for f, _ in enumerate(module.get("forms", []))]


def _active(action):
    return ((action or {}).get("condition") or {}).get("type") in ("always", "if")


def _session_datums(app, m, f):
    """``{datum id: kind}``: each datum HQ's suite gives the form at ``(m, f)`` that HQ's build of the form reads
    from its session, beyond the case its menu selects. ``new`` is a case the form creates, whose id the suite
    computes with ``uuid()`` (``suite_xml/sections/entries.py::EntriesHelper.get_new_case_id_datums_meta``, named
    by ``models/forms.py::FormBase.session_var_for_action`` and ``form_actions.py::AdvancedOpenCaseAction.
    case_session_var``; one inside a repeat is the form's own ``uuid()``); ``worker`` is the worker's own case, for a
    form that loads or saves it (``get_extra_case_id_datums``, ``util.py::actions_use_usercase``), which
    ``xform.py::SESSION_USERCASE_ID`` reads; ``several`` is the cases a several-case list chose
    (``suite_xml/utils.py::get_select_chain_with_sessions``), whose instance the form declares
    (``xform.py::XForm._create_casexml``). Core raises on a form that reads a datum its session lacks, so a request
    that leaves one out asks a question of a form that cannot open."""
    module = app["modules"][m]
    form = module["forms"][f]
    actions = form.get("actions") or {}
    datums = {}
    if form.get("doc_type") == "Form":
        opens = _active(actions.get("open_case"))
        if opens:
            datums[f"case_id_new_{module['case_type']}_0"] = "new"
        for index, subcase in enumerate(actions.get("subcases") or []):
            if _active(subcase) and not subcase.get("repeat_context"):
                datums[f"case_id_new_{subcase['case_type']}_{index + (1 if opens else 0)}"] = "new"
        if (actions.get("usercase_update") or {}).get("update") or (actions.get("usercase_preload") or {}).get(
            "preload"
        ):
            datums["usercase_id"] = "worker"
    elif form.get("doc_type") in ("AdvancedForm", "ShadowForm"):
        for index, opened in enumerate(actions.get("open_cases") or []):
            if not opened.get("repeat_context"):
                datums[f"case_id_new_{opened['case_type']}_{index}"] = "new"
    if ((module.get("case_details") or {}).get("short") or {}).get("multi_select") and form.get("requires") == "case":
        datums["selected_cases"] = "several"
    return datums


def _languages(app):
    return list(app.get("langs") or [])


def _multi_selects_tested(app):
    """``[(m, f, path)]``: each multi-select question of a form that one of the form's own expressions reads, its
    path read over Core's tokens (``proof/rules/_xpath.py``)."""
    from lxml import etree

    from proof.rules import _xpath

    found = []
    attachments = app.get("_attachments") or {}
    for m, module in enumerate(app.get("modules", [])):
        for f, form in enumerate(module.get("forms", [])):
            source = attachments.get(f"{form.get('unique_id')}.xml")
            if not source:
                continue
            root = etree.fromstring(source.encode("utf-8"))
            refs = [select.get("ref") for select in root.iter(f"{{{XFORMS}}}select") if select.get("ref")]
            texts = [
                value
                for element in (*root.iter(f"{{{XFORMS}}}bind"), *root.iter(f"{{{XFORMS}}}setvalue"))
                for name, value in element.attrib.items()
                if name in ("relevant", "constraint", "calculate", "required", "value") and value
            ]
            for ref in refs:
                tested = False
                for text in texts:
                    tokens = _xpath.tokens(text) or ()
                    joined = "".join(token.text for token in tokens if token.kind in ("SLASH", "QNAME"))
                    if ref in joined:
                        tested = True
                        break
                if tested:
                    found.append((m, f, ref))
    return found


def _claim_records(text):
    """The claim log's records, one JSON object a line (``serializeClaimLog``)."""
    return [json.loads(line) for line in (text or "").splitlines() if line.strip()]


@pytest.fixture(scope="module")
def claim_logs():
    """Each committed base's claim log, read by the reader bundle over its retained answers, by base."""
    from proof.checks import readerbundle

    requests = [
        {"id": base.id, "mode": "claims", "input": lane_input.first_read_input(HQ_APPS / base.id, claims="full")}
        for base in BASES
        if (HQ_APPS / base.id / "base.json").is_file()
    ]
    answers = readerbundle.run_reader(requests) if requests else []
    return {answer["id"]: _claim_records(answer.get("claims")) for answer in answers}


def _pair_problems(expectations, changes):
    problems = []
    by_id = {expectation.get("id"): expectation for expectation in expectations}
    for change in sorted(changes):
        before, after = by_id.get(f"{change}:before"), by_id.get(f"{change}:after")
        if before is None or after is None:
            problems.append(f"the first-publish change {change} has no {change}:before and {change}:after pair")
            continue
        if before.get("exports") != ["A"] or sorted(after.get("exports") or []) != ["B", "local"]:
            problems.append(f"{change}:before runs on A alone and {change}:after on B and the archive")
        if any("caseList" in side.get("request", {}) for side in (before, after)):
            if any(before.get(key) != after.get(key) for key in ("entry", "form", "restore", "request")):
                problems.append(f"{change} must open the same list over the same cases before and after")
            # Additional assertions (such as the new field's width) do not
            # prove a difference at any location that both builds expose.
            old = {item["pointer"]: item["value"] for item in before["expect"]}
            new = {item["pointer"]: item["value"] for item in after["expect"]}
            if not any(old[key] != new[key] for key in old.keys() & new.keys()):
                problems.append(f"{change} must change a value at a shared list pointer")
        elif before.get("expect") == after.get("expect"):
            problems.append(f"{change}:before and {change}:after expect the same values")
    return problems


def _web_apps_search_filter_problems(app, listed):
    """Hold the Web Apps witness to the same stored list and Search clauses.

    The Web Apps suite opens this exact authored menu and the republish with
    the fixture, comparing the real HQ request and the rendered list.
    """
    from proof.observe.casedata import database_of_restore

    fixtures = WEB_APPS_SEARCH_FILTER.parent
    try:
        witness = json.loads(WEB_APPS_SEARCH_FILTER.read_text(encoding="utf-8"))
        (claim,) = [record for record in listed if record.get("where") == witness["source"]]
        menu = app["modules"][int(claim["where"].split("/")[2])]
        if witness["source"] != "/modules/2/case_details/short/filter":
            raise ValueError("the witness must open the Visits list")
        if witness["entry"] != UNRESTATED_SEARCH_FILTER or witness["menu"] != menu["name"]["en"]:
            raise ValueError("the witness must name the held Visits list filter")
        if witness["listFilter"] != menu["case_details"]["short"]["filter"]:
            raise ValueError("the witness must name the stored list filter")
        rows = [
            value["defaultValue"] for value in menu["search_config"]["default_properties"]
            if value["property"] == "_xpath_query"
        ]
        if rows != [json.dumps(witness["query"])]:
            raise ValueError("the witness must expect the distinct stored Search request")
        if witness["restore"] != "restore-search-filter.xml":
            raise ValueError("the witness must name its own restore")
        cases = database_of_restore((fixtures / witness["restore"]).read_bytes()).cases
        values = {
            case.case_id: (case.case_type, dict(case.properties).get("village"), dict(case.properties).get("standing"))
            for case in cases
        }
        if values != {
            "client-both": ("client", "north", "open"),
            "client-search-only": ("client", "north", "active"),
            "client-list-only": ("client", "south", "open"),
        } or witness["rows"] != ["client-both"]:
            raise ValueError("the witness must distinguish the rows each filter keeps")
    except (IndexError, KeyError, OSError, TypeError, ValueError) as error:
        return [f"the Web Apps Visits list witness is invalid ({error})"]
    return []


def _web_apps_bounded_close_problems(app, listed):
    """Tie Formplayer's case-list witness to the exact held source and limit."""
    try:
        witness = json.loads(BOUNDED_CLOSE_CASE_LIST.read_text(encoding="utf-8"))
        source = "/modules/0/case_details/short/max_select_value"
        (claim,) = listed
        if not (claim["where"] == witness["source"] == source
                and witness["entry"] == BOUNDED_CLOSE_MAXIMUM and witness["platform"] == "web-apps"):
            raise ValueError("the witness must name the held Web Apps case list")
        (menu,) = app["modules"]
        (form,) = menu["forms"]
        detail = menu["case_details"]["short"]
        if not (menu["name"]["en"] == witness["menu"] and form["name"]["en"] == witness["form"]
                and detail["multi_select"] is True and detail["auto_select"] is True
                and detail["max_select_value"] == witness["selectedCount"] == 101
                and witness["overflowCount"] == witness["selectedCount"] + 1
                and 0 < witness["pageSize"] < witness["selectedCount"]):
            raise ValueError("the witness must exercise the saved automatic list below and above its maximum")
    except (KeyError, OSError, TypeError, ValueError) as error:
        return [f"the Web Apps bounded case list witness is invalid ({error})"]
    return []


def _problems(base, claim_log, held, proof3):
    directory = HQ_APPS / base.id
    hand = HAND / base.id
    problems = []
    if not (directory / "app.json").is_file():
        return [f"proof/hq-apps/{base.id}/ holds no app.json; author the base and adopt what it wrote first"]
    app = json.loads((directory / "app.json").read_text(encoding="utf-8"))
    expected = json.loads((directory / "expected.json").read_text(encoding="utf-8"))
    seed = json.loads((directory / "seed.json").read_text(encoding="utf-8"))
    runs_only_on = expected["declaration"]["runsOnlyOn"]
    if not (hand / "expectations.json").is_file():
        problems.append(f"proof/matrix/hand/{base.id}/expectations.json is missing")
    if not (hand / "restore.xml").is_file():
        problems.append(f"proof/matrix/hand/{base.id}/restore.xml is missing")
    if problems:
        return problems
    expectations = json.loads((hand / "expectations.json").read_text(encoding="utf-8"))
    changes = set(expected.get("firstPublish") or []) & proof3
    paired = {f"{change}:{side}" for change in changes for side in ("before", "after")}

    # 1. Each restore against the expectations that use it and the shared seed.
    catalog = {entry["name"]: {prop["name"] for prop in entry["properties"]} for entry in seed["catalog"]}
    for case_type, loaded in _loaded_properties(app).items():
        if case_type in catalog:
            catalog[case_type] |= loaded
    restores = {"restore.xml": None}
    for expectation in expectations:
        restore = expectation.get("restore")
        if restore != "restore.xml" and not (
            isinstance(restore, str)
            and Path(restore).name == restore
            and restore.startswith("restore-")
            and restore.endswith(".xml")
        ):
            problems.append(f"{expectation.get('id')} names the restore {restore!r}; use restore.xml or restore-*.xml")
            continue
        restores.setdefault(restore, None)
    for restore in restores:
        try:
            restored_cases = _restore_cases((hand / restore).read_bytes())
        except Exception as error:  # noqa: BLE001 (any parse failure is the rule's)
            problems.append(f"{restore} does not parse ({error})")
            continue
        restores[restore] = restored_cases
        for case_id, (case_type, written) in sorted(restored_cases.items()):
            if case_type is not None and case_type not in catalog and case_type != "commcare-user":
                problems.append(f"{restore}'s case {case_id} is of the type {case_type}, which seed.json's catalog lacks")
            elif case_type in catalog and written - catalog[case_type]:
                problems.append(
                    f"{restore}'s case {case_id} writes {sorted(written - catalog[case_type])}, which seed.json gives"
                    f" {case_type} no property of"
                )
    for expectation in expectations:
        restore = expectation.get("restore")
        cases = restores.get(restore) if isinstance(restore, str) else None
        if cases is None:
            continue
        request = expectation.get("request") or {}
        data = (request.get("session") or {}).get("data") or {}
        form = expectation.get("form") or {}
        needed = (
            _session_datums(app, form["menu"], form["form"])
            if "caseList" not in request and (form.get("menu"), form.get("form")) in _forms(app)
            else {}
        )
        for datum, kind in sorted(needed.items()):
            if datum not in data:
                problems.append(
                    f"{expectation.get('id')} gives no {datum}, which HQ's build of form {form['menu']}.{form['form']}"
                    f" reads from its session ({kind})"
                )
        for datum, value in sorted(data.items()):
            kind = needed.get(datum)
            if kind == "several":
                if not isinstance(value, list) or not value or any(one not in cases for one in value):
                    problems.append(
                        f"{expectation.get('id')} names {value} for {datum}, which takes the cases restore.xml holds"
                        " that a several-case list chose, as a list"
                    )
            elif kind == "new":
                if not isinstance(value, str) or value in cases:
                    problems.append(
                        f"{expectation.get('id')} names {value} for {datum}, the case the form creates, which is"
                        " one id restore.xml holds no case of"
                    )
            elif kind == "worker":
                if not isinstance(value, str) or (cases.get(value) or (None,))[0] != "commcare-user":
                    problems.append(
                        f"{expectation.get('id')} names {value} for {datum}, which is the worker's own case"
                        " (commcare-user) restore.xml holds"
                    )
            elif not isinstance(value, str) or value not in cases:
                problems.append(
                    f"{expectation.get('id')} names {value} for {datum}, which restore.xml holds no case of"
                )
        opens_list = "caseList" in request
        for expect in expectation.get("expect") or []:
            if str(expect.get("pointer", "")).startswith("/caseList/") != opens_list:
                problems.append(
                    f"{expectation.get('id')} expects {expect.get('pointer')} of a request that"
                    f" {'opens a case list' if opens_list else 'opens the form'}, and Core's evaluate gives a case"
                    " list's values only where the request holds caseList, a form's only where it does not"
                )
        exports = expectation.get("exports", list(EXPORTS))
        if not set(exports) <= set(EXPORTS):
            problems.append(f"{expectation.get('id')} runs at {exports}, and an expectation runs at {list(EXPORTS)}")
        elif opens_list and exports != ["local"] and expectation.get("id") not in paired:
            problems.append(f"{expectation.get('id')} opens a list outside local without a first-publish pair")

    # 2. An expectation for every form.
    on = {}
    for expectation in expectations:
        form = expectation.get("form") or {}
        on.setdefault((form.get("menu"), form.get("form")), []).append(expectation)
    for m, f in _forms(app):
        if (m, f) not in on:
            problems.append(f"form {m}.{f} has no expectation")

    # 3 and 4. Each held entry the base exhibits, where its claim sits.
    for entry in sorted(set(base.exhibits) & held):
        places = {record.get("artifact") for record in claim_log if record.get("entry") == entry}
        for artifact in sorted(place for place in places if isinstance(place, str) and place.startswith("form:")):
            m, f = (int(part) for part in artifact.split(":", 1)[1].split("."))
            if not any(expectation.get("entry") == entry for expectation in on.get((m, f), [])):
                problems.append(f"the held entry {entry}, claimed in {artifact}, has no expectation on that form")
        listed = [
            record
            for record in claim_log
            if record.get("entry") == entry
            and record.get("artifact") == "app.json"
            and any(part in (record.get("where") or "") for part in ("/case_details/", "/case_list"))
        ]
        if listed:
            if base.id == "hq-search" and entry == UNRESTATED_SEARCH_FILTER and runs_only_on == "web-apps":
                problems.extend(_web_apps_search_filter_problems(app, listed))
                continue
            if base.id == "hq-bounded-flat-close" and entry == BOUNDED_CLOSE_MAXIMUM and runs_only_on == "web-apps":
                problems.extend(_web_apps_bounded_close_problems(app, listed))
                continue
            case_lists = [
                expectation
                for expectation in expectations
                if expectation.get("entry") == entry
                and "caseList" in (expectation.get("request") or {})
                and "local" in (expectation.get("exports") or [])
            ]
            if not case_lists:
                problems.append(f"the held entry {entry}, claimed on a case list, has no caseList expectation on local")
            if runs_only_on == "web-apps":
                problems.append(
                    f"the held entry {entry} is fixed on a case list, and the base is read as Web Apps only"
                )

    # 5. Every change a value can show, on all three exports.
    problems.extend(_pair_problems(expectations, changes))

    # 6. A multi-select an expression tests, answered with two choices.
    for m, f, path in _multi_selects_tested(app):
        answered = [
            expectation
            for expectation in on.get((m, f), [])
            for answer in ((expectation.get("request") or {}).get("answers") or [])
            if answer.get("path") == path and len(str(answer.get("value", "")).split()) >= 2
        ]
        if not answered:
            problems.append(f"the multi-select {path} of form {m}.{f} is tested and no expectation answers it twice")

    # 7. Several languages are read where an archive is made.
    if len(_languages(app)) > 1 and runs_only_on == "web-apps":
        problems.append(f"the app holds {_languages(app)}, and the base is read as Web Apps only")
    return problems


def test_each_bases_hand_written_expectations_hold_their_rules(claim_logs):
    held = _held_entries()
    proof3 = _proof3_changes()
    failing = {}
    for base in BASES:
        problems = _problems(base, claim_logs.get(base.id, []), held, proof3)
        if problems:
            failing[base.id] = problems
    assert not failing, "\n".join(f"{base_id}: {'; '.join(problems)}." for base_id, problems in sorted(failing.items()))


def test_a_change_shown_only_by_what_a_trace_read_or_a_search_sent_needs_no_value_pair():
    """Rule 5 asks a value pair only of a ``proof3`` row a value can show: not a media reference a trace read, nor a
    value a search sent HQ, which Core's evaluate never sends, nor the count of cases HQ's search view answered a
    request with; every other trace path still asks one. The plausible failure: a row of a search's request values
    (``search-today-device-day``) or of HQ's answer to it (``search-restates-list-filter`` on hq-search's run 3, HQ
    answering two clients before and one after, the one the list keeps on both) asking hq-search for a pair no
    expectation can hold, or the exemption reaching a row of the list a worker sees."""

    def row(path):
        return {"check": "proof3", "artifact": "trace@B", "path": path}

    assert not _shows_a_value(row("/runs/*/trace/*/params/_xpath_query/*"))
    assert not _shows_a_value(row("/runs/*/trace/*/requests/*/params/_xpath_query/*"))
    assert not _shows_a_value(row("/runs/*/trace/*/params/commcare_sort/*"))
    assert not _shows_a_value(row("/runs/*/trace/*/requests/*/params/commcare_sort/*"))
    assert _shows_a_value(row("/runs/*/trace/*/rows/*/fields/commcare_sort/*"))
    assert not _shows_a_value(row("/runs/*/trace/*/requests/*/answered"))
    # A step's own key of that name, not a request's answer, still asks one.
    assert _shows_a_value(row("/runs/*/trace/*/answered"))
    assert not _shows_a_value(row("/runs/*/trace/*/events/*/image"))
    # A form's title, which Core's evaluate never reads (``form-titles-written``).
    assert not _shows_a_value(row("/runs/*/trace/*/title/form"))
    assert _shows_a_value(row("/runs/*/trace/*/rows/*"))
    assert _shows_a_value(row("/runs/*/trace/*/params/case_type/*"))
    assert _shows_a_value(row("/runs/*/trace/*/submission/data/*[*]/text()"))
    assert not _shows_a_value({**row("/runs/*/trace/*/rows/*"), "check": "proof2"})


def test_a_change_shown_only_on_a_menu_or_a_lists_headers_needs_no_value_pair():
    """Proof 3 compares the menu and list header text directly. Rule 5 still requires the value pair
    for a question's choices, a case detail's headers and the fields of a list row."""

    def row(path):
        return {"check": "proof3", "artifact": "trace@B", "path": path}

    assert not _shows_a_value(row("/runs/*/trace/*/choices/*/text"))
    assert not _shows_a_value(row("/runs/*/trace/*/headers/*"))
    assert _shows_a_value(row("/runs/*/trace/*/events/*/choices/*/text"))
    assert _shows_a_value(row("/runs/*/trace/*/caseDetail/tabs/*/headers/*"))
    assert _shows_a_value(row("/runs/*/trace/*/rows/*/fields/*"))


def test_native_screen_differences_do_not_require_values_core_cannot_observe():
    def shown(reader, path):
        return _shows_a_value({"check": "proof3", "artifact": reader + "@B", "path": path, "kind": "changed"})

    assert not shown("webapps", "/home/tiles/incomplete")
    assert not shown("webapps", "/home/releaseListed")
    assert shown("webapps", "/runs/*/screens/*/form/label")
    assert not shown("webapps", "/runs/*/screens/*/form/questions/*/media/*/src:renamed-file")
    assert shown("webapps", "/runs/*/screens/*/form/questions/*/answer")
    assert not shown("formplayer", "/runs/*/steps/*/tree/*/caption_image:renamed-file")
    assert not shown("formplayer", "/runs/*/steps/*/response/commands/*/displayText:trimmed")
    assert not shown("formplayer", "/runs/*/steps/*/response/headers/*:trimmed")
    assert not shown("android", "/walks/*/steps/*/list/sorted/*:blank-sort-name")
    assert not shown("android", "/walks/*/steps/*/list/EntitySelectActivity.getSortOptionsList:blank-sort-name")

    assert not shown("android", "/walks/*/steps/*/form/formTitle:written-title")
    assert not shown("android", "/walks/*/steps/*/form/FormEntryInstanceState.getDefaultFormTitle:written-title")
    assert not shown("android", "/walks/*/steps/*/form/saved/records/*/FormRecord.getDisplayName:written-title")
    assert shown("android", "/walks/*/steps/*/form/saved/records/*/metaLocation:location")
    assert shown("android", "/walks/*/steps/*/list/sorted/*/rows/*/fields/*")
    assert shown("formplayer", "/runs/*/steps/*/response/commands/*/value")
    assert shown("formplayer", "/runs/*/steps/*/response/headers/*/value")
    assert shown("formplayer", "/runs/*/steps/*/response/tree/*/caption:filled")
    assert shown("android", "/walks/*/steps/*/form/screens/*/questions/*/text:filled")
    assert shown("formplayer", "/runs/*/steps/*/submissions/*/instance/data/meta[*]/location[*]:empty")
    assert shown("case_blocks", "/runs/*/cases/*/name")
    assert shown("trace", "/runs/*/trace/*/submission/data/nova_datetime_*[*]/text()")


def test_only_the_verified_browser_image_rename_needs_no_core_value_pair():
    src = "/runs/*/screens/*/form/questions/*/media/*/src"
    row = {"check": "proof3", "artifact": "webapps@B", "path": src + ":renamed-file", "kind": "changed"}
    assert not _shows_a_value(row)
    assert _shows_a_value({**row, "path": src})
    assert _shows_a_value({**row, "kind": "removed"})
    assert _shows_a_value({**row, "artifact": "webapps@local.ccz"})
    assert _shows_a_value({**row, "path": "/runs/*/screens/*/form/questions/*/answer"})


def test_a_missing_menu_picture_is_observed_on_its_native_widget_or_during_installation():
    def shown(artifact, path, kind):
        return _shows_a_value({"check": "proof3", "artifact": artifact, "path": path, "kind": kind})

    assert not shown("formplayer@local.ccz", "/runs/*/steps/*/response/commands/*/imageUri:broken-picture", "removed")
    assert not shown("webapps@B", "/runs/*/screens/*/commands/*/icon:broken-picture", "changed")
    assert not shown("android@B", "/install:missing-required-picture", "changed")
    assert not shown("android@A", "/hq/hqmedia_download/404/missing-required-picture", "error")
    assert shown("formplayer@B", "/runs/*/steps/*/response/commands/*/imageUri", "removed")
    assert shown("webapps@B", "/runs/*/screens/*/form/icon:broken-picture", "changed")
    assert shown("android@B", "/install", "changed")
    assert shown("android@A", "/install:missing-required-picture", "changed")
    assert shown("android@B", "/install:missing-required-picture", "error")
    assert shown("android@A", "/hq/hqmedia_download/403/missing-required-picture", "error")


@pytest.mark.parametrize("missing", ["B", "local"])
def test_a_before_and_after_pair_requires_the_republish_and_the_local_archive(missing):
    # The real French label is an A/B/local control even though only the native readers register its display.
    change = "blank-translations-filled"
    assert change in _proof3_changes()
    pair = json.loads((HAND / "hq-languages" / "expectations.json").read_text(encoding="utf-8"))
    assert not _pair_problems(pair, [change])
    after = next(expectation for expectation in pair if expectation["id"] == f"{change}:after")
    after["exports"].remove(missing)
    assert _pair_problems(pair, [change]) == [f"{change}:before runs on A alone and {change}:after on B and the archive"]


def test_a_list_pair_cannot_get_its_changed_row_from_a_different_list():
    change = "lookup-session-column-added"
    assert change in _proof3_changes()
    pair = json.loads((HAND / "hq-legacy-related-case-text" / "expectations.json").read_text(encoding="utf-8"))
    assert not _pair_problems(pair, [change])
    after = next(expectation for expectation in pair if expectation["id"] == f"{change}:after")
    after["request"]["session"]["command"] = "m1-f0"
    assert _pair_problems(pair, [change]) == [f"{change} must open the same list over the same cases before and after"]


def test_extra_list_assertions_alone_do_not_show_a_change():
    change = "lookup-session-column-added"
    pair = json.loads((HAND / "hq-legacy-related-case-text" / "expectations.json").read_text(encoding="utf-8"))
    before = next(expectation for expectation in pair if expectation["id"] == f"{change}:before")
    before["expect"] = [{"pointer": "/caseList/rows/0/caseId", "value": "patient-example"}]
    assert _pair_problems(pair, [change]) == [f"{change} must change a value at a shared list pointer"]
