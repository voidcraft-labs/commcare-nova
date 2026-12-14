"""An inactive Basic child allocates the ID used by a separate Save to Case create.

EntriesHelper.get_new_case_id_datums_meta supplies the episode ID even with
the condition Never. One link matches it automatically before a type change.
The other passes it explicitly after the form closes the episode. The guard
checks the ID and type. MenuSessionFactory.rebuildSessionFromFrame checks
the destination's open episodes again. Android follows the frame directly.
"""

import json
from dataclasses import replace
from functools import partial

from lxml import etree

from proof.core.artifacts import XFORMS
from proof.editors import pages, test_retained_case_links as links, vellum
from proof.editors.test_advanced_index_identifier import _worker_case, _worker_database
from proof.formplayer import apps, test_shared_entry_carried_case as carried
from proof.formplayer.hq import live_indices, serve
from proof.formplayer.test_form_link_unhanded_create import CASE_NS, SESSION, _frame
from proof.formplayer.walk import questions, screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_advanced import _source
from proof.matrix.bases.hq_case_management import _child
from proof.matrix.variants.questions import SESSION_INSTANCE, STC_CREATE, TRIM, _block, _with_blocks

HOME = "household-one"
FIRST, SECOND = "episode-one", "episode-two"
EPISODES = {FIRST, SECOND}
REVIEW = "Review"
REFER = "Refer"
NAME = "New episode"
NOTE = "Ready"
LABEL = "Referral note"
EDITED = "What should the household know?"
CHILD_ID = SESSION + "case_id_new_episode_0"
HELD_EPISODE = f"count(instance('casedb')/casedb/case[@case_id = {CHILD_ID} and @case_type = 'episode']) > 0"
LOOKUP = "instance('casedb')/casedb/case[@case_id = /data/referral_id and @case_type = 'household']/@case_id"
DATABASE = _worker_database(
    _worker_case(HOME, "household", "Household"),
    _worker_case(FIRST, "episode", "First episode"),
    _worker_case(SECOND, "episode", "Second episode"),
)


def _review(_root, form, *, closed):
    binds = [
        ("create/case_type", "calculate=\"'episode'\""),
        ("create/case_name", f'calculate="replace(/data/episode_name, {TRIM})"'),
        ("create/owner_id", f'calculate="replace(/data/meta/userID, {TRIM})"'),
    ]
    if not closed:
        binds.append(("update/case_type", "calculate=\"'reviewed'\""))
    action = "<close/>" if closed else "<update><case_type/></update>"
    block = _block("review", "episode", STC_CREATE + action, CHILD_ID, binds)
    text = _with_blocks(
        form.source, [block], data_before="<episode_name />", binds_before="<itext>", group_after="<h:body>",
    )
    # saveToCase.js::getSetValues sets a root create's ID once, when the form opens.
    root = etree.fromstring(text.encode())
    path = "/data/nova_operations/review/case/@case_id"
    [bind] = root.findall(f".//{{{XFORMS}}}bind[@nodeset='{path}']")
    bind.tag = f"{{{XFORMS}}}setvalue"
    bind.attrib.clear()
    bind.attrib.update({"event": "xforms-ready", "ref": path, "value": CHILD_ID})
    return etree.tostring(root, encoding="unicode")


def _refer(_root, form):
    block = _block(
        "episode", "episode",
        '<update><note/></update><index><referral case_type="household" relationship="child"/></index>',
        SESSION + "case_id",
        [("update/note", 'calculate="/data/note" relevant="count(/data/note) > 0"'),
         ("index/referral", f'calculate="{LOOKUP}"')],
    )
    return _with_blocks(
        form.source, [block], data_before="<note />", binds_before="<itext>", group_after="<h:body>",
        instances=(SESSION_INSTANCE, '<instance src="jr://instance/casedb" id="casedb" />'),
    )


def _author(author, *, closed):
    app_id = _pages.new_app(author)
    _pages.turn_web_apps_on(author, app_id)
    for menu, (title, kind, fields, edit) in enumerate((
        ("Episodes", "episode", [("note", LABEL, "string"), ("referral_id", "Household ID", "string")], _refer),
        ("Households", "household", [("episode_name", "Episode name", "string")], partial(_review, closed=closed)),
    )):
        _pages.new_case_module(author, app_id, name=title, case_type=kind)
        _pages.delete_form(author, app_id, menu, 0)
        ops.upload_form_source(author, app_id, menu, 0, _source(*fields), title)
        ops.builder_save(author, app_id, menu, 0)
        ops.set_form_source(author, app_id, menu, 0, edit, what=f"save {title}")
    ops.set_json(author, app_id, "/modules/0/forms/0/name", {"en": REFER})
    child = _child("/data/episode_name", reference_id="parent")
    child["case_type"] = "episode"
    child["condition"]["type"] = "never"
    ops.set_json(author, app_id, "/modules/1/forms/0/actions/subcases", [child])
    target = operations.held_app(author.state, app_id).get_module(0)
    datums = [{"name": "case_id", "xpath": CHILD_ID}] if closed else []
    _pages.save_form_attributes(author, app_id, 1, 0, [
        ("name", REVIEW), ("post_form_workflow", "form"),
        ("form_links_xpath_expressions", HELD_EPISODE if closed else "true()"),
        ("form_links_form_ids", f"{target.unique_id}.{target.get_form(0).unique_id}"),
        ("datums_json", json.dumps(datums)), ("post_form_workflow_fallback", "default"),
    ], "refer the newly allocated episode")
    return app_id


