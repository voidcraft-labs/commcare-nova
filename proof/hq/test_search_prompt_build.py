"""What HQ's build writes of a Search field's address appearance and its received value.

Contract: HQ's build gives an address appearance's prompt ``input="address"``
and then writes a stored ``input_`` over it, writing no ``appearance`` for it,
and writes ``receive`` only for a prompt with no appearance or with a choice
list (``suite_xml/post_process/remote_requests.py::build_query_prompts``:
``if not prop.appearance or prop.itemset.nodeset``). So an address appearance
beside any other ``input_`` leaves the suite's prompt the one that ``input_``
alone gives, and a ``receiver_expression`` beside a stored appearance with no
choice list reaches no runtime. Nova's reader holds the first as its
``input_``'s field (``case-search/appearance-address-beside-an-input-hq-s-build-writes-over-it``)
and drops the second
(``case-search/receiver-expression-hq-s-build-never-writes``), both INERT, and
publishes the prompt without them.

A barcode appearance beside an input type is written as both: the prompt's
``input`` and ``appearance="barcode_scan"``. No runtime reads that appearance
there: Android draws its scanner button only on a prompt with no ``input``
(``QueryRequestUiController.kt::setUpBarCodeScanButton``), and Formplayer gives
Web Apps no prompt appearance (``QueryResponseBean``). Nova's reader holds the
field as its ``input_``'s and drops the appearance
(``case-search/appearance-barcode-scan-beside-an-input-type``, INERT).

The plausible failures: HQ's build writing the address over the stored input,
or an appearance attribute beside it, so a worker would see an address picker
Nova reads as a selection or a date; and HQ's build writing ``receive`` beside
an appearance, so a worker's field would fill from an address Nova's reading
drops.
"""

from __future__ import annotations

import pytest
from lxml import etree

from proof.hq.check import hq_check
from proof.hq.configuration import Configuration

ITEMSET = {
    "instance_id": "item-list:districts",
    "nodeset": "instance('item-list:districts')/districts_list/districts",
    "label": "name",
    "value": "id",
    "sort": "name",
}


def _built_prompt(domain, **fields):
    """The one ``<prompt>`` HQ's build writes for a Search field holding ``fields``."""
    from corehq.apps.app_manager.models import CaseSearch, CaseSearchProperty
    from corehq.apps.app_manager.tests.app_factory import AppFactory
    from corehq.apps.app_manager.tests.util import patch_get_xform_resource_overrides
    from proof.core.test_evaluate import number_form

    factory = AppFactory(domain=domain, build_version="2.54.0")
    module, form = factory.new_basic_module("clients", "client")
    factory.form_requires_case(form, "client")
    form.source = number_form("true()").decode()
    factory.add_module_case_detail_column(module, "short", "name", "Name")
    module.search_config = CaseSearch(
        properties=[CaseSearchProperty.wrap({"name": "district", "label": {"en": "District"}, **fields})],
    )
    with patch_get_xform_resource_overrides():
        suite = etree.fromstring(factory.app.create_suite())
    (prompt,) = suite.iter("prompt")
    return prompt


def _shape(prompt):
    return dict(prompt.attrib), [etree.tostring(child, method="c14n") for child in prompt]


@pytest.mark.parametrize(
    "fields",
    [
        {"input_": "select1", "itemset": ITEMSET},
        {"input_": "select", "itemset": ITEMSET},
        {"input_": "select1", "itemset": ITEMSET, "receiver_expression": "home-region"},
        {"input_": "checkbox", "itemset": ITEMSET},
        {"input_": "date"},
        {"input_": "daterange"},
        {"input_": "slider"},
    ],
    ids=["single-choice", "multiple-choice", "received-choice", "checkboxes", "date", "date-range", "unnamed"],
)
def test_hq_writes_an_address_appearance_beside_another_input_as_that_input(hq, fields):
    with hq_check(Configuration()) as (state, _):
        alone = _built_prompt(state.domain, **fields)
        beside = _built_prompt(state.domain, appearance="address", **fields)

    assert alone.get("input") == fields["input_"]
    assert beside.get("appearance") is None
    assert _shape(beside) == _shape(alone)


@pytest.mark.parametrize("appearance", ["address", "barcode_scan", "map"])
def test_hq_writes_no_receive_beside_an_appearance_without_a_choice_list(hq, appearance):
    with hq_check(Configuration()) as (state, _):
        unbuilt = _built_prompt(state.domain, appearance=appearance, receiver_expression="home-region")
        beside_date = _built_prompt(
            state.domain, appearance=appearance, input_="date", receiver_expression="home-region",
        )
        # The controls: with no appearance, and with a choice list, HQ's build writes the received value.
        plain = _built_prompt(state.domain, receiver_expression="home-region")
        date = _built_prompt(state.domain, input_="date", receiver_expression="home-region")
        choices = _built_prompt(
            state.domain, appearance=appearance, input_="select1", itemset=ITEMSET,
            receiver_expression="home-region",
        )

    assert unbuilt.get("receive") is None and beside_date.get("receive") is None
    assert plain.get("receive") == date.get("receive") == choices.get("receive") == "home-region"


@pytest.mark.parametrize(
    "fields",
    [
        {"input_": "date"},
        {"input_": "daterange"},
        {"input_": "checkbox", "itemset": ITEMSET},
        {"input_": "select1", "itemset": ITEMSET},
        {"input_": "select", "itemset": ITEMSET},
    ],
    ids=["date", "date-range", "checkboxes", "single-choice", "multiple-choice"],
)
def test_hq_writes_a_barcode_appearance_beside_an_input_as_both(hq, fields):
    """The suite prompt is the one the ``input_`` alone gives plus ``appearance="barcode_scan"``, so what a worker
    sees rests on whether a runtime reads that appearance on a prompt with an input type. The plausible failures:
    HQ's build leaving the input out, so the prompt would be a barcode field Nova reads as a date or a choice, or
    leaving the appearance out, so Nova's publish would change nothing there."""
    with hq_check(Configuration()) as (state, _):
        alone = _built_prompt(state.domain, **fields)
        beside = _built_prompt(state.domain, appearance="barcode_scan", **fields)

    assert beside.get("input") == alone.get("input") == fields["input_"]
    assert beside.get("appearance") == "barcode_scan" and alone.get("appearance") is None
    attributes, children = _shape(beside)
    attributes.pop("appearance")
    assert (attributes, children) == _shape(alone)

