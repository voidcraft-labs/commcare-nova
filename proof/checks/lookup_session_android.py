"""An Android list that failed while evaluating a lookup argument can now open.

The comparison reduces the exception to "raised" and each newly reachable walk to one added object.
Read those walks in full on both devices. Core on A still reached the list and its forms, so it supplies
the independent row order, cells and commands that Android must now show and follow.
"""

from itertools import pairwise

from proof.checks import android, connect_contexts, xpath_tree
from proof.checks.lookup_session_formplayer import lookup_detail, lookup_places, lookup_suites
from proof.checks.xform_parts import JAVA_TRIM


def _missing_session(raised, extras):
    """Core's XPathPathExpr.evalRaw, called from the device opening this detail's companion."""
    kind = "org.javarosa.xpath.XPathMissingInstanceException"
    if not isinstance(raised, dict) or raised.get("class") != kind:
        return False
    frames = [line.strip().partition("(")[0] for line in (raised.get("stack") or "").splitlines()]
    callout = "at org.commcare.suite.model.Callout.evaluate"
    setup = "at org.commcare.activities.components.EntitySelectCalloutSetup.buildCalloutIntent"
    if (callout, setup) not in pairwise(frames):
        return False
    for extra in extras:
        match xpath_tree.tree(extra.get("value", "")):
            case ("path", "SLASH", ("call", "instance", (("str", "commcaresession"),)), steps):
                if not steps or any(axis != "child" or predicates for _, axis, _, predicates in steps):
                    continue
                path = "/".join(step[2] for step in steps)
                if raised.get("message") == (
                    f'The instance "commcaresession" in expression "instance(commcaresession)/{path}" '
                    'used by "/" does not exist in the form. Please correct your form or application.'
                ):
                    return True
    return False


def _extras(suites, menu, forms, column):
    """Bind the failed argument to the lookup preserved by both installations."""
    lookups = []
    for side in ("A", "B", "local"):
        suite = suites[side]
        detail = lookup_detail(suite, menu, loaded=side != "A")
        if detail is None or str(len(detail.findall("field")) - int(side != "A")) != column:
            return []
        if [item.get("id") for item in suite.findall(f"menu[@id='{menu}']/command")] != forms:
            return []
        lookup = detail.find("lookup")
        lookups.append(({"auto_launch": "false", **lookup.attrib}, [(item.tag, dict(item.attrib)) for item in lookup]))
    if not lookups[0] == lookups[1] == lookups[2]:
        return []
    return [attrs for tag, attrs in lookups[0][1] if tag == "extra"]


def _texts(node):
    if isinstance(node, list):
        return [text for child in node for text in _texts(child)]
    if not isinstance(node, dict):
        return []
    return [node["text"]] if "text" in node else _texts(node.get("children", []))


def _failed(node):
    if isinstance(node, list):
        return any(_failed(item) for item in node)
    if not isinstance(node, dict):
        return False
    return any(key in node and node[key] is not None for key in (
        "raised", "error", "alert", "alertAfterChoice", "stopped",
    )) or any(_failed(value) for value in node.values())


def _completed(step, command, case, questions):
    form = step.get("form") or {}
    saved = form.get("saved") or {}
    # Forms.answer records the raw value Core accepted. StringWidget.getAnswer reads the
    # displayed value using Java String.trim(). Both must belong to the same question.
    seen = []
    for screen in form.get("screens", []):
        answered, shown = screen.get("answered") or [], screen.get("shown") or []
        if not shown or len(answered) != len(shown):
            return False
        for entry, widget in zip(answered, shown, strict=True):
            if widget.get("widget") != "StringWidget" or widget.get("reference") != entry.get("reference"):
                return False
            seen.append((entry.get("reference"), widget.get("text"), widget.get("required"),
                         entry.get("given"), widget.get("answer")))
    return (
        step.get("screen") == "FormEntryActivity"
        and step.get("session") == {"command": command, "selectedCase": case, "needed": None}
        and form.get("loaded") is True and form.get("ended") == "end" and form.get("finishShown") is True
        and seen == questions
        and saved.get("finishing") is True and saved.get("resultCode") == -1
        and saved.get("afterSend") == ["saved"]
        and [record.get("status") for record in saved.get("records", [])] == ["unsent"]
        and sum(item.get("id") == case for item in saved.get("cases", [])) == 1
    )


