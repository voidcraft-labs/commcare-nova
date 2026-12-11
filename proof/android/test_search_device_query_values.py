"""One installed Search combines the worker's cases, places, and lookup rows."""

from dataclasses import replace
from io import BytesIO
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

from lxml import etree
import pytest

from proof.android import observe
from proof.editors.conftest import write_evidence
from proof.editors.test_first_advanced_parent_write import republish_linked_form
from proof.hq import operations
from proof.matrix.authoring import Authoring
from proof.matrix.bases import _pages
from proof.matrix.bases.search import BASE, field, save_list_filter, save_search
from proof.observe import casedata, services
from proof.observe.record import Blobs
from proof.observe.search_address import enable_address_search
from proof.webapps import hq as webapps_hq


pytestmark = pytest.mark.reader("android")


def test_installed_search_retains_its_device_values_after_same_app_publish(
    android_documents, hq, editor_driver, android_walk_evidence,
):
    document = android_documents["hq-search"]
    seed = casedata.document_case_database(document)
    sample = next(case for case in seed.cases if case.case_type == "client")
    expected = "client_code = '1:d1:1'"
    database = replace(seed, location="main-district", cases=(
        replace(sample, case_id="device-query-target", name="Search match", indices=(),
                properties=(("client_code", "1:d1:1"), ("standing", "source"))),
        replace(sample, case_id="device-query-control", name="Another client", indices=(),
                properties=(("client_code", "1:d1:2"), ("standing", "other"))),
    ))
    source = """concat("client_code = '", count(instance('casedb')/casedb/case[@case_type = 'client'][standing = 'source']),
                ':', instance('item-list:districts')/districts_list/districts[id = 'd1'][1]/id,
                ':', count(instance('locations')/locations/location[@type = 'district']), "'")"""
    command = "search_command.m1"

    def configure(held):
        held = enable_address_search(held)
        return replace(held, privileges=held.privileges | {"LOCATIONS"})

    observations = {}
    with webapps_hq.authored_project(document, "A", configure=configure) as project:
        unit, app_id = project.unit, project.app_id
        author = Authoring(unit, {}, BASE.id, editor_driver, unit.operation)
        with unit.committing(), author.step("android-search-worker-place"):
            operations.seed_location(unit, "Main district", "main-district")
        _pages.turn_web_apps_on(author, app_id)
        _pages.save_case_actions(author, app_id, 1, 0, updates={"check_note": "/data/check_note"})
        save_list_filter(author, app_id, 1, "")
        # Web Apps requires the current Search workflow. Android opens it from its Search button.
        save_search(
            author, app_id, 1, rows=[source], fields=[field("worker_note", "Worker note", exclude=True)],
            auto_launch=True,
        )
        later = None
        for phase in ("source", "published"):
            if phase == "published":
                later = republish_linked_form(
                    author, BASE, app_id, 1, 0, "/data/check_note", "android-search-device-values",
                )
            with project.released(services.formplayer(), database=database, label=phase) as release:
                blobs = Blobs()
                archive = observe.release_archive(release)
                with ZipFile(BytesIO(archive)) as exported:
                    suite = etree.fromstring(exported.read("suite.xml"))
                storage, = set(suite.xpath(f".//remote-request[command/@id='{command}']//query/@storage-instance"))
                result = observe.app(
                    release, blobs, label=f"device-search-{phase}", archive=archive,
                    commands=[command], views=True, search_answers={storage: {"worker_note": "checked"}},
                )
                answer = blobs.get_json(result["answer"])
                requests = [
                    {"status": item["status"], "params": parse_qs(urlsplit(item["url"]).query)}
                    for item in blobs.get_json(result["hq"]) if "/phone/search/" in item["url"]
                ]
                observations[phase] = {"request": requests, "worker": answer}
                write_evidence(f"android-composed-search-{phase}", observations[phase])
                assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
                # The final search is submitted with the explicit note. The note stays on the screen.
                request = requests[-1]
                assert request["status"] == 200 and "worker_note" not in request["params"], request
                [clause] = request["params"]["_xpath_query"]
                assert clause in (expected, expected.replace("'", '"')), request
                assert any(item["query"] == storage and item["sources"][storage]
                           for item in answer["completedSearches"]), answer
        assert later is not None
        later()
    android_walk_evidence(observations)
