"""Legacy detail metadata must change neither the accepted app nor its publish disclosures."""

import json

import pytest

from proof.checks import parity
from proof.matrix import registry, retain


@pytest.mark.parametrize("base,menus", [
    ("hq-project-languages", (0,)),
    ("hq-menus", (0, 3, 4)),  # A case list and both survey menus in the same app.
])
def test_earlier_detail_spellings_leave_the_review_unchanged(base, menus):
    original = retain.committed_input(registry.HQ_APPS / base)
    requests = []
    places = {}
    for label, screens, value in [
        ("absent", (), None),
        ("short", ("short",), None),
        ("long", ("long",), None),
        ("old-export", ("short", "long"), None),
        ("before-migration", ("short", "long"), '<age function="age"/>'),
    ]:
        app = json.loads(original["source"]["body"])
        places[label] = set()
        for menu in menus:
            details = app["modules"][menu]["case_details"]
            for screen in screens:
                assert "custom_variables" not in details[screen]
                details[screen]["custom_variables"] = value
                places[label].add(f"/modules/{menu}/case_details/{screen}/custom_variables")
        source = {**original["source"], "body": json.dumps(app)}
        requests.append({
            "id": label, "mode": "first-read", "input": {**original, "source": source},
            "holds": [{"key": "app", "pointer": "", "value": None}],
        })

    answers = retain.run_bundle(requests)
    for result in answers:
        assert result["kind"] == "read", (result["id"], result.get("findings"))
        assert result["held"][0]["found"]["fields"]
        assert result["held"] == answers[0]["held"]
        assert result["firstPublish"] == answers[0]["firstPublish"]
        assert {
            claim.where for claim in parity.records_of(result["claims"])
            if claim.entry == "menus-and-case-lists/legacy-detail-custom-variables-key"
        } == places[result["id"]]