def _healthy(walks, menu, listing, questions, *, tablet):
    """Only the plain menu → list → selected case → form → home route witnessed by Core."""
    if _failed(walks):
        return False
    start = {"screen": "MenuActivity", "session": {"command": None, "needed": "COMMAND_ID"}, "chose": menu}
    session = {"command": menu, "datum": listing["datum"], "needed": "CASE_ID"}
    order = [row.get("caseId") for row in listing["rows"]]
    steps = walks[menu].get("steps") or []
    if len(steps) != 2 or steps[0] != start or steps[1].get("screen") != "EntitySelectActivity":
        return False
    shown = steps[1].get("list") or {}
    if (
        steps[1].get("session") != session or shown.get("order") != order or shown.get("count") != len(order)
        or _texts(shown.get("header", [])) != listing.get("headers")
        or [_texts(row) for row in shown.get("rows", [])] != [row.get("fields") for row in listing["rows"]]
    ):
        return False
    for case in order:
        path = f"{menu}/{android.CASE}{case}"
        selected = {"command": menu, "needed": "COMMAND_ID", "selectedCase": case}
        for command in (None, *questions):
            steps = walks[path if command is None else f"{path}/{command}"].get("steps") or []
            if len(steps) != (3 if command is None else 5) or steps[0] != start:
                return False
            choice = steps[1].get("list") or {}
            detail = choice.get("detail") or {}
            if (
                steps[1].get("screen") != "EntitySelectActivity" or steps[1].get("session") != session
                or choice.get("chose") != case or choice.get("finishing") is not True
                or not detail.get("confirm")
                or (detail.get("pane") != "right" if tablet else detail.get("finishing") is not True)
                or steps[2].get("screen") != "MenuActivity" or steps[2].get("session") != selected
            ):
                return False
            if command is None:
                offered = steps[2].get("menu") or {}
                items = [(item.get("kind"), item.get("id")) for item in offered.get("items", [])]
                if (offered.get("id") != menu or not detail.get("tabs")
                        or items != [("form", form) for form in questions]):
                    return False
            elif (
                steps[2].get("chose") != command or not _completed(steps[3], command, case, questions[command])
                or steps[4].get("screen") != "home" or steps[4].get("session") != start["session"]
            ):
                return False
    return True


def _branch(record, blobs, menu, *, submitted=()):
    if not record or not record.get("answer"):
        return {}
    app = blobs.get_json(record["answer"])
    if app.get("install") != android.INSTALLED or android.signed_in(str(app.get("signIn"))) != "Success":
        return {}
    if submitted:
        traffic = blobs.get_json(record["hq"]) if record.get("hq") else []
        sent = [item for item in traffic if item.get("walk") in submitted]
        if android.hq_refusals(sent) or any(item.get("raised") or not item.get("url") for item in sent):
            return {}
        # Android posts its log to the same receiver with force_logs on the original URL.
        # A delivery override can remove that query entirely. Count only the actual form.
        accepted = connect_contexts._receivers(sent)
        if accepted.keys() != submitted or any(len(targets) != 1 for targets in accepted.values()):
            return {}
    return {key: walk for key, walk in app.get("walks", {}).items() if key == menu or key.startswith(menu + "/")}


def _recovery(parts, blobs, menu, listing, questions, extras):
    a = (((parts.a or {}).get("hooks") or {}).get("served") or {}).get("A") or {}
    served = parts.b_aligned.get("served") or {}
    ordinary = ((parts.b or {}).get("proof4") or {}).get("served") or {}
    cases = {f"{menu}/{android.CASE}{row['caseId']}" for row in listing["rows"]}
    submitted = {f"{path}/{form}" for form in questions for path in cases}
    for device, delivered in (("android", "androidDelivered"), ("androidTablet", "androidDeliveredTablet")):
        before = _branch(a.get(device), blobs, menu)
        if set(before) != {menu} or set(before[menu]) != {"raised"}:
            return None
        if not _missing_session(before[menu]["raised"], extras):
            return None
        after = _branch((served.get("B") or {}).get(device), blobs, menu, submitted=submitted)
        local = _branch((served.get("local") or {}).get(delivered), blobs, menu, submitted=submitted)
        if set(after) != {menu, *cases, *submitted} or after != local:
            return None
        if ordinary and _branch(ordinary.get(device), blobs, menu, submitted=submitted) != after:
            return None
        if not _healthy(after, menu, listing, questions, tablet=device == "androidTablet"):
            return None
        if device == "android":
            phone = before, after
    return phone


