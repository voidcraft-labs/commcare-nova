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


def test_the_old_profile_marker_is_metadata_only_at_the_root():
    original = retain.committed_input(registry.HQ_APPS / "hq-project-languages")
    requests = []
    empty = {"properties": {}, "features": {}}
    settings = {
        "properties": {"cc-show-saved": "yes", "cc-show-incomplete": "no"},
        "features": {}, "custom_properties": {},
    }
    marker = {"doc_type": "Profile"}
    for name, profile in {
        "plain": empty,
        "historical": {**empty, **marker},
        "configured": settings,
        "marked": {**settings, **marker},
        "other-root-key": {**marker, "other_setting": None},
        "other-type": {"doc_type": "Other"},
        "not-a-string": {"doc_type": {"value": "Profile"}},
        "active-feature": {**marker, "features": {"sense": "true"}},
        "custom-key": {**marker, "custom_properties": {"doc_type": "Profile"}},
    }.items():
        app = json.loads(original["source"]["body"])
        app["profile"] = profile
        source = {**original["source"], "body": json.dumps(app)}
        requests.append({
            "id": name, "mode": "first-read", "input": {**original, "source": source},
            "holds": [{"key": "app", "pointer": "", "value": None}],
        })
    results = {one["id"]: one for one in retain.run_bundle(requests)}
    for before, after in [("plain", "historical"), ("configured", "marked")]:
        control, marked = results[before], results[after]
        assert control["kind"] == "read", control.get("findings")
        assert marked["kind"] == "read", marked.get("findings")
        assert marked["held"] == control["held"]
        assert marked["firstPublish"] == control["firstPublish"]
        assert any(
            claim.where == "/profile" and claim.at == "/profile/doc_type"
            and claim.key == "schema:Application.profile"
            for claim in parity.records_of(marked["claims"])
        )
    assert results["marked"]["held"][0]["found"]["appSettings"]["showSavedForms"] is True
    for name, key in [("other-root-key", "other_setting"), ("other-type", "doc_type"), ("not-a-string", "doc_type")]:
        [finding] = results[name]["findings"]
        assert finding["code"] == "unrecognized" and finding["detail"]["name"] == "Application.profile." + key
    for name, entry in [
        ("active-feature", "profile-features-sense-true-or-profile-properties-cc-entry-mode"),
        ("custom-key", "profile-custom-properties-any-other-entry-incl-formplayer-keys"),
    ]:
        [finding] = results[name]["findings"]
        assert finding["code"] == "application-and-settings/" + entry
