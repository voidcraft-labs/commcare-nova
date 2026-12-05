"""A form over several selected cases closes each under its close condition, and sends no block where it does not.

Nova writes a several-case form's own close as one close-only block in each
selected case's row, ``nova_close_selected_cases``: inside the row's
``nova_condition_close`` group, whose relevance is the close condition, where
the form closes under one, and directly in the row's ``nova_operations``
group where it closes every selected case
(``lib/commcare/xform/caseOps.ts::saveToCaseBlockShape``). Core leaves a
group that is not relevant, and every node in it, out of the submission
(``XFormSerializingVisitor::serializeNode``), so where the condition does not
hold the submission carries no case block for a selected case, and HQ records
no transaction for it (``casexml/apps/case/xform.py::_extract_case_blocks``,
``form_processor/backends/sql/update_strategy.py::SqlCaseUpdateStrategy.update_from_case_update``,
over ``_apply_case_update`` and ``add_transaction_for_form``).

Contract, on ``targeted-several-case-close`` published as Nova publishes it,
released and served by HQ's own views (``proof.formplayer.hq``), each form
opened in Formplayer's own application by the Web Apps client's requests with
two of the menu's three samples chosen together, submitted, and taken by HQ's
receiver, each in a fork of its own so every form meets the same open
samples:

- "Close if finished", whose outcome holds ``pending`` and whose condition asks
  for ``done``: HQ takes the form, its instance names both chosen samples and
  holds no case block for either, and each stays open with no transaction of
  the form and its ``modified_on`` and ``server_modified_on`` where they were;
- "Close finished", whose outcome holds ``done`` under the same condition: the
  instance holds one close block for each chosen sample, and HQ closes each
  with a transaction of the form;
- "Close all", with no condition: the same, each chosen sample closed.

In every run the sample left unchosen is untouched: open, no transaction of
the form, and its dates where they were.

The lane's walk chooses one case from a list at a time
(``proof.formplayer.walk``), so it never sends a selection of several; this
test sends one as the client sends it (``selected_values`` beside
``use_selected_values``). The plausible failures: a block Formplayer submits
for a case the condition leaves open (HQ would record a transaction and move
the case's dates without closing it, the defect the condition group fixes); a
condition read in the wrong row or not at all (no case closed where it holds,
or every case closed where it does not); a block written for one row alone
(one chosen case left open); and a close that reaches a case no one chose.
"""

from __future__ import annotations

import pytest
from lxml import etree

from proof.formplayer import apps
from proof.formplayer.walk import USE_SELECTED_VALUES, screen_kind

DOCUMENT = "targeted-several-case-close"
# The menu that selects several samples, and its three close forms.
MENU = "Batches"
NOT_HELD = "Close if finished"
HELD = "Close finished"
EVERY_TIME = "Close all"
# How many of the list's samples the worker chooses together; the lane's case database holds three
# (``proof.observe.casedata.CASES_PER_TYPE``), so one stays unchosen.
CHOSEN = 2
# The screens between the app's first and the form: the menu, the form's command and the case list, in either
# order, with room for none of them to repeat.
MAX_SCREENS = 6
CASE = "{http://commcarehq.org/case/transaction/v2}case"
CLOSE = "{http://commcarehq.org/case/transaction/v2}close"
INSTANCE_ID = "{http://openrosa.org/jr/xforms}instanceID"
# The selected-cases repeat Nova writes for a several-case form, whose ``ids`` holds the cases chosen.
SELECTED_CASES = "nova_selected_cases"
PARSER = etree.XMLParser(resolve_entities=False, no_network=True)


def _opened(web, title, *, menu=MENU, choose=None):
    """The form ``title`` of the menu, opened with the first ``CHOSEN`` samples its list offers chosen together, as
    the Web Apps client asks for each screen: the form's screen, the samples chosen, and every sample offered."""
    wanted = [menu, title]
    selections: list[str] = []
    chosen = offered = None
    response = web.navigate(selections)
    for _ in range(MAX_SCREENS):
        kind = screen_kind(response)
        if isinstance(response, dict) and isinstance(response.get("selections"), list):
            selections = [str(selection) for selection in response["selections"]]
        if kind == "form":
            assert response.get("title") == title, (title, response.get("title"))
            assert chosen is not None, f"Formplayer opened {title!r} with no case list before it."
            return response, chosen, offered
        if kind == "commands":
            names = [command["displayText"] for command in response.get("commands") or []]
            if wanted == [menu, title] and menu not in names and title in names:
                wanted.pop(0)  # a single visible menu can be skipped
            assert wanted and wanted[0] in names, f"Formplayer offers {names} where {title!r} needs {wanted}."
            selections = [*selections, str(names.index(wanted.pop(0)))]
            response = web.navigate(selections)
        elif kind == "entities":
            assert chosen is None, f"Formplayer asked for a second case list on the way to {title!r}."
            assert response.get("multiSelect"), f"The list before {title!r} does not select several cases."
            offered = [entity["id"] for entity in response.get("entities") or []]
            assert len(offered) > CHOSEN, f"The list before {title!r} offers {offered}, too few to leave one out."
            chosen = offered[:CHOSEN] if choose is None else list(choose)
            assert set(chosen) <= set(offered), (chosen, offered)
            selections = [*selections, USE_SELECTED_VALUES]
            response = web.navigate(selections, selected_values=chosen)
        else:
            raise AssertionError(f"Formplayer answered {kind} on the way to {title!r}: {response}")
    raise AssertionError(f"Formplayer showed {MAX_SCREENS} screens without opening {title!r}.")


def _held(domain, case_ids):
    """What HQ holds of each case: closed or not, its two dates, and the forms of its transactions."""
    from corehq.form_processor.models import CaseTransaction, CommCareCase

    found = {}
    for case_id in case_ids:
        case = CommCareCase.objects.get_case(case_id, domain)
        found[case_id] = {
            "closed": case.closed,
            "modified_on": case.modified_on.isoformat(),
            "server_modified_on": case.server_modified_on.isoformat(),
            "forms": [transaction.form_id for transaction in CaseTransaction.objects.get_transactions(case_id)],
        }
    return found


def _submitted(instance: bytes):
    """What a submission says: its instance id, the cases its selected-cases repeat names, and each case block's
    case id with whether it closes the case."""
    root = etree.fromstring(instance, PARSER)
    (instance_id,) = [element.text for element in root.iter(INSTANCE_ID)]
    (repeat,) = [
        element
        for element in root.iter()
        if isinstance(element.tag, str) and etree.QName(element).localname == SELECTED_CASES
    ]
    blocks = [(block.get("case_id"), block.find(CLOSE) is not None) for block in root.iter(CASE)]
    return {"instance_id": instance_id, "selected": (repeat.get("ids") or "").split(), "blocks": blocks}


def _closed_by_form(title, ran):
    """Each chosen case closed, with a transaction of the submitted form and one close block of the instance; the
    unchosen case untouched."""
    form = ran["submitted"]["instance_id"]
    assert sorted(ran["submitted"]["blocks"]) == sorted((case_id, True) for case_id in ran["chosen"]), (title, ran)
    for case_id in ran["chosen"]:
        after = ran["after"][case_id]
        assert after["closed"] is True, (title, case_id, after)
        assert form in after["forms"] and form not in ran["before"][case_id]["forms"], (title, case_id, after)


def _untouched(title, ran, case_ids):
    """Each of ``case_ids`` open, with no transaction of the submitted form, its dates where they were."""
    form = ran["submitted"]["instance_id"]
    for case_id in case_ids:
        before, after = ran["before"][case_id], ran["after"][case_id]
        assert after["closed"] is False, (title, case_id, after)
        assert form not in after["forms"], (title, case_id, after)
        assert after == before, (title, case_id, before, after)