def _core_route(runs, menu):
    """Follow the forms Core actually submitted on A through the first case on this list."""
    traces = [run["trace"] for run in runs if run.get("end") == "submitted" and len(run.get("trace", [])) == 4
              and run["trace"][0].get("chosen") == menu]
    if not traces:
        return None
    root, listing, offered, _ = traces[0]
    forms = [item.get("command") for item in offered.get("choices", [])]
    cases = [row.get("caseId") for row in listing.get("rows", [])]
    if (
        root.get("screen") != "menu" or root.get("root") != "root" or listing.get("screen") != "case-list"
        or listing.get("detail") != f"{menu}_case_short" or listing.get("datum") != "case_id"
        or not cases or not all(cases) or len(set(cases)) != len(cases)
        or offered.get("screen") != "menu" or offered.get("root") != menu or not forms or not all(forms)
        or len(traces) != len(forms)
    ):
        return None
    questions = {}
    for _, shown, choice, form in traces:
        if shown != listing or choice.get("root") != menu or form.get("screen") != "form":
            return None
        expected = []
        for item in form.get("events", []):
            if item.get("event") != "question":
                continue
            answer = item.get("answer")
            attempts = item.get("attempts") or []
            if (
                item.get("control") != "input" or item.get("dataType") != "text" or not item.get("path")
                or not isinstance(answer, str) or not answer.strip(JAVA_TRIM)
                or not attempts or attempts[-1].get("result") != "ok" or attempts[-1].get("value") != answer
            ):
                return None
            expected.append((item["path"], item.get("text"), item.get("required"), answer, answer.strip(JAVA_TRIM)))
        if not expected:
            return None
        questions[choice.get("chosen")] = expected
    if set(forms) != questions.keys():
        return None
    return listing, {form: questions[form] for form in forms}


def lookup_sites(document, records, name, differences, *, observed, local_files):
    """Recreate the exact phone differences only for whole, independently verified recoveries."""
    rows = [d for d in differences if d.check == "proof3" and d.artifact in (android.REPUBLISH, android.LOCAL)]
    if not any(d.before == "raised" and d.after == "MenuActivity | EntitySelectActivity" for d in rows):
        return {}
    parts, blobs = records.configurations[name], records.blobs
    baseline = (((parts.b_aligned or {}).get("sessions") or {}).get("baseline") or {}).get("trace")
    suites = lookup_suites(records, name, observed, local_files)
    if not baseline or suites.keys() != {"A", "B", "local"}:
        return {}
    runs = blobs.get_json(baseline).get("runs") or []
    found = {}
    for place in lookup_places(document):
        menu = "m" + place[1]
        route = _core_route(runs, menu)
        if not route:
            continue
        listing, questions = route
        extras = _extras(suites, menu, list(questions), place[-1])
        if not extras:
            continue
        recovered = _recovery(parts, blobs, menu, listing, questions, extras)
        if not recovered:
            continue
        before, after = ({"install": android.INSTALLED, "walks": walks} for walks in recovered)
        for artifact in (android.REPUBLISH, android.LOCAL):
            compared = android.app_differences(before, after, check="proof3", document=document.id, artifact=artifact)
            expected = {row.at: row for row in compared}
            actual = [row for row in rows if row.artifact == artifact and row.at in expected]
            if len(actual) == len(expected) and {row.at: row for row in actual} == expected:
                for at in expected:
                    found[artifact, at] = (*place[:-2], "lookup_extras")
    return found
