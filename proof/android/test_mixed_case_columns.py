"""Read Android's laid-out cells and case IDs on the same HQ releases as Web Apps."""

import pytest

from proof.android import observe
from proof.android.test_case_list_moments import _list, _texts
from proof.formplayer.test_mixed_case_columns import _check, _patients, _stages, _web_apps
from proof.observe import services
from proof.observe.record import Blobs
from proof.webapps import hq as webapps_hq


@pytest.mark.reader("android")
def test_android_displays_mixed_values_and_filters_by_the_selected_type(
    android_documents, hq, editor_driver, android_evidence,
):
    document = android_documents["hq-case-lists"]
    with webapps_hq.authored_project(document, "A", configure=_web_apps) as project:
        database = _patients(document)
        for stage in _stages(project, editor_driver, android_evidence):
            label = f"mixed-{stage}"
            with project.released(services.formplayer(), database=database, label=label) as release:
                blobs = Blobs()
                commands = ["m0-f1", "m1-f0", "m2-f0"]
                record = observe.app(
                    release, blobs, label=label, archive=observe.release_archive(release), commands=commands, views=True,
                )
                answer = blobs.get_json(record["answer"])
                assert answer["install"] == "Installed", answer
                walks = [answer["walks"][command] for command in commands]
                for walk in walks:
                    assert "raised" not in walk, walk
                patients, numbers, flags = [_list(walk["steps"]) for walk in walks]
                android_evidence(stage, {"patients": patients, "numbers": numbers, "flags": flags})
                _check(
                    stage, release, [_texts(cell) for cell in patients["header"][0]["children"]],
                    [(key, [_texts(cell) for cell in row["children"]])
                     for key, row in zip(patients["order"], patients["rows"], strict=True)],
                    numbers["order"], flags["order"],
                )
