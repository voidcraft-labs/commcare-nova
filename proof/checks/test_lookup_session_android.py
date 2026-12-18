"""A raised menu and whole added walks need proof of the cause and every recovered choice."""

from dataclasses import replace
from types import SimpleNamespace

import pytest

from proof.checks import android, changes, lookup_session_android
from proof.observe.record import ConfigurationRecords, DocumentRecords

MENU = "m2"
CASE = "m2/@case:elm"
FORM = "m2/@case:elm/m2-f0"
OWNER = ("menu", "2", "case_details", "short", "lookup_extras")
SUITE = """<suite><detail id="m2_case_short">
    <lookup action="find"><extra key="user" value="instance('commcaresession')/session/context/userid"/></lookup>
    <field/>{column}</detail>
    <menu id="m2"><command id="m2-f0"/></menu>
    <entry><command id="m2-f0"/>{instance}
    <session><datum id="case_id" detail-select="m2_case_short"/></session></entry></suite>"""
COLUMN = """<field><header width="0"><text/></header><template width="0"><text>
    <xpath function="$calculated_property"><variable name="calculated_property">
    <xpath function="substr(instance('commcaresession')/session/context/userid, 0, 0)"/>
    </variable></xpath></text></template></field>"""
INSTANCE = '<instance id="commcaresession" src="jr://instance/session"/>'


def _recovered(tablet):
    initial = {"command": None, "needed": "COMMAND_ID"}
    start = {"screen": "MenuActivity", "session": initial, "chose": MENU}
    select = {"screen": "EntitySelectActivity", "session": {"command": MENU, "needed": "CASE_ID", "datum": "case_id"}}
    listing = {**select, "list": {
        "order": ["elm"], "count": 1, "header": [{"text": "Name"}], "rows": [{"text": "Elm"}],
    }}
    detail = {"confirm": "Continue", **({"pane": "right"} if tablet else {"finishing": True})}
    chosen = {**select, "list": {"chose": "elm", "finishing": True, "detail": detail}}
    view = {"screen": "MenuActivity", "session": {"command": MENU, "needed": "COMMAND_ID", "selectedCase": "elm"}}
    menu = {**view, "menu": {"id": MENU, "items": [{"id": "m2-f0", "kind": "form"}]}}
    form = {
        "screen": "FormEntryActivity", "session": {"command": "m2-f0", "needed": None, "selectedCase": "elm"},
        "form": {
            "loaded": True, "ended": "end", "finishShown": True,
            "screens": [{
                "answered": [{"reference": "/data/note[1]", "given": "  visit  "}],
                "shown": [{"reference": "/data/note[1]", "text": "Note", "required": False,
                           "widget": "StringWidget", "answer": "visit"}],
            }],
            "saved": {
                "finishing": True, "resultCode": -1, "afterSend": ["saved"],
                "records": [{"status": "unsent"}], "cases": [{"id": "elm"}],
            },
        },
    }
    return {
        MENU: {"steps": [start, listing]},
        CASE: {"steps": [start, {**chosen, "list": {**chosen["list"], "detail": {**detail, "tabs": [{}]}}}, menu]},
        FORM: {"steps": [start, chosen, {**view, "chose": "m2-f0"}, form, {"screen": "home", "session": initial}]},
    }


