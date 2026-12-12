"""Each installed follow-up must use the tapped patient and count only amber cases of the other type."""

import pytest
from lxml import etree

from proof.android import observe
from proof.android.test_form_reads import _app, _completed_walk, _shown
from proof.formplayer.test_scoped_case_query import (
    ACTION, ANSWERS, VISITS, _check_submission, _database, _visits, _web_apps,
)
from proof.webapps import hq as webapps_hq


@pytest.mark.reader("android")
def test_android_keeps_selected_and_typed_case_reads(hq, editor_driver, android_documents, android_evidence):
    document = android_documents["hq-case-lists"]
    database = _database(document)
    with webapps_hq.authored_project(document, "A", configure=_web_apps) as project:
        for stage, xmlns, note in _visits(project, editor_driver):
            with project.released(None, label=stage, database=database) as release:
                stored = []
                # Walk from home so Android opens every patient on the same installation.
                answer, sent = _app(
                    release, observe.release_archive(release), stage, questions=ANSWERS, views=True, stored=stored,
                )
                assert answer["install"] == "Installed", answer
                android_evidence(stage, {"walks": answer["walks"], "stored": stored})
                for case_id, (_, shown) in VISITS.items():
                    form = _completed_walk(answer, f"m0/m0-f1/@case:{case_id}")
                    questions = [q["reference"] for screen in form["screens"] for q in screen.get("questions", ())]
                    expected = ["/data/visit_note[1]"]
                    assert note in " ".join(_shown(form, expected[0]))
                    if shown:
                        expected.append("/data/reason[1]")
                        assert ACTION in " ".join(_shown(form, expected[1]))
                    assert questions == expected

                # The same menu also offers registration. Identify the follow-ups by the original form's namespace.
                visited = []
                for instance, receipt in zip(sent, stored, strict=True):
                    root = etree.fromstring(instance)
                    if etree.QName(root).namespace == xmlns:
                        case_id = _check_submission(root, xmlns, database)
                        assert receipt["form"]["normal"], receipt
                        saved = etree.fromstring(receipt["form"]["xml"].encode())
                        assert _check_submission(saved, xmlns, database) == case_id
                        visited.append(case_id)
                assert sorted(visited) == sorted(VISITS)
