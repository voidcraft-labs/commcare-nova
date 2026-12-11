"""A Save to Case question HQ's form builder saves with a field it requires left empty, and Core's refusal of it.

Contract: each such question in ``hq-questions``' survey (``proof/matrix/variants/questions.py``) is what HQ holds and
builds, and Core refuses every submission of the form that includes it, with the reason Nova's reader names
(``saveToCase.ts::deviceRefusedStructure``, under
``questions/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself``, and a create with no
Case Name or Case Type under ``questions/a-savetocase-create-with-no-case-type-or-no-case-name``). HQ's form builder
opens and saves each again: it keeps every question left empty as it was, and its save leaves the same refusal, but
for a create with no Case Name or Case Type, whose saved properties HQ's build then refuses
(``helpers/validators.py::IndexedFormBaseValidator.check_save_to_case_references``); and it moves a create's element
other than its type, name and owner into the update, a save after which the form submits. The plausible failure: a
structure Core reads, refused by Nova as if a device refused it, which the submission of the form as HQ holds it
would show.
"""

from dataclasses import replace

import pytest
from lxml import etree

from proof.core.test_session import form_step
from proof.editors import compare
from proof.editors.conftest import write_evidence
from proof.editors.test_remaining_save_to_case import _survey_run, _survey_with_case_change
from proof.hq.check import hq_check
from proof.matrix.bases.hq_questions import BASE
from proof.observe.build import arrange
from proof.observe.sessions import admitted

CASE = "{http://commcarehq.org/case/transaction/v2}"
STRUCTURE = "org.javarosa.xml.util.InvalidStructureException"
EMPTY_ID = "The case_id attribute of a <case>  wasn't set"


def _block(source):
    [block] = etree.fromstring(source.encode()).xpath("//*[local-name()='save_visit']")
    return block


def _bind(source, leaf):
    """The bind of ``save_visit``'s case ``leaf``, or None."""
    binds = [
        bind
        for bind in etree.fromstring(source.encode()).xpath("//*[local-name()='bind']")
        if bind.get("nodeset") == f"/data/save_visit/case/{leaf}"
    ]
    return binds[0] if binds else None


def _create(source):
    return [etree.QName(child).localname for child in _block(source).find(f"{CASE}case").find(f"{CASE}create")]


# Each variant, the refusal Core gives, and what HQ's form builder's save keeps of it (True: the same structure).
VARIANTS = {
    "save_to_case_update_with_an_empty_case_id": (
        EMPTY_ID,
        lambda source: _bind(source, "@case_id") is not None and _bind(source, "@case_id").get("calculate") is None,
    ),
    "save_to_case_with_no_case_action": (
        EMPTY_ID,
        lambda source: len(_block(source).find(f"{CASE}case")) == 0 and _bind(source, "@case_id") is None,
    ),
    "save_to_case_with_an_empty_date_modified": (
        "The date_modified attribute of a <case> household-01 wasn't set",
        lambda source: _bind(source, "@date_modified").get("calculate") is None,
    ),
    "save_to_case_create_without_a_name": (
        "One of [case_type, case_name] is missing for case <create>",
        lambda source: _create(source) == ["case_type", "owner_id"],
    ),
    "save_to_case_create_without_a_type": (
        "One of [case_type, case_name] is missing for case <create>",
        lambda source: _create(source) == ["case_name", "owner_id"],
    ),
    "save_to_case_create_without_an_owner_or_user": (
        "One of [user_id, owner_id] is missing for case <create>",
        lambda source: (
            _create(source) == ["case_type", "case_name"] and _bind(source, "@user_id").get("calculate") is None
        ),
    ),
    "save_to_case_create_with_another_element": (
        "Expected one of [case_type, owner_id, case_name], found head",
        lambda source: "head" in _create(source),
    ),
}


# The build error HQ gives once its form builder has saved each variant it no longer builds.
UNBUILT = {
    "save_to_case_create_without_a_name": "save_to_case_missing_case_name",
    "save_to_case_create_without_a_type": "save_to_case_missing_case_type",
}


def _refusal(core_runner, state, app_id, record, form, directory):
    """The run of the survey HQ builds now, answered, and Core's refusal of its submission, or None."""
    built = compare.build(state, app_id, record)
    assert not built.errors, built.errors
    return _run(core_runner, built, form, directory)


def _run(core_runner, built, form, directory):
    with admitted(core_runner, arrange(built.files, directory)) as application:
        assert application["admitted"], application["problems"]
        run = _survey_run(core_runner, application["app"], form, {"/data/full_name": "Left empty"})
    if run["end"] == "submitted":
        return run, None
    assert run["end"] == "submission-refused", run
    return run, form_step(run)["processing"]


@pytest.mark.parametrize("variant", list(VARIANTS))
def test_core_refuses_a_save_to_case_question_left_empty(hq, core_runner, editor_driver, tmp_path, variant):
    from proof.editors import vellum

    message, kept = VARIANTS[variant]
    configuration = replace(BASE.configuration, privileges=BASE.configuration.privileges | {"VELLUM_SAVE_TO_CASE"})
    with hq_check(configuration) as (state, record):
        app_id, form = _survey_with_case_change(state, editor_driver, variant)
        held = form.source
        assert kept(held), held
        run, refusal = _refusal(core_runner, state, app_id, record, form, tmp_path / "held")
        write_evidence(f"{variant}-held", {"source": held, "run": run})
        assert refusal is not None and refusal["class"] == STRUCTURE, run
        assert message in refusal["message"], refusal

        saved = vellum.fresh_open_and_save(editor_driver, state, app_id, form.unique_id)
        assert saved.loaded and saved.saved and not saved.page_errors, saved
        assert kept(saved.stored_source) == (variant != "save_to_case_create_with_another_element"), saved.stored_source
        if variant in UNBUILT:
            built = compare.build(state, app_id, record)
            write_evidence(f"{variant}-saved", {"source": saved.stored_source, "errors": repr(built.errors)})
            assert [error["type"] for error in built.errors] == [UNBUILT[variant]], built.errors
            return
        after, refused = _refusal(core_runner, state, app_id, record, form, tmp_path / "saved")
        write_evidence(f"{variant}-saved", {"source": saved.stored_source, "run": after})
        if variant == "save_to_case_create_with_another_element":
            # The form builder moves the element into the update, and the create Core reads then submits.
            assert _bind(saved.stored_source, "update/head").get("calculate") == "/data/full_name"
            assert refused is None, after
            return
        assert refused is not None and refused["class"] == STRUCTURE, after
        assert message in refused["message"], refused
