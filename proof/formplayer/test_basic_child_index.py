"""A Basic child connection is a generated form element as well as an index."""

import io
from contextlib import contextmanager
from dataclasses import replace
from zipfile import ZipFile

import pytest
from lxml import etree

from proof.editors import pages
from proof.editors.test_advanced_index_identifier import _worker_database
from proof.formplayer import apps
from proof.formplayer.hq import serve
from proof.formplayer.test_advanced_index_unicode import _open_command
from proof.formplayer.test_receiving_answers import _questions
from proof.formplayer.walk import screen_kind
from proof.hq import operations
from proof.hq.check import hq_check
from proof.matrix import ops, registry
from proof.matrix.authoring import Authoring


@contextmanager
def basic_child_connection(editor_driver, name, *, web_apps):
    base = registry.base("hq-case-management")
    configuration = replace(base.configuration, privileges=base.configuration.privileges | {"CLOUDCARE"})
    with hq_check(configuration) as (state, _):
        author = Authoring(state, {}, base.id, editor_driver, state.operation)
        app_id = base.build(author)
        ops.builder_save(author, app_id, 0, 0)
        app = operations.held_app(state, app_id)
        app.cloudcare_enabled = web_apps
        form = app.modules[0].forms[0]
        form.actions.subcases[0].reference_id = name
        form_id = form.unique_id
        app.save()
        saved = pages.fresh_section_save(editor_driver, state, pages.CASE_MANAGEMENT, app_id, form_id)
        assert saved.save and saved.save.status == 200 and not saved.refused, saved
        held = operations.held_app(state, app_id).get_form(form_id)
        assert held.actions.subcases[0].reference_id == name
        yield state, app_id


@pytest.mark.reader("formplayer")
@pytest.mark.parametrize("name", ["child.home", "Ωhome", "აhome", "AⅣhome"],
                         ids=["ascii", "both-xpath-alphabets", "web-xpath-only", "neither-xpath-alphabet"])
def test_basic_child_index_name_reaches_formplayer_through_hq(hq, formplayer_runner, editor_driver, evidence, name):
    from corehq.form_processor.models import CommCareCase

    with basic_child_connection(editor_driver, name, web_apps=True) as (state, app_id):
        with serve(state, None, app_id, runner=formplayer_runner, database=_worker_database(),
                   platforms={"web-apps"}) as release:
            with ZipFile(io.BytesIO(release.archive())) as archive:
                built = etree.fromstring(archive.read("modules-0/forms-0.xml"))
            [link] = built.xpath("//*[local-name()='index']/*[local-name()=$name]", name=name)
            assert link.get("case_type") == "household"
            with release.run("basic-child-index"):
                web = apps.web(formplayer_runner, release)
                menu = _open_command(web, web.navigate(), "Households")
                worker = _open_command(web, menu, "Registration Form")
                if not name.isascii():
                    evidence("basic-child-index-worker-refusal", {"kept": name, "worker": worker})
                    assert worker.get("status") == "error", worker
                    assert "SAXParseException" in worker.get("exception", ""), worker
                    assert not release.hq.submissions
                    return
                assert screen_kind(worker) == "form", worker
                answers = {"Head of household": "Household", "Household reference": "Ref", "First member": "Member"}
                fields = {node["caption"]: node["ix"] for node in _questions(worker["tree"])}
                assert set(answers) <= fields.keys(), fields
                reply = web.submit(worker["session_id"], {fields[key]: value for key, value in answers.items()})
                assert reply["status"] == "success", reply
                [submission] = release.hq.submissions
                tree = etree.fromstring(submission.instance)
                [child] = tree.xpath("//*[local-name()='case'][./*[local-name()='index']/*[local-name()=$name]]", name=name)
                [connection] = child.xpath("./*[local-name()='index']/*[local-name()=$name]", name=name)
                parent = CommCareCase.objects.get_case(connection.text, state.domain)
                stored = CommCareCase.objects.get_case(child.get("case_id"), state.domain)
                [index] = stored.indices
                assert (parent.type, parent.name, stored.type, stored.name) == ("household", "Household", "member", "Member")
                assert (index.identifier, index.referenced_id, index.referenced_type) == (name, parent.case_id, parent.type)
                evidence("basic-child-index-submission", {"name": name, "parent": parent.case_id, "child": stored.case_id})


@pytest.mark.reader("android")
@pytest.mark.parametrize("name", ["child.home", "Ωhome", "აhome", "AⅣhome"],
                         ids=["ascii", "both-xpath-alphabets", "web-xpath-only", "neither-xpath-alphabet"])
def test_installed_android_applies_basic_child_connection_names(hq, editor_driver, evidence, name):
    from proof.android import observe
    from proof.observe.record import Blobs

    with basic_child_connection(editor_driver, name, web_apps=False) as (state, app_id):
        with serve(state, None, app_id, database=_worker_database(), platforms={"android"}) as release:
            blobs, sent, stored = Blobs(), [], []
            observed = observe.app(
                release, blobs, archive=observe.release_archive(release), label="basic-child-index",
                commands=["m0-f0"], delivered=True, views=True, sent=sent, stored=stored,
                questions={
                    "/data/head_name": ["Household"],
                    "/data/household_ref": ["Ref"],
                    "/data/first_member": ["Member"],
                },
            )
            walk = blobs.get_json(observed["answer"])["walks"]["m0-f0"]
            evidence("android-basic-child-index", {
                "name": name,
                "walk": walk,
                "submissions": [xml.decode() for xml in sent],
                "receipts": stored,
            })
            [submission], [receipt] = sent, stored
            [saved] = [step["form"]["saved"] for step in walk["steps"] if "saved" in step.get("form", {})]
            [device_child] = [case for case in saved["cases"] if case["type"] == "member"]
            [device_parent] = [case for case in saved["cases"] if case["type"] == "household"]
            assert device_child["indices"][name] == {
                "relationship": "child", "target": device_parent["id"], "type": "household",
            }
            assert receipt["form"]["normal"], receipt
            for raw in (submission, receipt["form"]["xml"].encode()):
                root = etree.fromstring(raw)
                [child] = root.xpath("//*[local-name()='case'][./*[local-name()='index']/*[local-name()=$name]]", name=name)
                [index] = child.xpath("./*[local-name()='index']/*[local-name()=$name]", name=name)
                assert index.get("case_type") == "household"
                assert receipt["cases"][child.get("case_id")]["type"] == "member"
                assert receipt["cases"][index.text]["type"] == "household"
