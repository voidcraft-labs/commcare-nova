"""The installed worker's Search screen finds each field's label by a key HQ's build derives from its name."""

import pytest

from proof.android import observe
from proof.observe import services
from proof.observe.record import Blobs
from proof.observe.search_address import address_default_database, save_search_prompts
from proof.webapps import hq as webapps_hq

pytestmark = pytest.mark.reader("android")

NAMES = {"leading-space": " zone", "escaped-number-sign": "zone\\#code", "trailing-space": "zone ", "equals": "zone=code"}


def test_installed_search_cannot_open_a_field_whose_label_key_its_strings_lose(android_documents, hq, android_walk_evidence):
    """HQ's build writes the label under ``search_property.m0.<name>``, stripped, on one line of the app strings
    (``commcare_translations.py::dumps``), and Core reads a line's key up to its first ``=``
    (``LocalizationUtils.parseAndAdd``), so Android's Search screen, which reads each field's label as it draws it
    (``QueryRequestUiController.getLabel``), raises for a name ending in a space or holding ``=``, an excluded
    field too, while a leading space and a number sign after a backslash keep their label. The plausible failure:
    Android falling back to another label, so the field would run there."""
    document = android_documents["hq-search"]
    command = "search_command.m0"
    walks = {}
    for label, name in NAMES.items():
        def configure(app, name=name):
            app["cloudcare_enabled"] = True
            app["modules"][0]["search_config"]["properties"] = [
                {"doc_type": "CaseSearchProperty", "name": name, "label": {"en": "Zone"}, "exclude": True},
            ]

        with webapps_hq.authored_project(document, "A") as project:
            save_search_prompts(project, configure)
            with project.released(
                services.formplayer(), database=address_default_database(document), label=label,
            ) as release:
                archive = observe.release_archive(release)
                blobs = Blobs()
                recorded = observe.app(
                    release, blobs, label=f"search-locale-key-{label}", archive=archive, commands=[command],
                    views=True,
                )
                answer = blobs.get_json(recorded["answer"])
        assert answer["install"] == "Installed" and answer["signIn"].startswith("Success("), answer
        walks[label] = answer["walks"][command]

    android_walk_evidence(walks)
    for label in ("leading-space", "escaped-number-sign"):
        steps = walks[label].get("steps", [])
        assert "raised" not in walks[label] and any(step.get("query", {}).get("opened") for step in steps), walks[label]
    for label in ("trailing-space", "equals"):
        raised = walks[label].get("raised") or {}
        key = f"search_property.m0.{NAMES[label]}"
        assert raised.get("class") == "org.javarosa.core.util.NoLocalizedTextException", walks[label]
        assert f"could not find a definition for ID: {key}" in raised.get("message", ""), walks[label]