def _check_doc(doc, *, closed):
    assert not doc["appSettings"].get("runsOnlyOn")
    episodes, homes = doc["moduleOrder"]
    [refer], [review] = (doc["formOrder"][menu] for menu in (episodes, homes))
    source = doc["forms"][review]
    [destination] = source["formLinks"]
    assert destination["target"] == {"type": "form", "moduleUuid": episodes, "formUuid": refer}
    child, create = [op for op in source["caseOperations"] if op["action"] == "create"]
    assert child["caseType"] == create["caseType"] == "episode"
    assert child["condition"] == {"kind": "match-none"}
    assert child["placement"] == {"kind": "basic", "slot": "subcase", "index": 0}
    assert create["placement"]["kind"] == "save-to-case"
    assert create["target"] == {"kind": "new", "expr": {"kind": "term", "term": {
        "kind": "session-datum", "datum": {"kind": "new-child-case", "caseType": "episode", "operation": child["uuid"]},
    }}}
    if closed:
        assert create["closeAfter"] is True and "closeCondition" not in create, create
        assert "retype" not in create and "retypeExpression" not in create, create
        assert destination["datums"] == [{
            "name": {"kind": "selected-case", "module": episodes}, "xpath": create["target"]["expr"],
        }], destination
        assert "condition" not in destination, destination
    else:
        assert create["retype"] == "reviewed" and not create.get("closeAfter"), create
        assert "datums" not in destination, destination
    [update] = doc["forms"][refer]["caseOperations"]
    assert update["action"] == "own" and update["placement"]["kind"] == "save-to-case", update
    [link] = update["links"]
    assert link["nativeIndex"] == "lookup" and link["identifier"] == "referral", link
    referrals = [(row["name"], edge) for row in doc["caseTypes"]
                 for edge in row.get("relations", []) if edge["identifier"] == "referral"]
    expected = {"identifier": "referral", "targetType": "household", "relationship": "child"}
    owners = ["episode"] if closed else ["episode", "reviewed"]
    assert sorted(referrals) == [(kind, expected) for kind in owners], referrals


def _journey(editor_driver, evidence, walk, *, closed):
    config = carried.BASE.configuration
    with hq_check(replace(config, privileges=config.privileges | {"CHILD_CASES"})) as (state, _):
        author = Authoring(state, {}, "carried-child-case", editor_driver, state.operation)
        app_id = _author(author, closed=closed)
        original = carried._identities(state, app_id)
        (menu, refer, refer_xmlns), (_, review, review_xmlns) = original
        assert refer_xmlns != review_xmlns

        def observe(stage, label):
            for section, form in ((pages.FORM_SETTINGS, review), (pages.CASE_MANAGEMENT, review),
                                  (pages.CASE_MANAGEMENT, refer)):
                tab = pages.fresh_section_save(editor_driver, state, section, app_id, form)
                assert tab.save and tab.save.status == 200 and not tab.refused, (stage, section.name, tab)
            for form in (review, refer):
                saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form)
                assert saved.loaded and saved.saved and not saved.page_errors and not saved.question_errors(), saved
            assert carried._identities(state, app_id) == original
            held = operations.held_app(state, app_id)
            source = held.get_form(review)
            [child] = source.actions.subcases
            assert (child.case_type, child.condition.type, child.name_update.question_path) == (
                "episode", "never", "/data/episode_name" if stage == "original" else "/data/nova_trimmed_episode_name",
            )
            [link] = source.form_links
            assert source.post_form_workflow == "form"
            if closed:
                [datum] = link.datums
                assert (datum.name, datum.xpath) == ("case_id", CHILD_ID)
                assert link.xpath == HELD_EPISODE, link.xpath
            else:
                assert not link.datums
            assert (link.form_module_id, link.form_id) == (menu, refer)
            assert _frame(state, app_id, "m1-f0") == [("case_id", CHILD_ID)]
            walk(state, app_id, stage, label, review_xmlns, refer_xmlns)

        observe("original", LABEL)
        carried._publish_twice(
            author, app_id, original, observe, evidence, check_doc=partial(_check_doc, closed=closed),
            question="note", label=LABEL, edited=EDITED, link=("nova_operations/episode", "referral"),
            new_case_name="episode_name",
        )


