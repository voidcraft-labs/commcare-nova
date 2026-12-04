"""Older saved apps carry one extra key under a case detail's settings."""

from proof.editors import compare
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix.authoring import Authoring
from proof.matrix.bases import case_lists


def test_obsolete_detail_type_does_not_choose_the_screen_in_hq(hq, editor_driver):
    from proof.editors.conftest import TWO_LANGUAGE_APP, publish_hq_app
    from proof.matrix import ops

    config = case_lists.BASE.configuration
    with hq_check(config) as (state, record):
        author = Authoring(state, {}, case_lists.BASE.id, editor_driver, state.operation)
        survey_id = publish_hq_app(state, TWO_LANGUAGE_APP)
        cases_id = case_lists.BASE.build(author)
        for app_id, legacy_survey in ((survey_id, True), (cases_id, False)):
            stored = operations.held_app(state, app_id)
            original = compare.build(state, app_id, record, version=stored.version)
            assert not original.errors, original.errors
            for side, label in (("short", "case_long"), ("long", "case_short")):
                detail = getattr(stored.modules[0].case_details, side)
                if legacy_survey:
                    assert detail.to_json()["type"] == f"case_{side}"
                raw = {**detail.to_json(), "type": label}
                ops.set_json(author, app_id, f"/modules/0/case_details/{side}", raw)
            built = compare.build(state, app_id, record, version=stored.version)
            assert not built.errors, built.errors
            assert not compare.differences(original.files, built.files)
