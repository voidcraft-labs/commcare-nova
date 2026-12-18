"""Install HQ's source and both Nova updates. Assert what Android's own views and the lookup companion receive.

The shared fixtures in proof.formplayer.test_case_list_moments explain the Core comparisons. Android's detail pager
has no page when the tab is hidden, and Android alone sends a calculated argument to the lookup companion. A
condition that disappeared from HQ could also hide a value, so the same walks check positive and negative cases.
"""

import pytest

from proof.android import observe
from proof.android.navigation import nav
from proof.formplayer.test_case_list_moments import (
    COMPARISONS, LOOKUP, PATIENTS, TAB, _check_patients, _features,
    _member_stages, _members, _patients, _save_case_lists, _stages,
)
from proof.matrix.authoring import Authoring
from proof.observe import services
from proof.observe.record import Blobs
from proof.webapps import hq as webapps_hq

pytestmark = pytest.mark.reader("android")


def _texts(view):
    """The text of a laid-out cell, empty where no condition matched."""
    return view.get("text", "") + "".join(_texts(child) for child in view.get("children", ()))


def _list(steps):
    return next(step["list"] for step in steps if step["screen"] == "EntitySelectActivity")


def _badges(release, blobs, archive, stage):
    """The menus themselves, which a walk that starts directly at a form command never opens."""
    record = nav(release, blobs, label=f"moments-badges-{stage}", archive=archive, paths=[[], ["m0"]])
    answer = blobs.get_json(record["answer"])
    assert answer["install"] == "Installed", answer

    def item(path, command):
        walked = answer["navs"][path]
        assert "raised" not in walked, walked
        menu = walked["steps"][-1]["menu"]
        [found] = [entry for entry in menu["items"] if entry["id"] == command]
        assert not found.get("badgeAlert"), found
        return found["badge"]

    return item("path:", "m0"), item("path:m0", "m0-f1")


@pytest.mark.parametrize("scenario", tuple(COMPARISONS))
def test_android_keeps_hq_comparisons_beside_a_new_instant_filter(
    android_documents, hq, editor_driver, android_evidence, scenario,
):
    document = android_documents["hq-case-lists"]
    comparison = COMPARISONS[scenario]
    with webapps_hq.authored_project(document, "A", configure=_features) as project:
        author = Authoring(project.unit, {}, document.id, operation=project.unit.operation)
        database = _patients(project, author, comparison)
        for stage in _stages(project, author, scenario, comparison):
            if stage == "first":
                _save_case_lists(project, editor_driver, (0, 2))
            label = f"moments-{scenario}-{stage}"
            with project.released(services.formplayer(), database=database, label=label) as release:
                archive = observe.release_archive(release)
                blobs = Blobs()
                badges = _badges(release, blobs, archive, stage)
                record = observe.app(
                    release, blobs, label=label, archive=archive, commands=["m0-f1", "m1-f0", "m2-f0"], views=True,
                    # Receive the intent without changing the list's selection or order.
                    case_lookup_returns=[{"primary": "Birch", "cancel": True}],
                )
                answer = blobs.get_json(record["answer"])
                assert answer["install"] == "Installed", answer
                walks = answer["walks"]
                for walk in walks.values():
                    assert "raised" not in walk, walk
                patients = _list(walks["m0-f1"]["steps"])
                follow_ups = _list(walks["m1-f0"]["steps"])
                visits = _list(walks["m2-f0"]["steps"])
                tiles = [step["form"]["caseContext"] for step in walks["m2-f0"]["steps"]
                         if "caseContext" in step.get("form", {})]
                android_evidence(stage, {
                    "badges": badges, "patients": patients, "followUps": follow_ups, "visits": visits, "context": tiles,
                })
                [lookup] = patients["lookupReturns"]
                assert lookup["action"] == LOOKUP
                assert lookup["sent"] == {"mode": "after" if comparison.core else "before"}
                assert sorted(lookup["before"]) == list(PATIENTS) and lookup["before"] == lookup["after"]
                tabs = patients["detail"]["tabs"]
                assert [tab["title"] for tab in tabs] == ([TAB] if comparison.core else []), tabs
                assert all("raised" not in tab for tab in tabs), tabs
                headers = [_texts(cell) for cell in patients["header"][0]["children"]]
                columns = [headers.index(header) for header in ("Due", "Period", "Day", "Contact", "Route")]
                [tile] = tiles
                _check_patients(
                    stage, comparison, release.doc["modules"], badges=badges, order=patients["order"],
                    cells=[tuple(_texts(row["children"][at]) for at in columns) for row in patients["rows"]],
                    filtered=follow_ups["order"], due=visits["order"], actions=visits["actions"], context=tile["values"],
                )


def test_android_keeps_a_child_row_filter_on_the_selected_household(android_documents, hq, editor_driver, android_evidence):
    document = android_documents["hq-case-management"]
    with webapps_hq.authored_project(document, "A") as project:
        author = Authoring(project.unit, {}, document.id, editor_driver, project.unit.operation)
        database = _members(project, author)
        for stage in _member_stages(project, author):
            with project.released(services.formplayer(), database=database, label=f"members-{stage}") as release:
                blobs = Blobs()
                record = observe.app(
                    release, blobs, label=f"members-{stage}", archive=observe.release_archive(release),
                    commands=["m0-f1"],
                )
                answer = blobs.get_json(record["answer"])
                assert answer["install"] == "Installed", answer
                walk = answer["walks"]["m0-f1"]
                android_evidence(stage, walk)
                assert "raised" not in walk, walk
                households = _list(walk["steps"])
                assert households["order"] == ["moment-family"]
                [family, members] = households["detail"]["tabs"]
                assert family["title"] == "Household" and members["title"] == "Members", households
                assert members["nodeset"], members
                [by_name, by_property] = members["rows"]["rows"]
                assert "Juniper" in by_name["texts"], by_name
                assert "Willow" in by_property["texts"], by_property
