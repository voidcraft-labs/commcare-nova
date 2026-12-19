"""Android lays out the counted case children from the worker's restore."""

import pytest

from proof.android import observe
from proof.android.test_case_list_moments import _list, _texts
from proof.android.test_mixed_case_columns import _rows
from proof.matrix import case_child_count as counts
from proof.matrix.mixed_case_columns import web_apps
from proof.observe import services
from proof.observe.record import Blobs
from proof.webapps import hq as webapps_hq


@pytest.mark.reader("android")
def test_android_counts_and_filters_case_children(android_documents, hq, editor_driver, android_evidence):
    document = android_documents["hq-case-lists"]
    with webapps_hq.authored_project(document, "A", configure=web_apps) as project:
        database = counts.patients(document)
        for stage in counts.stages(project, editor_driver, android_evidence):
            label = f"count-{stage}"
            with project.released(services.formplayer(), database=database, label=label) as release:
                blobs = Blobs()
                commands = ["m0-f1", "m1-f0", "m2-f0"]
                record = observe.app(
                    release, blobs, label=label, archive=observe.release_archive(release), commands=commands, views=True,
                )
                answer = blobs.get_json(record["answer"])
                assert answer["install"] == "Installed", answer
                assert answer["signIn"].startswith("Success("), answer
                walks = [answer["walks"][command] for command in commands]
                for walk in walks:
                    assert "raised" not in walk, walk
                patients, filtered, after = [_list(walk["steps"]) for walk in walks]
                android_evidence(stage, {"patients": patients, "filtered": filtered, "after": after})
                counts.check(
                    stage, [_texts(cell) for cell in patients["header"][0]["children"]],
                    _rows(patients), _rows(filtered), _rows(after),
                )
