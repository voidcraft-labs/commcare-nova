"""Formplayer's rendering of the disclosed hidden field on a case list.

CommandListResponseBean and the Core runner's SessionOp both enumerate MenuScreen.getMenuDisplayables().
Join the worker's choice to Core's command and selected short detail on each installation independently.
EntityListResponse.processHeader delegates to Core's EntityListSubscreen.getHeaders. Its getWidthHint uses
the header's explicit integer width, otherwise SCREEN_WIDTH (100) divided by *all* fields, including hidden
ones. Style(DetailField) reads the template width separately.
"""

from proof.checks import changes, served
from proof.checks.compare.json_tree import compare_json
from proof.checks.compare.xml_tree import XmlNotWellFormed, parse_xml
from proof.observe.record import canonical


def lookup_places(document):
    """A column and the arguments of that very list must both be disclosed."""
    change = changes.LOOKUP_SESSION_COLUMN
    if getattr(document, "hq_authored", False):
        declared = dict(document.first_publish_places).get(change, ())
    elif change in getattr(document, "next_publish", ()):
        declared = document.lookup_session_column_places
    else:
        return set()
    places = {tuple(changes.unescaped(place)) for place in declared}
    return {
        place for place in places
        if len(place) == 6 and place[0] == "menu" and place[1].isdigit()
        and place[2:5] == ("case_details", "short", "columns") and place[5].isdigit()
        and (*place[:4], "lookup_extras") in places
    }


def _states(parts):
    hook = ((parts.a or {}).get("hooks") or {}).get("served") or {}
    aligned = (parts.b_aligned or {}).get("served") or {}
    if not hook.get("served") or aligned.get("refused"):
        return {}
    return {"A": hook.get("A"), "B": aligned.get("B"), "local": aligned.get("local")}


def lookup_suites(records, name, observed, local_files):
    """The suites the served readers actually installed, shared with the Android check."""
    files = {
        "A": observed.a.build.files if observed.a else None,
        "B": observed.b_aligned.files if observed.b_aligned else None,
        "local": local_files,
    }
    suites = {}
    for side, state in _states(records.configurations[name]).items():
        content = (files[side] or {}).get("suite.xml")
        if not content or not state or state.get("releaseDiffers"):
            continue
        try:
            suite = parse_xml(content)
        except XmlNotWellFormed:
            continue
        if suite.tag == "suite":
            suites[side] = suite
    return suites


def lookup_detail(suite, menu, *, loaded):
    """Each offered command must open this same short detail, under the same session scope."""
    menus = [node for node in suite.findall("menu") if node.get("id") == menu]
    details = [node for node in suite.findall("detail") if node.get("id") == menu + "_case_short"]
    if (
        len(menus) != 1 or menus[0].get("root", "root") != "root"
        or menus[0].find("instance[@id='commcaresession']") is not None
        or len(details) != 1 or len(details[0].findall("lookup")) != 1 or details[0].find("lookup/extra") is None
    ):
        return None
    commands = [node.get("id") for node in menus[0].findall("command")]
    if not commands or not all(commands) or len(set(commands)) != len(commands):
        return None
    for command in commands:
        entries = [entry for entry in suite.findall("entry")
                   if any(node.get("id") == command for node in entry.findall("command"))]
        if len(entries) != 1:
            return None
        datums = entries[0].findall("session/datum")
        instances = entries[0].findall("instance[@id='commcaresession']")
        if (
            len(datums) != 1 or datums[0].get("id") != "case_id"
            or datums[0].get("detail-select") != details[0].get("id")
            or [node.get("src") for node in instances] != (["jr://instance/session"] if loaded else [])
        ):
            return None
    fields = details[0].findall("field")
    if loaded and (not fields or not changes.lookup_session_field(fields[-1], changes.LOOKUP_SESSION_EXPRESSION)):
        return None
    return details[0]


def _selected(steps, core):
    """A direct root choice. An ambiguous menu, command or selected detail cannot locate a column."""
    chooser, listing = steps[:2]
    root = chooser.get("response") or {}
    response = listing.get("response") or {}
    selected = (listing.get("request") or {}).get("selections") or []
    if (
        (chooser.get("request") or {}).get("selections") != [] or root.get("selections") != []
        or root.get("type") != "commands" or response.get("type") != "entities"
        or response.get("selections") != selected or len(selected) != 1 or response.get("usesCaseTiles") is not False
    ):
        return None
    commands = root.get("commands") or []
    names = [item.get("displayText") for item in commands]
    if (not all(names) or len(set(names)) != len(names)
            or [item.get("index") for item in commands] != list(range(len(names)))):
        return None
    matches = set()
    for run in core.get("runs") or ():
        trace = run.get("trace") or ()
        if len(trace) < 2:
            continue
        menu, screen = trace[:2]
        choices = menu.get("choices") or []
        if (menu.get("screen") != "menu" or menu.get("root") != "root"
                or [choice.get("text") for choice in choices] != names):
            continue
        for index, choice in enumerate(choices):
            command = choice.get("command")
            if selected == [str(index)] and command and menu.get("chosen") == command:
                if (response.get("menuTitle") != names[index] or screen.get("screen") != "case-list"
                        or screen.get("datum") != "case_id" or screen.get("detail") != command + "_case_short"):
                    return None
                matches.add(command)
    return next(iter(matches)) if len(matches) == 1 else None


