"""Installed surveys keep HQ's day, timestamp and numeric comparisons through both publishes."""

import pytest

from proof.android import observe
from proof.android.test_form_reads import _app, _completed_walk, _shown
from proof.formplayer.test_form_moments import (
    ANSWER, QUESTION, _check_submission, _moment_stages, _numbers_source, _numbers_submission, _saved_numbers,
    _survey_stages,
)
from proof.webapps import hq as webapps_hq


@pytest.mark.reader("android")
def test_android_keeps_form_comparisons(hq, editor_driver, android_documents, android_evidence):
    with webapps_hq.authored_project(android_documents["hq-empty-search"], "A") as project:
        for stage, xmlns in _moment_stages(project, editor_driver):
            with project.released(None, label=f"survey-{stage}") as release:
                stored = []
                answer, sent = _app(
                    release, observe.release_archive(release), f"survey-{stage}", commands=["m2-f0"],
                    questions={"/data/today_note": [ANSWER]}, views=True, stored=stored,
                )
                android_evidence(stage, {"walk": answer["walks"]["m2-f0"], "stored": stored})
                form = _completed_walk(answer, "m2-f0")
                assert QUESTION in " ".join(_shown(form, "/data/today_note[1]"))
                assert [q["reference"] for screen in form["screens"] for q in screen.get("questions", ())] == [
                    "/data/today_note[1]",
                ]
                [received] = sent
                [receipt] = stored
                assert receipt["form"]["normal"], receipt
                _check_submission(received, xmlns)
                _check_submission(receipt["form"]["xml"].encode(), xmlns)


@pytest.mark.reader("android")
def test_android_keeps_saved_numbers(hq, editor_driver, android_documents, android_evidence):
    document = android_documents["hq-empty-search"]
    with webapps_hq.authored_project(document, "A", configure=_saved_numbers) as project:
        for stage, form in _survey_stages(project, editor_driver, source=_numbers_source):
            with project.released(None, label=f"numbers-{stage}") as release:
                stored = []
                answer, sent = _app(
                    release, observe.release_archive(release), f"numbers-{stage}", commands=["m2-f0"],
                    questions={"/data/selection": ["01"], "/data/amount": ["1"], "/data/codes": ["1"]},
                    views=True, stored=stored,
                )
                android_evidence(stage, {"walk": answer["walks"]["m2-f0"], "stored": stored})
                _completed_walk(answer, "m2-f0")
                [received] = sent
                [receipt] = stored
                assert receipt["form"]["normal"], receipt
                _numbers_submission(received, form.xmlns)
                _numbers_submission(receipt["form"]["xml"].encode(), form.xmlns)
