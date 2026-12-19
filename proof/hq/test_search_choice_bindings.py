"""Search choices need a table in the editor even when the device reads groups."""

import json

import pytest


@pytest.mark.parametrize(("widget", "appearance", "many"), [
    ("select1", "fixture", False),
    ("select", "fixture", True),
    ("checkbox", "checkbox", False),
])
def test_editor_requires_every_binding_for_choices_from_another_source(hq, widget, appearance, many):
    from corehq.apps.app_manager.models import Module
    from corehq.apps.app_manager.views.modules import CaseSearchConfigError, _update_search_properties

    bindings = {
        "instance_id": "item-list:districts",
        "nodeset": "instance('groups')/groups/group",
        "label": "name",
        "value": "@id",
        "sort": "name",
    }

    def save(itemset):
        prompt = {
            "name": "district", "label": "District", "appearance": appearance,
            "is_multiselect": many, "default_value": "", "fixture": json.dumps(itemset),
        }
        [stored] = _update_search_properties(Module.wrap({"doc_type": "Module"}), [prompt])
        return stored

    stored = save(bindings)
    assert stored["input_"] == widget and stored["itemset"] == bindings
    for key in bindings:
        without = {k: v for k, v in bindings.items() if k != key}
        for source in (without, {**without, key: ""}):
            with pytest.raises(CaseSearchConfigError, match=key):
                save(source)