def _judge(fault=""):
    places = ("/menu/2/case_details/short/columns/1", "/menu/2/case_details/short/lookup_extras")
    document = SimpleNamespace(id="example", hq_authored=True, first_publish_places=[
        (changes.LOOKUP_SESSION_COLUMN, places[:1] if fault == "missing disclosure" else places),
    ])
    records = DocumentRecords(document.id, "corpus")
    blobs = records.blobs
    core = {"end": "submitted", "trace": [
        {"screen": "menu", "root": "root", "chosen": MENU},
        {"screen": "case-list", "detail": "m2_case_short", "datum": "case_id", "headers": ["Name"],
         "rows": [{"caseId": "elm", "fields": ["Elm"]}]},
        {"screen": "menu", "root": MENU, "chosen": "m2-f0", "choices": [{"command": "m2-f0"}]},
        {"screen": "form", "events": [{
            "event": "question", "path": "/data/note[1]", "text": "Note", "required": False,
            "dataType": "text", "control": "input", "answer": "  visit  ",
            "attempts": [{"result": "ok", "value": "  visit  "}],
        }]},
    ]}
    if fault == "no accepted answer":
        core["trace"][3]["events"][0]["attempts"] = []
    raised = {
        "class": "org.javarosa.xpath.XPathMissingInstanceException",
        "message": 'The instance "commcaresession" in expression "instance(commcaresession)/session/context/userid" '
                   'used by "/" does not exist in the form. Please correct your form or application.',
        "stack": "at org.commcare.suite.model.Callout.evaluate(Callout.java:83)\n"
                 "at org.commcare.activities.components.EntitySelectCalloutSetup.buildCalloutIntent(Setup.java:105)",
    }
    if fault == "another expression":
        raised["message"] = raised["message"].replace("userid", "username")
    elif fault == "another exception":
        raised["class"] = "org.javarosa.xpath.XPathException"
    elif fault == "not a callout":
        raised["stack"] = "at other.Reader.evaluate"
    before, built = SUITE.format(column="", instance=""), SUITE.format(column=COLUMN, instance=INSTANCE)
    if fault == "already loaded":
        before = SUITE.format(column="", instance=INSTANCE)
    local = built
    if fault == "wrong detail":
        local = local.replace('detail-select="m2_case_short"', 'detail-select="m0_case_short"')
    elif fault == "wrong instance":
        local = local.replace("jr://instance/session", "jr://instance/casedb")
    elif fault == "visible field":
        local = local.replace('width="0"', 'width="10"')
    elif fault == "changed argument":
        local = local.replace('key="user"', 'key="worker"')
    observed = SimpleNamespace(
        a=SimpleNamespace(build=SimpleNamespace(files={"suite.xml": before})),
        b_aligned=SimpleNamespace(files={"suite.xml": built}),
    )
    post = {"method": "POST", "url_name": "receiver_post_with_app_id", "walk": FORM, "status": 201,
            "url": "https://example.org/receiver/@app/", "delivered": "/receiver/@build/"}
    traffic = [{**post, "url": post["url"] + "?force_logs=false"}]
    if fault != "log alone":
        traffic.append({**post, "status": 500 if fault == "refused" else 201})
    if fault == "duplicate form":
        traffic.append(post)

    def device(walks):
        app = {"install": "Installed", "signIn": "Success(worker)", "walks": walks}
        return {"answer": blobs.put_json(app), "hq": blobs.put_json(traffic)}

    old = device({MENU: {"raised": raised}})
    parts = ConfigurationRecords("minimum", {}, a={"hooks": {"served": {
        "served": True, "A": {"android": old, "androidTablet": old},
    }}})
    records.configurations[parts.name] = parts
    b, delivered = {}, {}
    for tablet, key in ((False, "android"), (True, "androidTablet")):
        walks = _recovered(tablet)
        form = walks[FORM]["steps"][3]["form"]
        if fault == "shared wrong row":
            walks[MENU]["steps"][1]["list"]["order"] = ["oak"]
        elif fault == "shared wrong cell":
            walks[MENU]["steps"][1]["list"]["rows"][0]["text"] = "Oak"
        elif fault == "shared wrong choice":
            walks[FORM]["steps"][1]["list"]["chose"] = "oak"
        elif fault == "unfinished":
            del walks[FORM]["steps"][-1]
        elif fault == "failed save":
            form["saved"]["resultCode"] = 0
        elif fault == "tablet alert" and tablet:
            form["screens"][0]["alert"] = {"title": "Failed"}
        elif fault == "wrong question":
            form["screens"][0]["shown"][0]["reference"] = "/data/other[1]"
        elif fault == "blank optional answer":
            form["screens"][0]["shown"][0]["answer"] = None
        elif fault == "changed input":
            form["screens"][0]["answered"][0]["given"] = "visit"
        elif fault == "wrong input binding":
            form["screens"][0]["answered"][0]["reference"] = "/data/other[1]"
        elif fault == "missing input":
            del form["screens"][0]["answered"]
        elif fault == "required instead":
            form["screens"][0]["shown"][0]["required"] = True
        elif fault == "lost walk":
            del walks[FORM]
        elif fault == "extra walk":
            walks[FORM + "/more"] = walks[FORM]
        b[key] = device(walks)
        if fault == "local disagrees":
            form["saved"]["cases"][0]["name"] = "Oak"
        delivered["androidDeliveredTablet" if tablet else "androidDelivered"] = device(walks)
    parts.b_aligned = {
        "served": {"B": b, "local": delivered},
        "sessions": {"baseline": {"trace": blobs.put_json({"runs": [core]})}},
    }
    if fault == "ordinary B disagrees":
        parts.b = {"proof4": {"served": {**b, "androidTablet": old}}}
    rows = android.configuration_behavior(document.id, android.walks_record(parts, blobs), menus={})
    if fault == "changed whole walk":
        rows = [replace(row, after={"raised": "other"}) if row.path == "/walks/*" else row for row in rows]
    unrelated = replace(rows[0], at="/walks/m20", path="/walks/*")
    found = lookup_session_android.lookup_sites(
        document, records, parts.name, [*rows, unrelated], observed=observed, local_files={"suite.xml": local},
    )
    return found, rows


def test_the_exception_and_every_new_case_and_form_have_exactly_one_owner():
    found, rows = _judge()
    assert len(rows) == 6
    assert found == {(d.artifact, d.at): OWNER for d in rows}


@pytest.mark.parametrize("fault", [
    "missing disclosure", "another expression", "another exception", "not a callout",
    "already loaded", "wrong detail", "wrong instance", "visible field", "changed argument", "refused",
    "shared wrong row", "shared wrong cell", "shared wrong choice", "unfinished", "failed save",
    "tablet alert", "wrong question", "lost walk", "extra walk", "local disagrees",
    "ordinary B disagrees", "changed whole walk", "log alone", "duplicate form",
    "blank optional answer", "changed input", "wrong input binding", "missing input", "required instead",
    "no accepted answer",
])
def test_a_raised_screen_and_whole_walk_additions_alone_do_not_prove_recovery(fault):
    found, rows = _judge(fault)
    assert rows and not found