def _widths(suite, command, generated):
    """Only plain, unambiguous short details. Keep authored widths even when equal to the old default."""
    detail = lookup_detail(suite, command, loaded=generated)
    if detail is None:
        return None
    fields = detail.findall("field")
    widths = []
    for field in (fields[:-1] if generated else fields):
        headers = field.findall("header")
        if len(headers) != 1:
            return None
        width = headers[0].get("width")
        if width is None:
            widths.append(None)
        else:
            # Admit only explicit integer hints which Core's Integer.parseInt can read.
            if not width.isascii() or not width.removeprefix("-").isdecimal():
                return None
            if len(width) > 11 or not -(2**31) <= int(width) < 2**31:
                return None
            widths.append(int(width))
    return widths


# EntityListResponse.processStyles, processEndpointActions and toEntityBean project one value per field.
# Core's NodeEntityFactory leaves a missing alt text null, and the generated template evaluates to "".
HIDDEN = {
    "displayFormat": None, "fontSize": 0, "horizontalAlign": None, "showBorder": False,
    "showShading": False, "verticalAlign": None, "widthHint": 0,
}


def _expanded(response, widths):
    count = len(widths)
    cells = response.get("entities")
    if not isinstance(cells, dict) or not cells or not all(cells):
        return None
    vectors = [response.get(key) for key in ("headers", "styles", "endpointActions")]
    vectors.extend(row.get(key) for row in cells.values() for key in ("data", "altText"))
    if not all(isinstance(values, list) and len(values) == count for values in vectors):
        return None
    # Compare as JSON throughout. Python alone equates False and 0.
    if canonical(response.get("widthHints")) != canonical([100 // count if w is None else w for w in widths]):
        return None
    return {
        **response,
        "headers": [*response["headers"], ""],
        "styles": [*response["styles"], HIDDEN],
        "endpointActions": [*response["endpointActions"], None],
        "widthHints": [100 // (count + 1) if w is None else w for w in widths] + [0],
        "entities": {
            key: {**row, "data": [*row["data"], ""], "altText": [*row["altText"], None]}
            for key, row in cells.items()
        },
    }


def lookup_sites(document, records, name, differences, *, observed, local_files):
    """Only the exact response differences for a proved append, including the original case IDs and order."""
    places = lookup_places(document)
    sides = {"formplayer@B": "B", "formplayer@local.ccz": "local"}
    selected = [d for d in differences if d.artifact in sides]
    if not places or not selected:
        return {}
    suites = lookup_suites(records, name, observed, local_files)
    parts = records.configurations[name]
    sessions = (parts.b_aligned or {}).get("sessions") or {}
    traces = {}
    for side, state in _states(parts).items():
        if side not in suites:
            continue
        fp = (state.get("formplayer") or {}).get("trace")
        core = (sessions.get({"A": "baseline", "B": "b", "local": "local"}[side]) or {}).get("trace")
        if fp and core:
            runs = served.comparable_trace(records.blobs.get_json(fp)).get("runs") or []
            traces[side] = runs, records.blobs.get_json(core)
    if "A" not in traces:
        return {}
    found = {}
    runs, core = traces["A"]
    for artifact, side in sides.items():
        if side not in traces:
            continue
        others, other_core = traces[side]
        for index, (old, new) in enumerate(zip(runs, others, strict=False)):
            at = f"/runs/{index}/steps/1/response"
            rows = [d for d in selected if d.artifact == artifact and d.at.startswith(at + "/")]
            before, after = old.get("steps") or [], new.get("steps") or []
            if not rows or min(len(before), len(after)) < 2:
                continue
            command = _selected(before, core)
            if not command or command != _selected(after, other_core) or before[1]["request"] != after[1]["request"]:
                continue
            widths = _widths(suites["A"], command, False)
            if not widths or widths != _widths(suites[side], command, True):
                continue
            place = (*changes.detail_place(command + "_case_short"), "columns", str(len(widths)))
            if place not in places:
                continue
            response = before[1]["response"]
            expected = _expanded(response, widths)
            if expected is None or canonical(expected) != canonical(after[1]["response"]):
                continue
            wanted = compare_json(
                response, expected, check="proof3", document=document.id, artifact=artifact,
                data_maps=served.TRACE_DATA_MAPS, root_path="/runs/*/steps/*/response", root_at=at,
            )
            actual = {d.at: d.as_json() for d in rows}
            if len(rows) == len(wanted) and canonical(actual) == canonical({d.at: d.as_json() for d in wanted}):
                found.update({(artifact, d.at): place for d in rows})
    return found
