"""A survey with no case type still opens directly and sends the same answer after both publishes."""

import json

import pytest
from lxml import etree

from proof.editors import pages
from proof.editors.test_service_visit_journey import _identity
from proof.formplayer import hq as formplayer
from proof.hq import operations, redis as hq_redis
from proof.hq.check import hq_check
from proof.hq.conftest import nova_shaped_upload
from proof.hq.seams import also_granted, api_rate_limits
from proof.matrix import ops, registry, retain
from proof.matrix.author import READER
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.hq_case_management import _source
from proof.observe import casedata
from proof.webapps import steps
from proof.webapps.session import Session


def _submit(release, driver, reader, stage, label):
    if reader == "android":
        from proof.android import observe
        from proof.android.test_form_reads import FORM, _app, _completed_walk, _shown

        receipts = []
        run, sent = _app(
            release, observe.release_archive(release), stage, commands=[FORM],
            controls=True, views=True, delivered=True, stored=receipts, questions={"/data/site": ["Library"]},
        )
        form = _completed_walk(run, FORM)
        assert label in " ".join(_shown(form, "/data/site[1]"))
        [receipt] = receipts
        assert receipt["form"]["normal"] and not receipt["cases"]
        [instance] = sent
        return instance

    with release.run(stage):
        browser = Session(release, driver)._run([
            *steps.open_app("Site visits"), *steps.choose("Visits"),
            *steps.click(steps.MENU_ROW, "Survey", visible=True, within=steps.WITHIN_MS),
            *steps.arrive(form=True),
            {"eval": "() => document.querySelector('#webforms .q').innerText"},
            *steps.answer("0", "Library"), *steps.submit_form(),
        ], release.acting, deadline=180)
        assert not browser.page_errors and not browser.dialogs, (browser.page_errors, browser.dialogs)
        assert any(label in str(item.get("value")) for item in browser.outcomes), browser.outcomes
        [sent] = release.hq.submissions
        return sent.instance


@pytest.mark.parametrize("reader", ["webapps", pytest.param("android", marks=pytest.mark.reader("android"))])
def test_earlier_survey_returns_to_its_own_app(hq, editor_driver, formplayer_runner, evidence, reader):
    from corehq import privileges

    base = registry.base("hq-project-languages")
    with hq_check(base.configuration) as (unit, _):
        author = Authoring(unit, {}, base.id, editor_driver, unit.operation)
        app_id = _pages.new_app(author)
        _pages.rename_app(author, app_id, "Site visits")
        _pages.turn_web_apps_on(author, app_id)
        _pages.new_survey_module(author, app_id, name="Visits")
        label = "Which site?"
        ops.upload_form_source(author, app_id, 0, 0, _source(("site", label, "string")), "site-source")
        assert label in ops.builder_save(author, app_id, 0, 0).stored_source
        original = _identity(unit, app_id)

        def walk(stage, wording):
            assert _identity(unit, app_id) == original
            database = casedata.CaseDatabase(user_id=casedata.USER_ID, username=casedata.USERNAME, user_data=(), cases=())
            with formplayer.serve(unit, None, app_id, runner=formplayer_runner, label=stage, database=database) as release:
                instance = _submit(release, editor_driver, reader, stage, wording)
                root = etree.fromstring(instance)
                assert etree.QName(root).namespace == original[-1]
                assert root.findtext("{*}site") == "Library" and not root.findall(".//{*}case")
                evidence(stage, {"identity": original, "label": wording, "submission": instance.decode()})

        with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
            with author.step("survey-reader"):
                credential = operations.seed_api_user(unit, READER)

        def read(stage, mutations=None):
            with hq_redis.shared(None), unit.committing(), also_granted(privileges.API_ACCESS), api_rate_limits(unit):
                answers = retain.app_reads(author, app_id, credential)
                project, media = retain.project_data_reads(author, app_id, credential)
            source = retain.reading_input(answers, project, media, base, claims="full")
            target = {"appId": app_id, "domain": unit.domain}
            if mutations:
                target["mutations"] = mutations
            [result] = retain.run_bundle([{
                "id": stage, "mode": "first-read", "input": source, "emitApplication": target,
                "holds": [{"key": "app", "pointer": "", "value": None}],
            }])
            assert result["kind"] == "read", result.get("findings")
            evidence(stage + "-review", result)
            return json.loads(source["source"]["body"]), result

        def publish(result, stage, wording):
            app = result["application"]
            pair = app["modules"][0]["case_details"]
            for screen in ("short", "long"):
                assert not {"custom_variables", "type", "print_template"}.intersection(pair[screen])
            with author.step(stage):
                uploaded = operations.apply_upload(unit, nova_shaped_upload(app, app["name"], app_id=app_id))
            assert uploaded.status == 200 and uploaded.response["app_id"] == app_id, uploaded
            assert wording in ops.builder_save(author, app_id, 0, 0).stored_source
            walk(stage, wording)

        # These keys are written only on the historical variant, never by the editor.
        plain, control = read("editor")
        assert not plain["modules"][0]["case_type"]
        assert "doc_type" not in control["application"].get("profile", {})
        marker = {"doc_type": "Profile", "features": {}, "properties": {}}
        ops.set_json(author, app_id, "/profile", marker)
        marked, profile_only = read("profile-only")
        assert marked["profile"] == marker
        assert profile_only["firstPublish"] == control["firstPublish"]
        # Compare both profiles from the very same revision. The unmarked copy
        # is only an in-memory control and is never saved back to HQ.
        with author.step("profile-bytes"):
            app = operations.held_app(unit, app_id)
            built = app.create_profile()
            app.profile = {"features": {}, "properties": {}}
            assert app.create_profile() == built
        for screen in ("short", "long"):
            assert "custom_variables" not in plain["modules"][0]["case_details"][screen]
            ops.set_json(author, app_id, f"/modules/0/case_details/{screen}/custom_variables", None)
        old, first = read("earlier-export")
        for screen in ("short", "long"):
            assert old["modules"][0]["case_details"][screen]["custom_variables"] is None
        assert first["firstPublish"] == control["firstPublish"]
        assert old["profile"] == marker
        assert first["application"]["profile"]["doc_type"] == "Profile"
        walk("earlier-export", label)
        publish(first, "first-publish", label)

        save = pages.fresh_section_save(editor_driver, unit, pages.APP_SETTINGS, app_id, None)
        assert save.save and save.save.status == 200 and not save.refused, save
        reopened, fresh = read("reopened")
        assert reopened["profile"]["doc_type"] == "Profile"
        assert reopened["profile"]["properties"]["cc-show-saved"] == "no"
        for screen in ("short", "long"):
            assert "custom_variables" not in reopened["modules"][0]["case_details"][screen]
        [field] = fresh["held"][0]["found"]["fields"].values()
        assert field["id"] == "site"
        changed = "Which site did you visit?"
        patch = {"label": {"parts": [{"kind": "text", "text": changed}]}}
        _, edited = read("nova-edit", [{
            "kind": "updateField", "uuid": field["uuid"], "targetKind": "text", "patch": patch,
        }])
        # No change to the target's profile on a wording-only update.
        assert "profile" not in edited["application"]
        publish(edited, "second-publish", changed)
        latest, final = read("after-edit")
        assert latest["profile"] == reopened["profile"]
        [saved] = final["held"][0]["found"]["fields"].values()
        assert saved["label"] == patch["label"]
        assert final["firstPublish"] == fresh["firstPublish"]