def test_a_several_case_close_closes_each_chosen_case_only_where_its_condition_holds(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    from corehq.form_processor.models import XFormInstance

    runs = {}
    with apps.published(formplayer_documents[DOCUMENT], core_runner) as published:
        with apps.served(published, formplayer_runner) as served:
            for title in (NOT_HELD, HELD, EVERY_TIME):
                with served.run(title.lower().replace(" ", "-")):
                    web = apps.web(formplayer_runner, served)
                    form, chosen, offered = _opened(web, title)
                    before = _held(served.domain, offered)
                    sent = len(served.hq.submissions)
                    answer = web.submit(form["session_id"], {})
                    submissions = served.hq.submissions[sent:]
                    assert answer.get("status") == "success", (title, answer)
                    assert len(submissions) == 1, (title, len(submissions))
                    submitted = _submitted(submissions[0].instance)
                    taken = XFormInstance.objects.get_form(submitted["instance_id"], served.domain)
                    runs[title] = {
                        "chosen": chosen,
                        "unchosen": [case_id for case_id in offered if case_id not in chosen],
                        "submitted": submitted,
                        "taken": taken.is_normal,
                        "before": before,
                        "after": _held(served.domain, offered),
                        "instance": submissions[0].instance.decode("utf-8"),
                    }
    evidence("runs", runs)
    for title, ran in runs.items():
        # The several-case path was taken, and HQ took the form whole, whatever it did to the cases.
        assert sorted(ran["submitted"]["selected"]) == sorted(ran["chosen"]), (title, ran["submitted"])
        assert ran["taken"] is True, (title, ran)
        _untouched(title, ran, ran["unchosen"])
    not_held = runs[NOT_HELD]
    assert not_held["submitted"]["blocks"] == [], (NOT_HELD, not_held["submitted"])
    _untouched(NOT_HELD, not_held, not_held["chosen"])
    _closed_by_form(HELD, runs[HELD])
    _closed_by_form(EVERY_TIME, runs[EVERY_TIME])


def test_basic_automatic_multi_selection_uses_the_whole_datum_and_refuses_overflow(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence
):
    from dataclasses import replace

    from proof.formplayer.webapps import FormplayerRefused
    from proof.observe.casedata import document_case_database

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == 'sample')
    # One more than the browser's explicit page, and names that sort opposite
    # the order used to restore these cases. The actual restore supplies the oracle.
    cases = tuple(replace(seed, case_id=f'auto-{i:03}', name=f'{101 - i:03}') for i in range(101))

    def change(maximum):
        def configure(stored):
            short = stored['modules'][0]['case_details']['short']
            short['auto_select'] = True
            short['max_select_value'] = maximum
            short['sort_elements'] = [{'field': 'case_name', 'type': 'plain', 'direction': 'ascending',
                                       'blanks': 'last', 'doc_type': 'SortElement'}]

        return configure

    def choose_command(response, title):
        assert screen_kind(response) == 'commands', response
        titles = [command['displayText'] for command in response['commands']]
        return [*response.get('selections', []), str(titles.index(title))]

    observations = {}
    with apps.published(document, core_runner) as published:
        for name, batch, maximum in [('all', cases, 101), ('overflow', cases, 100), ('empty', (), 100)]:
            with apps.served(published, formplayer_runner, label=name, change=change(maximum),
                             database=replace(database, cases=batch)) as served, served.run(name):
                web = apps.web(formplayer_runner, served)
                top = web.navigate()
                menu = choose_command(top, MENU)
                form_path = None
                try:
                    response = web.navigate(menu, cases_per_page=7)
                    if screen_kind(response) == 'commands':
                        # Case-first menus can already contain the automatic
                        # selection before we choose the form's command.
                        form_path = choose_command(response, EVERY_TIME)
                        response = web.navigate(form_path, cases_per_page=7)
                except FormplayerRefused as refusal:
                    assert name == 'overflow', refusal
                    exchange = refusal.exchange
                    observations[name] = {'status': exchange.response.status,
                                          'body': exchange.response.body.decode()}
                    assert '101' in str(refusal) and '100' in str(refusal), refusal
                    assert not served.hq.submissions
                    continue
                observations[name] = {'screen': screen_kind(response), 'selection': response.get('selections')}
                if name == 'overflow':
                    # A handled response in place of the HTTP error is also a
                    # native refusal, provided it reports both limits and no form.
                    assert screen_kind(response) == 'notification' and '101' in str(response) and '100' in str(response), response
                elif name == 'empty':
                    assert screen_kind(response) == 'entities' and not response.get('entities'), response
                else:
                    assert screen_kind(response) == 'form' and response['title'] == EVERY_TIME, response
                    restored = [case.get('case_id') for data in served.hq.restores[:1]
                                for case in etree.fromstring(data, PARSER).iter(CASE)
                                if (case.get('case_id') or '').startswith('auto-')]
                    assert len(restored) == len(cases)
                    assert restored != [case.case_id for case in sorted(cases, key=lambda case: case.name)]
                    assert form_path is not None, response
                    # As the Web Apps breadcrumb does, trim the form command.
                    # The retained batch leads straight back to its command menu.
                    previous = web.navigate(form_path[:-1], cases_per_page=7)
                    assert screen_kind(previous) == 'commands', previous
                    first = web.navigate([], cases_per_page=7)
                    assert screen_kind(first) == 'commands', first
                    assert MENU in [command['displayText'] for command in first['commands']], first
                    response = web.navigate(choose_command(previous, EVERY_TIME), cases_per_page=7)
                    result = web.submit(response['session_id'], {})
                    assert result['status'] == 'success', result
                    (submission,) = served.hq.submissions
                    submitted = _submitted(submission.instance)
                    assert submitted['selected'] == restored
                    assert sorted(submitted['blocks']) == sorted((record.case_id, True) for record in batch)
                    assert all(row['closed'] for row in _held(served.domain, restored).values())
                    observations[name]['orderedCaseIds'] = restored
                if name != 'all':
                    assert not served.hq.submissions
    evidence('automatic-multiple-case-selection', observations)


def test_a_filtered_large_batch_closes_every_case_hq_put_in_the_datum(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence,
):
    from dataclasses import replace

    from proof.observe.casedata import document_case_database

    count = 501
    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == "sample")
    chosen = [replace(seed, case_id=f"eligible-{index:03}", name=f"Eligible {index:03}")
              for index in range(count)]
    filtered = replace(seed, case_id="not-in-the-list", name="Excluded")

    def configure(stored):
        short = stored["modules"][0]["case_details"]["short"]
        short.update(auto_select=True, max_select_value=count, filter="case_name != 'Excluded'")

    def choose(response, label):
        assert screen_kind(response) == "commands", response
        names = [item["displayText"] for item in response["commands"]]
        return [*response.get("selections", []), str(names.index(label))]

    with apps.published(document, core_runner) as published:
        with apps.served(published, formplayer_runner, change=configure,
                         database=replace(database, cases=(*chosen, filtered))) as served, served.run("large-filter"):
            web = apps.web(formplayer_runner, served)
            top = web.navigate(cases_per_page=7)
            commands = web.navigate(choose(top, MENU), cases_per_page=7)
            form = web.navigate(choose(commands, EVERY_TIME), cases_per_page=7)
            assert screen_kind(form) == "form" and form["title"] == EVERY_TIME, form
            result = web.submit(form["session_id"], {})
            assert result["status"] == "success", result
            (submission,) = served.hq.submissions
            observed = _submitted(submission.instance)
            restored = [case.get("case_id") for data in served.hq.restores[:1]
                        for case in etree.fromstring(data, PARSER).iter(CASE)
                        if (case.get("case_id") or "").startswith("eligible-")]
            assert len(restored) == count
            assert observed["selected"] == restored
            assert observed["blocks"] == [(case_id, True) for case_id in restored]
            effects = _held(served.domain, [*restored, filtered.case_id])
            assert all(effects[case_id]["closed"] and observed["instance_id"] in effects[case_id]["forms"]
                       for case_id in restored)
            assert not effects[filtered.case_id]["closed"]
            assert observed["instance_id"] not in effects[filtered.case_id]["forms"]
    evidence("filtered-large-batch", {"count": count, "submission": observed, "filtered": effects[filtered.case_id]})



