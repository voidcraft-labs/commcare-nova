"""Read the household list and the selected household's child table in HQ's Web Apps client."""

import pytest

from proof.matrix.child_choice_labels import exercise_child_labels
from proof.webapps import steps
from proof.webapps.session import Session

pytestmark = pytest.mark.reader("webapps")


def test_web_apps_keeps_a_child_tabs_own_choice_labels(
    hq, formplayer_runner, editor_driver, webapps_documents, evidence,
):
    def worker(release, stage, header):
        followup = release.doc["modules"][0]["forms"][1]["name"]["en"]
        run = Session(release, editor_driver).run([
            *steps.open_app("Member visits"), *steps.choose("Households"), *steps.choose(followup), steps.SCREEN,
            *steps.click("#menu-region #row-family"),
            *steps.click("#case-detail-modal .js-detail-tabs [role='tab']", "Members"), steps.SCREEN,
            # The ordinary detail probe reads the first cell of a row. This tab has two.
            {"eval": """() => [...document.querySelectorAll('#case-detail-modal .js-detail-content tr')]
                .map(row => [...row.cells].map(cell => cell.innerText.trim()))"""},
        ], name=f"child-labels-{stage}")
        table = run.value(-1)
        evidence(stage, {"screens": run.screens, "members": table})
        assert not run.page_errors and not run.dialogs, run.screens
        results, selected = run.screens
        assert [item["text"] for item in results["list"]["headers"]] == [header]
        [family] = results["list"]["rows"]
        assert family["id"] == "row-family" and [cell["text"] for cell in family["cells"]] == ["Well"]
        assert selected["detail"]["tabs"] == [
            {"title": "Household", "active": False}, {"title": "Members", "active": True},
        ]
        # The child table's headings are displayed in capitals by Web Apps.
        assert table == [["MEMBER", header.upper()], ["Juniper", "Complete"]]

    exercise_child_labels(webapps_documents["hq-advanced"], editor_driver, formplayer_runner, worker)