def _submission(xml, namespace, *, review, closed):
    root = etree.fromstring(xml)
    assert etree.QName(root).namespace == namespace, xml
    # HQ also appends an empty transaction for the selected case on a Basic follow-up.
    [block, selected] = root.iter(f"{CASE_NS}case")
    key = block.get("case_id")
    assert key and len(selected) == 0 and selected.get("case_id") == (HOME if review else key), xml
    if review:
        assert key not in EPISODES | {HOME}
        create, action = block
        assert create.tag == f"{CASE_NS}create"
        assert create.findtext(f"{CASE_NS}case_type") == "episode" and create.findtext(f"{CASE_NS}case_name") == NAME
        if closed:
            assert action.tag == f"{CASE_NS}close" and len(action) == 0, xml
        else:
            assert action.tag == f"{CASE_NS}update"
            assert [(node.tag, node.text) for node in action] == [(f"{CASE_NS}case_type", "reviewed")]
    else:
        update, index = block
        assert update.tag == f"{CASE_NS}update" and index.tag == f"{CASE_NS}index"
        assert [(node.tag, node.text) for node in update] == [(f"{CASE_NS}note", NOTE)]
        assert links._xml_links(index) == [("referral", "household", "child", HOME)]
    return key, root.findtext("{*}meta/{*}instanceID")


def _check_case(case, kind, *, closed=False, referred=False):
    assert case["type"] == kind and case["closed"] is closed, case
    if kind == "reviewed" or closed:
        assert case["name"] == NAME, case
    assert case["properties"].get("note") == (NOTE if referred else None), case
    link = {"type": "household", "target": HOME, "relationship": "child"}
    assert case["indices"] == ({"referral": link} if referred else {}), case


def _submit(web, served, form, namespace, *, label=None, closed=False):
    from corehq.form_processor.models import CaseTransaction, XFormInstance

    assert screen_kind(form) == "form", form
    fields = {q.get("binding"): q for q in questions(form["tree"])}
    if label:
        assert fields["/data/note"]["caption"] == label, form
        answers = {"/data/note": NOTE, "/data/referral_id": HOME}
    else:
        answers = {"/data/episode_name": NAME}
    before = len(served.hq.submissions)
    reply = web.submit(form["session_id"], {fields[path]["ix"]: value for path, value in answers.items()})
    assert reply["status"] == "success", reply
    [receipt] = served.hq.submissions[before:]
    key, instance = _submission(receipt.instance, namespace, review=label is None, closed=closed)
    stored = XFormInstance.objects.get_form(instance, served.domain)
    assert stored.is_normal and stored.xmlns == namespace
    assert [row.form_id for row in CaseTransaction.objects.get_transactions(key)].count(instance) == 1
    return key, reply, receipt.instance.decode()


def test_formplayer_rechecks_the_child_id_after_its_type_changes(hq, editor_driver, formplayer_runner, evidence):
    _formplayer(editor_driver, formplayer_runner, evidence, closed=False)


def test_formplayer_rechecks_the_explicitly_linked_closed_child(hq, editor_driver, formplayer_runner, evidence):
    _formplayer(editor_driver, formplayer_runner, evidence, closed=True)


def _formplayer(editor_driver, formplayer_runner, evidence, *, closed):
    from corehq.form_processor.models import CommCareCase

    def walk(state, app_id, stage, label, review_xmlns, refer_xmlns):
        with serve(
            state, None, app_id, runner=formplayer_runner, database=DATABASE, label=stage,
        ) as served, served.run(stage):
            web = apps.web(formplayer_runner, served)
            source = carried._choose(web, web.navigate(["1"]), {HOME}, HOME, REVIEW)
            created, reply, review = _submit(web, served, source, review_xmlns, closed=closed)
            evidence(f"{stage}-landing", {"response": reply, "instance": review})
            screen = reply["nextScreen"]
            assert screen_kind(screen) == "entities", screen
            listing = web.navigate(list(map(str, screen["selections"])))
            form = carried._choose(web, listing, EPISODES, SECOND, REFER)
            chosen, result, referral = _submit(web, served, form, refer_xmlns, label=label)
            assert chosen == SECOND
            cases = {}
            created_type = "episode" if closed else "reviewed"
            for key, kind in ((created, created_type), (HOME, "household"), (FIRST, "episode"), (SECOND, "episode")):
                case = CommCareCase.objects.get_case(key, state.domain)
                cases[key] = {"name": case.name, "type": case.type, "closed": case.closed,
                              "properties": case.case_json, "indices": live_indices(case)}
                _check_case(cases[key], kind, closed=closed and key == created, referred=key == SECOND)
            evidence(stage, {"response": result, "instance": referral, "cases": cases})

    _journey(editor_driver, evidence, walk, closed=closed)