@pytest.mark.parametrize("repeated", [False, True], ids=["distinct", "repeated"])
def test_entry_point_supplied_cases_and_the_list_limit(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence, repeated,
):
    """A direct, parameterized entry can supply cases without visiting the ordinary selection screen."""
    from dataclasses import replace

    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == "sample")
    chosen = tuple(replace(seed, case_id=f"endpoint-{index}", name=f"Sample {index}") for index in range(3))
    excluded = replace(seed, case_id="endpoint-unselected", name="Unselected")
    database = replace(database, cases=(*chosen, excluded))
    with apps.published(document, core_runner, "maximum") as published:
        unit, app_id = published.unit, published.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        ops.set_json(author, app_id, "/modules/0/case_details/short/max_select_value", 2)
        from proof.hq import operations
        module = operations.held_app(unit, app_id).get_module(0)
        index = next(i for i, form in enumerate(module.forms) if form.name["en"] == EVERY_TIME)
        _pages.save_form_attributes(author, app_id, 0, index, [("session_endpoint_id", "complete_batch")],
                                    "give the close form a parameterized link")
        with apps.served(published, formplayer_runner, database=database, label="direct-selection") as served:
            with served.run("direct-selection"):
                web = apps.web(formplayer_runner, served)
                ordered = [case.case_id for case in reversed(chosen)]
                if repeated:
                    ordered.insert(2, ordered[0])
                opened = web.navigate([], route="get_endpoint", endpoint_id="complete_batch",
                                      endpoint_args={"selected_cases": ",".join(ordered)})
                evidence("direct-selection-opened", opened)
                assert screen_kind(opened) == "form" and opened["title"] == EVERY_TIME, opened
                result = web.submit(opened["session_id"], {})
                assert result["status"] == "success", result
                [submission] = served.hq.submissions
                observed = _submitted(submission.instance)
                assert observed["selected"] == ordered
                assert observed["blocks"] == [(case_id, True) for case_id in ordered]
                effects = _held(served.domain, [*ordered, excluded.case_id])
                assert all(effects[case_id]["closed"] for case_id in ordered)
                assert not effects[excluded.case_id]["closed"]
                evidence("direct-selection-applied", {"configured_list_maximum": 2,
                                                       "submitted": observed, "hq": effects})



def test_an_automatic_form_link_keeps_a_supplied_case_collection(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence,
):
    """A second form receives the endpoint's instance without another list visit."""
    from dataclasses import replace

    from corehq import privileges

    from proof.hq import operations
    from proof.hq.seams import also_granted
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == "sample")
    chosen = [replace(seed, case_id=f"endpoint-link-{index}", name=f"Sample {index}") for index in range(3)]
    control = replace(seed, case_id="endpoint-link-control", name="Unselected")
    database = replace(database, cases=(*chosen, control))
    ordered = [chosen[i].case_id for i in (2, 0, 2, 1)]
    with apps.published(document, core_runner, "maximum") as published:
        unit, app_id = published.unit, published.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        ops.set_json(author, app_id, "/modules/0/case_details/short/max_select_value", 2)
        module = operations.held_app(unit, app_id).get_module(0)
        source_index = next(i for i, form in enumerate(module.forms) if form.name["en"] == NOT_HELD)
        target = next(form for form in module.forms if form.name["en"] == EVERY_TIME)
        with also_granted(privileges.FORM_LINK_WORKFLOW):
            _pages.save_form_attributes(author, app_id, 0, source_index, [
                ("session_endpoint_id", "complete_linked_batch"),
                ("post_form_workflow", "form"),
                ("form_links_xpath_expressions", "true()"),
                ("form_links_form_ids", f"{module.unique_id}.{target.unique_id}"),
                ("datums_json", "[]"),
                ("post_form_workflow_fallback", "default"),
            ], "give the first form an automatic link and a direct entry")
            saved = operations.held_app(unit, app_id).get_module(0).get_form(source_index)
            assert len(saved.form_links) == 1 and saved.form_links[0].form_id == target.unique_id
            with apps.served(published, formplayer_runner, database=database, label="linked-direct-selection") as served:
                with served.run("linked-direct-selection"):
                    web = apps.web(formplayer_runner, served)
                    opened = web.navigate([], route="get_endpoint", endpoint_id="complete_linked_batch",
                                          endpoint_args={"selected_cases": ",".join(ordered)})
                    assert screen_kind(opened) == "form" and opened["title"] == NOT_HELD, opened
                    first = web.submit(opened["session_id"], {})
                    evidence("supplied-collection-first-submission", first)
                    assert first["status"] == "success", first
                    following = first["nextScreen"]
                    assert screen_kind(following) == "form" and following["title"] == EVERY_TIME, following
                    last = web.submit(following["session_id"], {})
                    assert last["status"] == "success", last
                    first_tx, last_tx = [_submitted(row.instance) for row in served.hq.submissions]
                    assert first_tx["selected"] == last_tx["selected"] == ordered
                    assert not first_tx["blocks"]
                    assert last_tx["blocks"] == [(case_id, True) for case_id in ordered]
                    effects = _held(served.domain, [*ordered, control.case_id])
                    assert all(effects[case_id]["closed"] for case_id in ordered)
                    assert not effects[control.case_id]["closed"]
                    evidence("supplied-collection-linked-effects", {"first": first_tx, "last": last_tx, "hq": effects})



