"""What HQ's build does with an override of a generated string no screen reads, and with one that is no text.

Contract: a runtime reads an app string only where the suite names its locale (Core's
``suite/model/Text.java::evaluate``), or, for Submit, where Formplayer spells it from the command
(``MenuSessionRunnerService.java::generateFormEntrySession``). HQ's build writes every override a
language's ``translations`` holds into that language's strings
(``app_strings.py::SelectKnownAppStrings.app_strings_parts``), so a key whose producer no suite names
(``lib/commcare/generatedStringProducers.ts``, the ``unread`` and ``feature`` rows) is written and read
by nothing: Nova's reading holds it under ``translations-generated-key-with-no-effect``. A value Python
reads as false is dropped before the file is written (``non_empty_only``); any other value that is no
text stops HQ's build (``commcare_translations.py::dumps`` calls ``val.strip()``), which Nova's reading
refuses under ``translations-generated-key-holding-no-text``.

The plausible failures: an HQ build that names one of these locales in a suite (so an override Nova
calls inert would show a worker other text), an HQ build that writes a non-text value (so Nova would
refuse an app HQ builds), and one that keeps a false value (so Nova would drop a string HQ writes).
"""

from lxml import etree

from proof.checks.compare.app_strings import parse_app_strings
from proof.rules.conftest import edited, published


def _search_menu(body):
    """The first menu with a Search screen and a form, by position."""
    for index, module in enumerate(body["modules"]):
        search = module.get("search_config") or {}
        if search.get("properties") and module.get("forms"):
            return index
    raise AssertionError("targeted-search-workflow holds no menu with a Search screen and a form")


def _unread_keys(menu):
    return [
        f"forms.m{menu}f0.submit_notification_label",
        "cchq.referral",
        f"referral_lists.m{menu}",
        f"case_search.m{menu}.again",
        f"case_search_again.m{menu}.again.icon",
        f"case_search.m{menu}.again.audio",
        f"search_command.m{menu}",
        f"m{menu}.case_short.title",
        f"m{menu}.case_long.title",
        "cchq.report_menu",
        f"reports.m{menu}",
    ]


def _locales(suite):
    return set(etree.fromstring(suite).xpath("//locale/@id"))


def test_no_suite_names_an_unread_producer_s_key_though_the_strings_hold_it(hq, documents):
    found = {}

    def configure(body):
        menu = _search_menu(body)
        language = body["langs"][0]
        found.update(menu=menu, language=language)
        strings = body["translations"].setdefault(language, {})
        for key in _unread_keys(menu):
            strings[key] = "Overridden in HQ"
        # The control: a key the suite names.
        strings[f"case_search.m{menu}"] = "Look up a client"

    with published(documents["targeted-search-workflow"], None, configuration="maximum") as app:
        changed = app.spell(doc=edited(configure))
    assert changed.build.complete, changed.build.raised
    menu, language = found["menu"], found["language"]
    locales = _locales(changed.build.files["suite.xml"])
    strings = parse_app_strings(changed.build.files[f"{language}/app_strings.txt"])
    assert f"case_search.m{menu}" in locales
    assert strings[f"case_search.m{menu}"] == "Look up a client"
    for key in _unread_keys(menu):
        assert key not in locales, key
        assert strings[key] == "Overridden in HQ", key


def test_hq_drops_a_false_value_and_cannot_build_any_other_that_is_no_text(hq, documents):
    with published(documents["targeted-search-workflow"], None, configuration="maximum") as app:
        stored = {}

        def spelled(value):
            def configure(body):
                stored["language"] = language = body["langs"][0]
                body["translations"].setdefault(language, {})["modules.m0"] = value

            return app.spell(doc=edited(configure))

        plain = spelled("")
        assert plain.build.complete, plain.build.raised
        language = stored["language"]
        name = parse_app_strings(plain.build.files[f"{language}/app_strings.txt"])["modules.m0"]
        for value in (None, False, 0, [], {}):
            changed = spelled(value)
            assert changed.build.complete, (value, changed.build.raised)
            built = parse_app_strings(changed.build.files[f"{language}/app_strings.txt"])
            assert built["modules.m0"] == name, value
        for value in (3, True, ["Clients"], {"en": "Clients"}):
            changed = spelled(value)
            assert changed.build.files is None, value
            raised = changed.build.raised["create_all_files"]
            assert raised["class"] == "AttributeError", (value, raised)
            assert "strip" in raised["message"], (value, raised)