@pytest.mark.parametrize(("multiple_parent", "multiple_child", "module_link", "parent_search"), [
    pytest.param(True, True, False, None, id="related-several-case-parent"),
    pytest.param(False, True, False, None, id="scalar-parent-several-case-form-link"),
    pytest.param(False, True, True, None, id="scalar-parent-several-case-menu-link"),
    pytest.param(False, False, False, None, id="related-scalar-case-form-link"),
    pytest.param(False, False, False, "case-id-default", id="related-scalar-parent-search-keeps-case-id"),
    pytest.param(False, False, False, "filtered-child", id="related-scalar-child-excluded-by-list-filter"),
    pytest.param(False, False, False, "auto-filtered-child", id="related-scalar-child-excluded-with-module-auto-select-setting"),
    pytest.param(False, False, False, "filtered-child-claim", id="related-scalar-child-claimed-before-list-filter"),
    pytest.param(False, False, False, "case-id-default-filtered-child-claim",
                 id="related-inline-parent-scalar-child-claimed-before-list-filter"),
    pytest.param(False, False, False, "filtered-child-bypass", id="related-scalar-child-filter-still-applies-with-relevancy-bypass"),
    pytest.param(False, False, False, "unrelated-child", id="related-scalar-child-under-another-parent"),
    pytest.param(False, False, False, "closed-child", id="related-scalar-child-is-closed"),
])
def test_direct_arguments_supply_each_related_case(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence,
    multiple_parent, multiple_child, module_link, parent_search,
):
    """Keep HQ's actual build limits and a working two-argument control."""
    import json
    from dataclasses import replace

    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database
    from proof.webapps.hq import ReleaseRefused

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == "sample")
    parent = replace(seed, case_id="arg-parent", case_type="parent_sample", name="Parent")
    child = replace(seed, case_id="arg-child", name="Child",
                    indices=(("parent", "parent_sample", parent.case_id, "child"),))
    control = replace(seed, case_id="arg-child-control", name="Child control")
    filtered_child = parent_search in (
        "filtered-child", "auto-filtered-child", "filtered-child-claim", "filtered-child-bypass",
        "case-id-default-filtered-child-claim",
    )
    inline_parent = parent_search in ("case-id-default", "case-id-default-filtered-child-claim")
    outside_child = parent_search in ("filtered-child-claim", "case-id-default-filtered-child-claim")
    unavailable_child = filtered_child or parent_search in ("unrelated-child", "closed-child")
    if unavailable_child:
        control = replace(control, indices=child.indices)
    other_parent = replace(parent, case_id="arg-other-parent", name="Other parent")
    if parent_search == "unrelated-child":
        child = replace(child, indices=(("parent", "parent_sample", other_parent.case_id, "child"),))
    if outside_child:
        child = replace(child, owner_id="outside-worker")
    database = replace(database, cases=(parent, other_parent, child, control))
    def configure(config):
        return replace(config, case_search_enabled=True,
                       flags=config.flags | {"SESSION_ENDPOINTS", "SYNC_SEARCH_CASE_CLAIM", "CASE_SEARCH_ADVANCED"})

    with apps.published(document, core_runner, "maximum",
                        configure=configure if inline_parent else None) as published:
        unit, app_id = published.unit, published.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        ops.set_json(author, app_id, "/modules/0/case_type", "parent_sample")
        ops.set_json(author, app_id, "/modules/0/case_details/short/multi_select", multiple_parent)
        ops.set_json(author, app_id, "/modules/1/case_details/short/multi_select", multiple_child)
        app = operations.held_app(unit, app_id)
        if inline_parent:
            parent_config = {
                "properties": [{"name": "name", "label": "Name", "appearance": ""}],
                "default_properties": [{"property": "case_id", "defaultValue": f"'{parent.case_id}'"}],
                "custom_sort_properties": [],
                "auto_launch": True, "inline_search": True, "instance_name": "parent_results",
            }
            body, content_type = ops.form_body([
                ("type", json.dumps("case")), ("search_properties", json.dumps(parent_config)),
            ])
            ops.post(author, "edit_module_detail_screens", [app_id, app.modules[0].unique_id], body,
                     content_type, "give the parent menu its own inline search and fixed initial case")
        if filtered_child:
            ops.set_json(author, app_id, "/modules/1/case_details/short/filter", "case_name = 'Child control'")
            ops.set_json(author, app_id, "/modules/1/auto_select_case",
                         parent_search == "auto-filtered-child")
        ops.set_json(author, app_id, "/modules/1/parent_select", {
            "active": True, "relationship": "parent", "module_id": app.modules[0].unique_id,
            "doc_type": "ParentSelect",
        })
        if module_link:
            ops.set_json(author, app_id, "/modules/1/session_endpoint_id", "argument_child")
        else:
            attributes = [("session_endpoint_id", "argument_child")]
            if parent_search == "filtered-child-bypass":
                attributes.append(("access_hidden_forms", "true"))
            _pages.save_form_attributes(author, app_id, 1, 0, attributes,
                                        "give the child form a link with two related case arguments")
            if parent_search == "filtered-child-bypass":
                assert not operations.held_app(unit, app_id).get_module(1).get_form(0).respect_relevancy
        if multiple_child:
            failure = "invalid parent select id" if multiple_parent else "Instance reference not recognized: parent_id"
            with pytest.raises(ReleaseRefused, match=failure) as refusal:
                with apps.served(published, formplayer_runner, database=database, label="invalid-mixed-arguments"):
                    pytest.fail("HQ built a related case link with incompatible argument shapes")
            evidence("related-case-link-build-refusal", str(refusal.value))
            return
        with apps.served(published, formplayer_runner, database=database, label="direct-related-scalars") as served:
            with served.run("direct-related-scalars"):
                if parent_search == "closed-child":
                    from corehq.apps.hqcase.utils import update_case

                    with served.unit.committing(), served.operation("close-child", b"endpoint"):
                        update_case(served.domain, child.case_id, close=True)
                served.hq.capture_search_fixtures = True
                web = apps.web(formplayer_runner, served)
                opened = web.navigate([], route="get_endpoint", endpoint_id="argument_child",
                                      endpoint_args={"parent_id": parent.case_id, "case_id": child.case_id})
                evidence("direct-related-case-form", opened)
                if inline_parent:
                    assert any(
                        parent.case_id in dict(request.params).get("case_id", ())
                        for request in served.hq.case_fixtures
                    ), [(request.params, request.status) for request in served.hq.case_fixtures]
                if unavailable_child:
                    if outside_child:
                        claims = [request.values("case_id") for request in served.hq.claims]
                        assert (child.case_id,) in claims
                        evidence("claim-before-filter-fallback", claims)
                    # The basic build reads its short detail's auto_select, not
                    # the step's saved module-level setting (ModuleBase.is_auto_select).
                    assert screen_kind(opened) == "entities" and not opened.get("notification"), opened
                    assert [entity["id"] for entity in opened["entities"]] == [control.case_id]
                    assert not served.hq.submissions
                    return
                assert screen_kind(opened) == "form" and opened["title"] == "Close sample", opened
                result = web.submit(opened["session_id"], {})
                assert result["status"] == "success", result
                [submission] = served.hq.submissions
                payload = etree.fromstring(submission.instance)
                blocks = [(block.get("case_id"), block.find(CLOSE) is not None) for block in payload.iter(CASE)]
                assert blocks == [(child.case_id, True)]
                effects = _held(served.domain, [child.case_id, control.case_id, parent.case_id])
                assert effects[child.case_id]["closed"]
                assert not effects[control.case_id]["closed"] and not effects[parent.case_id]["closed"]
                evidence("direct-related-case-effects", effects)


@pytest.mark.parametrize("matched", [True, False], ids=["revealed-by-claim", "still-hidden-after-claim"])
def test_a_direct_case_claim_precedes_form_visibility(
    hq, core_runner, formplayer_runner, formplayer_documents, evidence, matched,
):
    """Web Apps evaluates visibility on the restore after the endpoint claim."""
    from dataclasses import replace

    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == "sample")
    wanted = replace(seed, case_id="arg-visibility-wanted", owner_id="outside-worker")
    unrelated = replace(wanted, case_id="arg-visibility-unrelated")
    held = replace(seed, case_id="arg-visibility-worker")
    chosen = wanted if matched else unrelated
    database = replace(database, cases=(wanted, unrelated, held))
    with apps.published(document, core_runner, "maximum") as published:
        unit, app_id = published.unit, published.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        menu = operations.held_app(unit, app_id).get_module(0)
        position = next(i for i, form in enumerate(menu.forms) if form.name["en"] == EVERY_TIME)
        states = [
            ("session_endpoint_id", "claim_then_visibility"),
            ("form_filter", f"count(instance('casedb')/casedb/case[@case_id='{wanted.case_id}']) > 0"),
        ]
        _pages.save_form_attributes(author, app_id, 0, position, states, "give a batch form a worker-restore condition")
        form = operations.held_app(unit, app_id).get_module(0).get_form(position)
        assert form.form_filter == states[1][1] and form.respect_relevancy
        label = "revealed-by-claim" if matched else "hidden-after-claim"
        with apps.served(published, formplayer_runner, database=database, label=label) as served, served.run(label):
            web = apps.web(formplayer_runner, served)
            opened = web.navigate([], route="get_endpoint", endpoint_id="claim_then_visibility",
                                  endpoint_args={"selected_cases": chosen.case_id})
            claims = [request.values("case_id") for request in served.hq.claims]
            evidence("claim-and-destination", {"response": opened, "claims": claims})
            assert claims == [(chosen.case_id,)]
            if matched:
                assert screen_kind(opened) == "form" and opened["title"] == EVERY_TIME, opened
                result = web.submit(opened["session_id"], {})
                assert result["status"] == "success", result
                effects = _held(served.domain, [wanted.case_id, unrelated.case_id, held.case_id])
                assert effects[wanted.case_id]["closed"]
                assert not effects[unrelated.case_id]["closed"] and not effects[held.case_id]["closed"]
            else:
                assert screen_kind(opened) != "form", opened
                assert not served.hq.submissions


@pytest.mark.reader("webapps")
def test_public_link_redirect_uses_plus_in_place_of_a_space_in_a_supplied_case_id(
    hq, core_runner, formplayer_runner, formplayer_documents, editor_driver, evidence,
):
    """Follow the real HQ link and inspect the client's actual Formplayer request."""
    from dataclasses import replace
    from urllib.parse import urlencode

    from django.urls import reverse

    from proof.hq import operations
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database
    from proof.webapps import steps
    from proof.webapps.session import Session

    document = formplayer_documents[DOCUMENT]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == "sample")
    different = replace(seed, case_id="arg visit", name="The space-spelled case")
    landed = replace(seed, case_id="arg+visit", name="The plus-spelled case")
    database = replace(database, cases=(different, landed))
    with apps.published(document, core_runner, "maximum") as published:
        unit, app_id = published.unit, published.app_id
        author = Authoring(unit, {}, document.id, operation=unit.operation)
        module = operations.held_app(unit, app_id).get_module(0)
        index = next(i for i, form in enumerate(module.forms) if form.name["en"] == EVERY_TIME)
        _pages.save_form_attributes(author, app_id, 0, index, [("session_endpoint_id", "argument_spelling")],
                                    "give the close form a public link")
        with apps.served(published, formplayer_runner, database=database, label="public-argument-spelling") as served:
            session = Session(served, editor_driver)
            link = reverse("session_endpoint", args=[served.domain, served.app_id, "argument_spelling"])
            link += "?" + urlencode({"selected_cases": f"{different.case_id},{landed.case_id}"})
            with served.run("public-argument-spelling"):
                run = session._run([
                    {"goto": link}, steps.SETTLE, *steps.arrive(any_screen=True), steps.SCREEN,
                    *steps.submit_form(),
                ], served.acting, deadline=50)
                assert not run.page_errors and not run.dialogs, run.page_errors
                [request] = [exchange.request_json() for exchange in run.answered("get_endpoint")]
                assert request["endpoint_args"] == {"selected_cases": f"{landed.case_id},{landed.case_id}"}
                [receipt] = session.hq.submissions
                observed = _submitted(receipt.instance)
                assert observed["selected"] == [landed.case_id, landed.case_id]
                effects = _held(served.domain, [different.case_id, landed.case_id])
                assert effects[landed.case_id]["closed"] and not effects[different.case_id]["closed"]
                evidence("public-case-argument-encoding", {"request": request["endpoint_args"], "hq": effects})



@pytest.mark.parametrize("search_case", [
    "all-supplied", "filtered-all-match", "filtered-supplied", "filtered-result",
    "hidden-search-button", "hidden-button-filtered", "scalar-result-filter",
    "scalar-result-filter-with-default-search", "scalar-request-filter",
    "scalar-case-id-prompt", "scalar-case-id-default",
])
def test_an_inline_endpoint_hydrates_supplied_cases_before_the_form_reads_results(
    hq, formplayer_runner, formplayer_documents, evidence, search_case,
):
    """An endpoint query requests the selected IDs and keeps their related case data."""
    import json
    from dataclasses import replace

    from corehq.apps.app_manager.xform_builder import XFormBuilder

    from proof.hq import operations
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.observe.casedata import document_case_database
    from proof.webapps.hq import authored_project

    document = formplayer_documents["hq-bounded-flat-close"]
    database = document_case_database(document)
    seed = next(case for case in database.cases if case.case_type == "sample")
    household = replace(seed, case_id="arg-search-household", case_type="household", name="Related household")
    outside = replace(seed, case_id="arg-search-outside", owner_id="another-worker", name="On another restore",
                      indices=(("parent", "household", household.case_id, "child"),),
                      properties=(*seed.properties, ("region", "north")))
    control = replace(seed, case_id="arg-search-control", name="Not supplied",
                      properties=(*seed.properties, ("region", "north")))
    scalar = search_case.startswith("scalar-")
    scalar_result_filter = search_case.startswith("scalar-result-filter")
    default_search = search_case == "scalar-result-filter-with-default-search"
    case_id_prompt = search_case == "scalar-case-id-prompt"
    case_id_default = search_case == "scalar-case-id-default"
    request_filters = search_case in {"filtered-all-match", "filtered-supplied", "hidden-button-filtered", "scalar-request-filter"}
    hidden_button = search_case in {"hidden-search-button", "hidden-button-filtered"}
    is_excluded = search_case in {"filtered-supplied", "filtered-result", "hidden-button-filtered", "scalar-request-filter"}
    is_excluded = is_excluded or scalar_result_filter
    held_region = "south" if is_excluded else "north"
    held = replace(seed, case_id="arg-search-held", name="In the worker restore",
                   properties=(*seed.properties, ("region", held_region)))
    database = replace(database, cases=(household, outside, control, held))

    def configure(config):
        return replace(config, flags=config.flags | {"SESSION_ENDPOINTS", "SYNC_SEARCH_CASE_CLAIM", "CASE_SEARCH_ADVANCED"},
                       case_search_enabled=True)

    with authored_project(document, "A", configure=configure) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        search = {
            "properties": [
                {"name": "name", "label": "Name", "appearance": ""},
                *([{"name": "case_id", "label": "Starting case", "appearance": "",
                    "default_value": f"'{outside.case_id}'"}] if case_id_prompt else []),
            ],
            "default_properties": [
                *([{"property": "region", "defaultValue": "'north'"}] if request_filters else []),
                *([{"property": "case_id", "defaultValue": f"'{outside.case_id}'"}] if case_id_default else []),
            ],
            "search_button_display_condition": "false()" if hidden_button else "",
            "custom_sort_properties": [],
            "auto_launch": True,
            "default_search": default_search,
            "inline_search": True,
        }
        module = operations.held_app(project.unit, project.app_id).get_module(0)
        body, content_type = ops.form_body([
            ("type", json.dumps("case")), ("search_properties", json.dumps(search)),
        ])
        ops.post(author, "edit_module_detail_screens", [project.app_id, module.unique_id],
                 body, content_type, "turn on inline Search in the app editor")
        ops.set_json(author, project.app_id, "/modules/0/case_details/short/auto_select", False)
        ops.set_json(author, project.app_id, "/modules/0/case_details/short/max_select_value", 2)
        if scalar:
            ops.set_json(author, project.app_id, "/modules/0/case_details/short/multi_select", False)
            def scalar_source(name):
                form = XFormBuilder(name)
                form.new_question("full_name", "Visit note", "string")
                return form.tostring(xml_declaration=True).decode("utf-8")

            ops.upload_form_source(author, project.app_id, 0, 0, scalar_source, "a scalar record form")
            _pages.save_case_actions(
                author, project.app_id, 0, 0, updates={"visit_note": "/data/full_name"},
            )
        if search_case == "filtered-result" or scalar_result_filter:
            ops.set_json(author, project.app_id, "/modules/0/case_details/short/filter", "region = 'north'")
        _pages.save_form_attributes(author, project.app_id, 0, 0, [("session_endpoint_id", "inline_batch")],
                                    "give a batch form an inline Search endpoint")

        def read_results(root, _form):
            [model] = root.xpath("//*[local-name()='model']")
            [data] = model.xpath("./*[local-name()='instance'][1]/*")
            xf = f"{{{etree.QName(model).namespace}}}"
            ns = f"{{{etree.QName(data).namespace}}}"
            etree.SubElement(data, f"{ns}fixture_members")
            etree.SubElement(model, f"{xf}instance", id="results:inline", src="jr://instance/remote/results:inline")
            etree.SubElement(model, f"{xf}bind", nodeset="/data/fixture_members",
                             calculate="join(' ', instance('results:inline')/results/case/@case_id)",
                             type="xsd:string")

        ops.set_form_source(author, project.app_id, 0, 0, read_results, what="read the inline query in the form")
        form = operations.held_app(project.unit, project.app_id).get_module(0).get_form(0)
        assert form.requires == "case"
        with project.released(formplayer_runner, database=database, label="inline-argument-hydration") as served:
            with served.run("inline-argument-hydration"):
                served.hq.capture_search_fixtures = True
                web = apps.web(formplayer_runner, served)
                ordered = [held.case_id] if scalar else [outside.case_id, held.case_id, outside.case_id]
                arguments = {"case_id": held.case_id} if scalar else {"selected_cases": ",".join(ordered)}
                opened = web.navigate([], route="get_endpoint", endpoint_id="inline_batch",
                                      endpoint_args=arguments)
                evidence("inline-argument-opening", opened)
                if case_id_default:
                    assert screen_kind(opened) == "query", opened
                    assert not (opened.get("notification") or {}).get("error"), opened
                    assert any(
                        dict(at.params).get("case_id") == [outside.case_id]
                        or tuple(dict(at.params).get("case_id", ())) == (outside.case_id,)
                        for at in served.hq.case_fixtures
                    ), [(at.params, at.status) for at in served.hq.case_fixtures]
                    assert not served.hq.submissions
                    return
                if case_id_prompt:
                    assert screen_kind(opened) == "form", opened
                    result = web.submit(opened["session_id"], {"0": "Visit completed"})
                    assert result["status"] == "success", result
                    [receipt] = served.hq.submissions
                    payload = etree.fromstring(receipt.instance)
                    assert sorted(payload.findtext("{*}fixture_members").split()) == sorted([held.case_id, outside.case_id])
                    [block] = list(payload.iter(CASE))
                    assert block.get("case_id") == held.case_id
                    assert block.findtext("{*}update/{*}visit_note") == "Visit completed"
                    evidence("case-id-search-prompt-and-link", {
                        "fixture": payload.findtext("{*}fixture_members"),
                        "request": [at.params for at in served.hq.searches],
                        "submission": receipt.instance.decode(),
                    })
                    return
                if is_excluded:
                    replayed = [
                        {"params": record.params, "body": record.fixture.decode() if record.fixture else None}
                        for record in served.hq.searches
                    ]
                    expected_missing = held.case_id
                    if scalar_result_filter:
                        expected_screen = "entities" if default_search else "query"
                        assert screen_kind(opened) == expected_screen and opened["selections"] == ["0"], opened
                        assert not (opened.get("notification") or {}).get("error"), opened
                        assert bool(replayed) == default_search, replayed
                        assert not served.hq.submissions
                        return
                    assert screen_kind(opened) == "entities" and opened["selections"] == ["0"], opened
                    assert f"Could not select case {expected_missing}" in opened["notification"]["message"]
                    assert not opened["entities"] and not served.hq.submissions
                    if request_filters:
                        assert any(dict(row["params"]).get("region") for row in replayed), replayed
                    effects = _held(served.domain, ordered)
                    assert all(not record["closed"] for record in effects.values())
                    evidence("filtered-inline-endpoint-stops-before-form", {"searched": replayed, "hq": effects})
                    return
                assert screen_kind(opened) == "form", opened
                submitted = web.submit(opened["session_id"], {})
                assert submitted["status"] == "success", submitted
                [receipt] = served.hq.submissions
                payload = etree.fromstring(receipt.instance)
                [fixture_text] = payload.xpath("./*[local-name()='fixture_members']/text()")
                observed = _submitted(receipt.instance)
                fixture_requests = [
                    {"params": request.params, "body": request.fixture.decode() if request.fixture else None}
                    for request in served.hq.case_fixtures
                ]
                replayed_search = [
                    {"params": request.params, "body": request.fixture.decode() if request.fixture else None}
                    for request in served.hq.searches
                ]
                evidence("inline-argument-responses", {
                    "fixture_requests": fixture_requests, "replayed_search": replayed_search,
                    "form_fixture": fixture_text,
                    "selected": observed["selected"], "claims": [request.params for request in served.hq.claims],
                    "hq": _held(served.domain, [outside.case_id, held.case_id, household.case_id, control.case_id]),
                })
                assert fixture_requests, [(asked.url_name, asked.status) for asked in served.hq.exchanges]
                assert any(
                    household.case_id in {row.attrib["case_id"] for row in etree.fromstring(request["body"])}
                    for request in fixture_requests if request["body"]
                ), fixture_requests
                assert replayed_search, [(asked.url_name, asked.status) for asked in served.hq.exchanges]
                assert any(
                    set(dict(request["params"]).get("case_id", ())) == {outside.case_id, held.case_id}
                    for request in replayed_search
                ), replayed_search
                assert sorted(fixture_text.split()) == sorted([outside.case_id, held.case_id])
                assert observed["selected"] == ordered
                assert observed["blocks"] == [(case_id, True) for case_id in ordered]
                effects = _held(served.domain, [outside.case_id, held.case_id, household.case_id, control.case_id])
                assert effects[outside.case_id]["closed"] and effects[held.case_id]["closed"]
                assert not effects[household.case_id]["closed"] and not effects[control.case_id]["closed"]
                evidence("inline-argument-fixture-and-hq", {"fixture": fixture_text.split(), "hq": effects})


@pytest.mark.parametrize("kind", ["close", "followup", "answer", "answers", "required", "required-match", "visibility", "large-read-only", "large-basic-update", "large-positioned-update"])
def test_the_authored_bounded_case_list_selects_101_and_refuses_the_102nd(
    hq, formplayer_runner, formplayer_documents, evidence, request, kind,
):
    import json
    from dataclasses import replace
    from pathlib import Path

    from proof.formplayer.hq import serve
    from proof.formplayer.webapps import FormplayerRefused
    from proof.hq.check import hq_check
    from proof.matrix import registry
    from proof.matrix.authoring import Authoring
    from proof.observe import casedata, publish

    positioned_update = kind == "large-positioned-update"
    followup = kind != "close" and not positioned_update
    has_basic_update = kind == "large-basic-update"
    conditional = kind == "required-match"
    visibility = kind == "visibility"
    witness = json.loads((Path(__file__).parent / "fixtures" / "bounded-flat-close-case-list.json").read_text())
    if kind in ("large-read-only", "large-basic-update", "large-positioned-update"):
        witness.update(selectedCount=501, overflowCount=502)
    doc = formplayer_documents["hq-bounded-flat-close"]
    database = casedata.document_case_database(doc)
    seed = next(case for case in database.cases if case.case_type == "sample")
    cases = tuple(replace(seed, case_id=f"bounded-{index:03}", name=f"Sample {index:03}")
                  for index in range(witness["overflowCount"]))
    observations = {}
    with hq_check(doc.exports["minimum"].configuration.hq()) as (unit, _):
        with unit.operation("the stock bounded flat close", doc.id.encode()):
            app_id, refusal, _ = publish.create_authored(unit, doc)
            assert refusal is None, refusal
            if followup:
                author = Authoring(unit, {}, doc.id, operation=unit.operation)
                change = {
                    "followup": "limit_101_outside_flat_close",
                    "answer": "limit_101_with_visible_question",
                    "answers": "limit_101_with_two_visible_questions",
                    "required": "limit_101_with_required_text",
                    "required-match": "limit_101_with_conditionally_required_text",
                    "visibility": "limit_101_with_compound_visibility",
                    "large-read-only": "multi_select_web_apps_above_read_only_limit",
                    "large-basic-update": "multi_select_web_apps_above_read_only_limit",
                }[kind]
                registry.named_change(change)(author, app_id)
                if has_basic_update:
                    from proof.matrix import ops

                    ops.set_json(author, app_id, "/modules/0/forms/0/actions/update_case/update/visit_outcome", {
                        "question_path": "/data/outcome", "update_mode": "always", "doc_type": "ConditionalCaseUpdate",
                    })
        if positioned_update:
            from proof.hq import operations
            from proof.matrix import ops

            author = Authoring(unit, {}, doc.id, driver=request.getfixturevalue("editor_driver"), operation=unit.operation)
            action_path = "/data/nova_selected_cases/item/nova_operations/nova_close_selected_cases"

            def position_write(root, _form):
                (block,) = list(root.iter(CASE))
                close = block.find(CLOSE)
                assert close is not None
                block.remove(close)
                update = etree.SubElement(block, f"{{{etree.QName(block).namespace}}}update")
                etree.SubElement(update, f"{{{etree.QName(block).namespace}}}visit_outcome")
                (old_bind,) = root.xpath("//*[local-name()='bind'][@nodeset=$path]", path=f"{action_path}/case/close")
                old_bind.set("nodeset", f"{action_path}/case/update/visit_outcome")
                old_bind.set("calculate", "/data/outcome")
                old_bind.set("{http://commcarehq.org/xforms/vellum}calculate", "#form/outcome")

            ops.set_json(author, app_id, "/modules/0/case_details/short/max_select_value", witness["selectedCount"])
            ops.set_form_source(author, app_id, 0, 0, position_write, what="write the shared answer in the selected case's Save to Case block")
            saved = ops.builder_save(author, app_id, 0, 0)
            assert saved.saved and not saved.question_errors(), (saved.save_refusal, saved.question_errors())
            form = operations.held_app(unit, app_id).modules[0].forms[0]
            reference = form.case_references_data.save[action_path]
            assert not reference.close and reference.properties == ["visit_outcome"]
        if kind in ("large-read-only", "large-basic-update", "large-positioned-update"):
            from proof.editors import pages
            from proof.hq import operations

            module = operations.held_app(unit, app_id).modules[0]
            saved = pages.fresh_section_save(
                request.getfixturevalue("editor_driver"), unit, pages.CASE_LIST, app_id, module.unique_id,
            )
            assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
            module = operations.held_app(unit, app_id).modules[0]
            assert module.case_details.short.max_select_value == witness["selectedCount"]
            if has_basic_update:
                saved = pages.fresh_section_save(
                    request.getfixturevalue("editor_driver"), unit, pages.CASE_MANAGEMENT,
                    app_id, module.forms[0].unique_id,
                )
                assert saved.save and saved.save.status == 200 and not saved.refused, (saved.alerts, saved.unsent)
                held_action = operations.held_app(unit, app_id).modules[0].forms[0].actions.update_case
                assert held_action.update["visit_outcome"].question_path == "/data/outcome"
        batches = [("at-maximum", witness["selectedCount"]), ("overflow", witness["overflowCount"])]
        if conditional:
            batches.insert(1, ("guard-false", witness["selectedCount"]))
        if visibility:
            batches[1:1] = [
                ("other-match", witness["selectedCount"]),
                ("guard-false", witness["selectedCount"]),
            ]
        for batch, count in batches:
            overflow = batch == "overflow"
            supplied = replace(database, cases=cases[:count])
            with serve(unit, doc, app_id, runner=formplayer_runner, database=supplied, label=batch) as served:
                with served.run(batch):
                    web = apps.web(formplayer_runner, served)
                    page = web.navigate()
                    assert screen_kind(page) == "commands", page
                    (menu,) = [str(index) for index, command in enumerate(page["commands"])
                               if command["displayText"] == witness["menu"]]
                    try:
                        page = web.navigate([menu], cases_per_page=witness["pageSize"])
                        if screen_kind(page) == "commands":
                            (form,) = [str(index) for index, command in enumerate(page["commands"])
                                       if command["displayText"] == witness["form"]]
                            page = web.navigate([*page["selections"], form], cases_per_page=witness["pageSize"])
                    except FormplayerRefused as error:
                        assert overflow, error
                        message = str(error)
                    else:
                        if not overflow:
                            assert screen_kind(page) == "form" and page["title"] == witness["form"], page
                            ids = {case.case_id for case in supplied.cases}
                            before = _held(served.domain, sorted(ids)) if followup else None
                            answers = {}
                            outcome = "Reviewed"
                            recommendation_answer = "Call again"
                            if conditional:
                                outcome = "complete" if batch == "guard-false" else "followup"
                                if batch == "guard-false":
                                    recommendation_answer = ""
                            if visibility:
                                outcome = {"at-maximum": "followup", "other-match": "complete", "guard-false": "skip"}[batch]
                                (first,) = [node for node in page["tree"] if node.get("type") == "question"]
                                answered = web.answer(page["session_id"], first["ix"], outcome)
                                assert answered["status"] == "accepted", answered
                                questions = [node for node in answered["tree"] if node.get("type") == "question"]
                                show_recommendation = batch != "guard-false"
                                assert len(questions) == (2 if show_recommendation else 1), answered
                                answers = {first["ix"]: outcome}
                                if show_recommendation:
                                    answers[questions[1]["ix"]] = recommendation_answer
                                else:
                                    recommendation_answer = ""
                            if kind in ("answer", "answers", "required", "large-read-only", "large-basic-update") or conditional:
                                questions = [node for node in page["tree"] if node.get("type") == "question"]
                                expected = [outcome] if kind == "answer" else [outcome, recommendation_answer]
                                answers = {question["ix"]: value for question, value in zip(questions, expected, strict=True)}
                                if kind == "required" or (conditional and batch != "guard-false"):
                                    recommendation = questions[1]["ix"]
                                    refused = web.submit(page["session_id"], {**answers, recommendation: ""})
                                    assert refused["status"] == "validation-error", refused
                                    assert not served.hq.submissions
                            result = web.submit(page["session_id"], answers)
                            assert result["status"] == "success", result
                            (submission,) = served.hq.submissions
                            if positioned_update:
                                from corehq.form_processor.models import CommCareCase

                                payload = etree.fromstring(submission.instance, PARSER)
                                blocks = {node.get("case_id"): node.findtext("{*}update/{*}visit_outcome")
                                          for node in payload.iter(CASE)}
                                assert blocks == {case_id: "done" for case_id in ids}
                                stored = list(CommCareCase.objects.get_cases(sorted(ids)))
                                assert len(stored) == count
                                assert all(not row.closed and row.case_json.get("visit_outcome") == "done"
                                           for row in stored)
                                observations[batch] = {"caseTransactions": len(blocks), "offered": count}
                            elif has_basic_update:
                                # HQ retains the basic editor mapping, but _create_casexml
                                # disables its generated case update for a several-case menu.
                                payload = etree.fromstring(submission.instance, PARSER)
                                assert not list(payload.iter(CASE))
                                from corehq.form_processor.models import CommCareCase

                                stored = list(CommCareCase.objects.get_cases(sorted(ids)))
                                assert len(stored) == count
                                assert all(not record.closed and "visit_outcome" not in record.case_json
                                           for record in stored)
                                observations[batch] = {"caseTransactions": 0, "offered": count}
                            elif followup:
                                payload = etree.fromstring(submission.instance, PARSER)
                                assert not list(payload.iter(CASE))
                                assert payload.findtext("{*}outcome") == (outcome if answers else "done")
                                if kind in ("answers", "required", "large-read-only", "large-basic-update") or conditional or visibility:
                                    assert (payload.findtext("{*}recommendation") or "") == recommendation_answer
                                assert _held(served.domain, sorted(ids)) == before
                                observations[batch] = {"caseTransactions": 0, "offered": count}
                            else:
                                submitted = _submitted(submission.instance)
                                assert len(submitted["selected"]) == count and set(submitted["selected"]) == ids
                                assert sorted(submitted["blocks"]) == sorted((case_id, True) for case_id in ids)
                                observations[batch] = {"selected": submitted["selected"], "blocks": submitted["blocks"]}
                            continue
                        assert screen_kind(page) == "notification", page
                        message = str(page)
                    assert str(witness["selectedCount"]) in message and str(count) in message, message
                    assert not served.hq.submissions
                    observations[batch] = {"message": message}
    evidence("bounded-case-list", observations)


@pytest.mark.parametrize("own_columns", [True, False], ids=["own-list", "no-columns"])
def test_a_menu_listing_shared_forms_offers_the_sources_mixed_case_selection(
    hq, editor_driver, formplayer_runner, evidence, own_columns,
):
    from copy import deepcopy
    import json

    from corehq.apps.app_manager.models import ConditionalCaseUpdate, ShadowModule
    from corehq.form_processor.models import CommCareCase
    from proof.editors import pages, vellum
    from proof.formplayer.hq import serve
    from proof.formplayer.walk import questions
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.hq.configuration import Configuration
    from proof.hq.conftest import nova_shaped_upload
    from proof.matrix.registry import HQ_APPS
    from proof.observe import casedata
    from proof.webapps.hq import ReleaseRefused

    title = "Shared visits"
    note = "One note for both visits"
    stamp = "2025-12-01T08:00:00.000Z"
    config = Configuration(flags={"APP_BUILDER_SHADOW_MODULES", "CASE_SEARCH_ADVANCED"}, privileges={"CLOUDCARE"})
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
        casedata.CaseRecord(
            case_id, case_type, case_id, casedata.USER_ID, stamp, stamp, None,
            (("village", "outside" if case_id == "e-filtered" else "shared"),),
        )
        for case_id, case_type in (
            ("a-patient", "patient"),
            ("b-visit", "visit"),
            ("c-patient", "patient"),
            ("d-other", "other"),
            ("e-filtered", "patient"),
        )
    ))
    source = json.loads((HQ_APPS / "hq-case-lists" / "app.json").read_bytes())
    source["cloudcare_enabled"] = True
    with hq_check(config) as (unit, _):
        with unit.operation("make a mixed-case shared menu", b"shared-mixed-case-list"):
            app_id, _ = operations.publish(unit, [nova_shaped_upload(source, "Shared multi-case form")])
            app = operations.held_app(unit, app_id)
            owner = app.modules[0]
            registration, followup = owner.forms[:2]
            owner.search_config.additional_case_types = ["visit"]
            owner.case_details.short.multi_select = True
            owner.case_details.short.max_select_value = 2
            followup.actions.update_case.update["notes"] = ConditionalCaseUpdate(
                question_path="/data/visit_note", update_mode="always",
            )
            listing = app.add_module(ShadowModule.new_module(title, "en"))
            listing.source_module_id = owner.unique_id
            listing.shadow_module_version = 2
            listing.excluded_form_ids = [registration.unique_id]
            if own_columns:
                listing.case_details = deepcopy(owner.case_details)
                listing.case_details.short.columns = listing.case_details.short.columns[:1]
                listing.case_details.short.columns[0].header["en"] = "Shared record"
                listing.case_details.short.filter = "village = 'shared'"
            else:
                listing.case_details.short.columns = []
            app.save()
            app.ensure_module_unique_ids(should_save=True)
        saved = pages.fresh_section_save(editor_driver, unit, pages.MODULE_SETTINGS, app_id, listing.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved.alerts
        form = vellum.fresh_open_and_save(editor_driver, unit, app_id, followup.unique_id)
        assert form.loaded and form.saved and not form.page_errors, form
        held = operations.held_app(unit, app_id).get_module_by_unique_id(listing.unique_id)
        assert held.source_module_id == owner.unique_id
        assert held.additional_case_types == ["visit"] and held.is_multi_select() and held.max_select_value == 2
        assert [listed.unique_id for listed in held.get_suite_forms()] == [followup.unique_id]
        if not own_columns:
            with pytest.raises(ReleaseRefused, match="no case detail") as native:
                with serve(unit, None, app_id, runner=formplayer_runner, database=database):
                    pytest.fail("HQ built a shared form entry with no case list columns")
            assert listing.unique_id in str(native.value)
            evidence("shared-menu-no-case-detail", str(native.value))
            return
        with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served:
            with served.run("shared-mixed-cases"):
                web = apps.web(formplayer_runner, served)
                root = web.navigate([])
                assert screen_kind(root) == "commands", root
                route, = [index for index, command in enumerate(root["commands"]) if command["displayText"] == title]
                response = web.navigate([str(route)])
                if screen_kind(response) == "commands":
                    command, = [index for index, cmd in enumerate(response["commands"])
                                if cmd["displayText"] == followup.name["en"]]
                    response = web.navigate([*response["selections"], str(command)])
                evidence("shared-mixed-case-route", response)
                assert screen_kind(response) == "entities", response
                assert response["multiSelect"] and response["maxSelectValue"] == 2, response
                assert {item["id"] for item in response["entities"]} == {"a-patient", "b-visit", "c-patient"}, response
                screen = web.navigate(
                    [*response["selections"], USE_SELECTED_VALUES],
                    selected_values=["a-patient", "b-visit"],
                )
                if screen_kind(screen) == "commands":
                    command, = [index for index, listed in enumerate(screen["commands"])
                                if listed["displayText"] == followup.name["en"]]
                    screen = web.navigate([*screen["selections"], str(command)])
                assert screen_kind(screen) == "form" and screen["title"] == followup.name["en"], screen
                prompt, = [item for item in questions(screen["tree"]) if item.get("caption") == "How did the visit go?"]
                answer = {prompt["ix"]: note}
                receipt = web.submit(screen["session_id"], answer)
                assert receipt["status"] == "success", receipt
                submission, = served.hq.submissions
                submitted = etree.fromstring(submission.instance)
                assert submitted.xpath("./*[local-name() = 'visit_note']/text()") == [note]
                case_ns = f"{{{etree.QName(CASE).namespace}}}"
                blocks = [
                    (block.get("case_id"), block.findtext(f"{case_ns}update/{case_ns}notes"))
                    for block in submitted.iter(CASE)
                ]
                # HQ still holds the configured Basic Update Case action. Its
                # native XForm build skips that action on a multi-select menu.
                assert blocks == [], submission.instance
                persisted = {
                    case_id: CommCareCase.objects.get_case(case_id, unit.domain).case_json.get("notes")
                    for case_id in ("a-patient", "b-visit", "c-patient", "d-other", "e-filtered")
                }
                assert all(value is None for value in persisted.values()), persisted
                evidence("mixed-shared-case-writes", {"blocks": blocks, "stored": persisted})


def test_a_shared_form_uses_the_listing_menus_parent_choice_after_same_app_publish(
    hq, editor_driver, formplayer_runner, evidence,
):
    from copy import deepcopy
    from dataclasses import replace

    from corehq.apps.app_manager.models import ParentSelect, ShadowModule
    from corehq.form_processor.models import CommCareCase
    from proof.editors import pages
    from proof.editors.test_first_advanced_parent_write import republish_linked_form
    from proof.formplayer.hq import serve
    from proof.formplayer.walk import questions
    from proof.hq import operations
    from proof.hq.check import hq_check
    from proof.matrix import ops
    from proof.matrix.authoring import Authoring
    from proof.matrix.bases import _pages
    from proof.matrix.bases.hq_case_management import BASE
    from proof.observe import casedata

    title = "Listed visits"
    stamp = "2025-12-01T08:00:00.000Z"
    config = replace(
        BASE.configuration, flags=BASE.configuration.flags | {"APP_BUILDER_SHADOW_MODULES"},
        privileges=BASE.configuration.privileges | {"CLOUDCARE"},
    )
    database = casedata.CaseDatabase(casedata.USER_ID, casedata.USERNAME, (), tuple(
        casedata.CaseRecord(
            case_id, case_type, name, casedata.USER_ID, stamp, stamp, None, (),
            (("parent", "household", parent, "child"),) if parent else (),
        )
        for case_id, case_type, name, parent in (
            ("household-a", "household", "Cedar", None),
            ("household-b", "household", "Maple", None),
            ("member-a", "member", "Juniper", "household-a"),
            ("member-b", "member", "Willow", "household-b"),
        )
    ))

    with hq_check(config) as (unit, _):
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        app_id = BASE.build(author)
        for location in BASE.vellum:
            ops.builder_save(author, app_id, *location)
        _pages.delete_form(author, app_id, 0, 3)
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_case_module(author, app_id, name="Reviewed households", case_type="household")
        _pages.delete_form(author, app_id, 2, 1)
        _pages.delete_form(author, app_id, 2, 0)

        def configure(app):
            original_parent, source, reviewed_parent = app.modules[:3]
            source.parent_select = ParentSelect(active=True, module_id=original_parent.unique_id, relationship="parent")
            reviewed_parent.case_list.show = True
            reviewed_parent.case_details = deepcopy(original_parent.case_details)
            reviewed_parent.case_details.short.filter = "case_name = 'Cedar'"
            listing = app.add_module(ShadowModule.new_module(title, "en"))
            listing.source_module_id = source.unique_id
            listing.shadow_module_version = 2
            listing.case_details = deepcopy(source.case_details)
            listing.parent_select = ParentSelect(active=True, module_id=reviewed_parent.unique_id, relationship="parent")

        _pages.change_app_model(author, app_id, "choose a different household list for the shared form", configure)
        app = operations.held_app(unit, app_id)
        form = app.get_module(1).get_form(0)
        listing = app.get_module(3)
        saved = pages.fresh_section_save(editor_driver, unit, pages.MODULE_SETTINGS, app_id, listing.unique_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved

        def worker(stage, label, note):
            with serve(unit, None, app_id, runner=formplayer_runner, database=database) as served, served.run(stage):
                web = apps.web(formplayer_runner, served)
                response = web.navigate([])
                chosen = []
                commands = [title, form.name["en"]]
                traversed = []
                for _ in range(7):
                    kind = screen_kind(response)
                    if kind == "form":
                        break
                    if kind == "commands":
                        labels = [one["displayText"] for one in response["commands"]]
                        names = [name for name in commands if name in labels]
                        assert names, response
                        choice = str(labels.index(names[0]))
                        commands.remove(names[0])
                    else:
                        assert kind == "entities" and not response.get("multiSelect"), response
                        ids = [one["id"] for one in response["entities"]]
                        choice = ("household-a", "member-a")[len(chosen)]
                        assert ids == [choice], response
                        chosen.append(choice)
                    traversed.append({"kind": kind, "selection": choice})
                    response = web.navigate([*response.get("selections", []), choice])
                assert screen_kind(response) == "form" and response["title"] == form.name["en"], response
                assert chosen == ["household-a", "member-a"]
                prompt, = [item for item in questions(response["tree"]) if item.get("caption") == label]
                receipt = web.submit(response["session_id"], {prompt["ix"]: note})
                assert receipt["status"] == "success", receipt
                actual = {
                    case_id: CommCareCase.objects.get_case(case_id, unit.domain).case_json.get("status_note")
                    for case_id in ("household-a", "household-b", "member-a", "member-b")
                }
                assert actual == {"household-a": None, "household-b": None, "member-a": note, "member-b": None}, actual
                submitted, = served.hq.submissions
                evidence(stage, {"route": traversed, "submitted": submitted.instance.decode(), "cases": actual})

        worker("shared-parent-source", "Status note", "Visit from the original HQ app")
        later = republish_linked_form(
            author, BASE, app_id, 1, 0, "/data/status_note", "shared-parent",
            capture_source=lambda source: evidence("shared-parent-reader-source", source),
        )
        worker("shared-parent-published", "Record the visit for the linked case", "Visit from the Nova-edited HQ app")
        later()
