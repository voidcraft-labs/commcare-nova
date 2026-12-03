"""HQ's suite contributors over Nova's navigation exports.

Each step imports every export of its family (``Application.from_source``),
as ``hq_support.app_sources`` selects them,
names it as Nova's runtime target does (app id, version 1, Nova's server as
the app's base URL and as HQ's own address), and writes what HQ's
hand-assembled suite pipeline (``hq_support.hand_assembled_suite``) makes of
it as ``<scenario>.hq-suite.xml``, with the forms and app strings the
family's Core class reads. Each project space turns on the flags its proof
names, and no other: ``CASE_SEARCH_ADVANCED`` (the search defaults Nova
authors) everywhere, ``SESSION_ENDPOINTS`` for endpoints, and
``FOLLOWUP_FORMS_AS_CASE_LIST_FORM`` for nested menus and no-matches
registration.

- ``case_lists``: the case list scenarios, with their app strings
  (``<scenario>.hq.properties``).
- ``endpoints``: session endpoints, with ``SESSION_ENDPOINTS`` on.
- ``searches(family)``: the seven search corpora (search, prompt, function,
  csql, quote, static-quote, form-link).
- ``nested_menus`` / ``no_matches``: with endpoints, and the form Core
  opens regenerated (``<scenario>.hq.xml``: the second module's first form
  for nested menus, the last module's first form for no-matches).
- ``menu_screens``: menus that show their forms in the menu above and
  registration from the case list, with endpoints, built at the CommCare
  version Nova publishes at (``DEFAULT_COMMCARE_VERSION``): each document's
  suite and, for the two-registrations control, the error HQ's own module
  validator gives its case list (``ModuleValidator.validate_case_list_form``).
- ``localizations(family)``: the localization and worker corpora, each form
  regenerated and, for localization, built at the CommCare version Nova
  publishes at (``DEFAULT_COMMCARE_VERSION``), each language's app strings
  (``<scenario>.hq.<lang>.strings.txt``) and, for the image wording, the
  default table (``<scenario>.hq.default.strings.txt``).

Form-link and nested-menu also load their session-read targeted documents
through ``session_reads``, and search loads ``targeted-inline-search-reads``,
whose "Check in" form reads what its search found. Those archives and
captured app contents come from the targeted corpus and do not join either
family's fixture records.
"""

from proof.hq.configuration import DEFAULT_COMMCARE_VERSION
from proof.native.hq_support import (
    NATIVE_COMMCARE_VERSION,
    NOVA_SERVER_ORIGIN,
    app_sources,
    hand_assembled_suite,
    import_source,
    known_app_strings,
    native_check,
    regenerate_form,
    sha256,
)
from proof.native.steps.session_reads import session_reads

SEARCH_DOMAIN = "nova-search-evidence"
SEARCH_APP_ID = "search-evidence"
ENDPOINT_DOMAIN = "test-domain"
LOCALIZATION_DOMAIN = "nova-localization-evidence"


def _target(app, app_id):
    app._id = app_id
    app.version = 1
    app.custom_base_url = NOVA_SERVER_ORIGIN
    return app


def _check(session, domain, flags):
    return native_check(domain, flags=flags, server_origin=NOVA_SERVER_ORIGIN)


def case_lists(session):
    exports = session.family("case-list")
    sources = app_sources(exports)
    records = []
    with _check(session, SEARCH_DOMAIN, {"CASE_SEARCH_ADVANCED"}):
        for source in sources:
            raw = source.read_bytes()
            app = _target(import_source(raw, SEARCH_DOMAIN), SEARCH_APP_ID)
            (exports / f"{source.stem}.hq.properties").write_text(known_app_strings(app, "en"))
            suite = hand_assembled_suite(app)
            (exports / f"{source.stem}.hq-suite.xml").write_bytes(suite)
            records.append(
                {
                    "scenario": source.stem,
                    "sourceSha256": sha256(raw),
                    "suiteSha256": sha256((exports / f"{source.stem}.suite.xml").read_bytes()),
                    "nativeSuiteSha256": sha256(suite),
                }
            )
    return {"sources": [source.stem for source in sources], "records": records}


def endpoints(session):
    exports = session.family("endpoint")
    records = []
    with _check(session, ENDPOINT_DOMAIN, {"CASE_SEARCH_ADVANCED", "SESSION_ENDPOINTS"}):
        for source in app_sources(exports, "endpoint-*.json"):
            raw = source.read_bytes()
            app = _target(import_source(raw, ENDPOINT_DOMAIN), "endpoint-evidence")
            suite = hand_assembled_suite(app, endpoints=True)
            source.with_suffix(".hq-suite.xml").write_bytes(suite)
            records.append(
                {
                    "scenario": source.stem,
                    "sourceSha256": sha256(raw),
                    "local": source.with_suffix(".suite.xml").read_bytes(),
                    "native": suite,
                }
            )
    return records


def searches(family):
    def run(session):
        exports = session.family(family)
        sources = app_sources(exports)
        records = []
        with _check(session, SEARCH_DOMAIN, {"CASE_SEARCH_ADVANCED"}):
            for source in sources:
                raw = source.read_bytes()
                app = _target(import_source(raw, SEARCH_DOMAIN), SEARCH_APP_ID)
                suite = hand_assembled_suite(app)
                if family == "search" and source.stem == "named-parent":
                    form = app.get_module(0).get_form(0)
                    source.with_suffix(".hq-form.xml").write_bytes(regenerate_form(form, SEARCH_DOMAIN))
                    source.with_suffix(".hq.strings.txt").write_text(known_app_strings(app, "en"))
                (exports / f"{source.stem}.hq-suite.xml").write_bytes(suite)
                records.append(
                    {
                        "scenario": source.stem,
                        "sourceSha256": sha256(raw),
                        "local": (exports / f"{source.stem}.suite.xml").read_bytes(),
                        "native": suite,
                    }
                )
        if family == "form-link":
            session_reads(session, family, "targeted-form-link-session-reads", SEARCH_DOMAIN)
        if family == "search":
            session_reads(session, family, "targeted-inline-search-reads", SEARCH_DOMAIN, module=0, forms=(0,))
        return {"sources": [source.stem for source in sources], "records": records}

    return run


def _child_menu_step(family, pattern, app_id, form_module):
    def run(session):
        exports = session.family(family)
        records = []
        flags = {"CASE_SEARCH_ADVANCED", "FOLLOWUP_FORMS_AS_CASE_LIST_FORM"}
        with _check(session, ENDPOINT_DOMAIN, flags):
            for source in app_sources(exports, pattern):
                raw = source.read_bytes()
                app = _target(import_source(raw, ENDPOINT_DOMAIN), app_id)
                form = app.get_module(form_module(app)).get_form(0)
                source.with_suffix(".hq.xml").write_bytes(regenerate_form(form, ENDPOINT_DOMAIN))
                suite = hand_assembled_suite(app, endpoints=True)
                source.with_suffix(".hq-suite.xml").write_bytes(suite)
                records.append(
                    {
                        "scenario": source.stem,
                        "sourceSha256": sha256(raw),
                        "local": source.with_suffix(".suite.xml").read_bytes(),
                        "native": suite,
                    }
                )
        if family == "nested-menu":
            session_reads(session, family, "targeted-nested-menu-session-reads", ENDPOINT_DOMAIN, endpoints=True)
        return records

    return run


nested_menus = _child_menu_step("nested-menu", "nested-menu-*.json", "nested-menu-evidence", lambda app: 1)
no_matches = _child_menu_step(
    "no-matches", "no-matches-*.json", "no-matches-evidence", lambda app: len(app.modules) - 1
)


def menu_screens(session):
    exports = session.family("menu-screens")
    records = []
    flags = {"CASE_SEARCH_ADVANCED", "SESSION_ENDPOINTS"}
    # HQ builds these at the CommCare version Nova publishes at, not the native proofs' 2.53 default: from 2.54 HQ
    # declares a menu's instances on the menu itself rather than on each of its entries
    # (``feature_support.py::supports_menu_instances``, ``post_process/instances.py::InstancesHelper.update_suite``),
    # which is where Nova's local suite declares them, and Nova publishes at 2.57 and above.
    from corehq.apps.app_manager.helpers.validators import ModuleValidator
    from corehq.apps.app_manager.views.modules import _case_list_form_options

    sources = [
        source for source in app_sources(exports)
        if not source.name.endswith((".screens.json", ".offers.json", ".tiles.json", ".cases.json"))
    ]
    for followups in (False, True):
        enabled = flags | ({"FOLLOWUP_FORMS_AS_CASE_LIST_FORM"} if followups else set())
        with native_check(
            ENDPOINT_DOMAIN, flags=enabled, privileges={"USERCASE"}, commcare_version=DEFAULT_COMMCARE_VERSION,
            server_origin=NOVA_SERVER_ORIGIN,
        ):
            for source in sources:
                roles = source.stem.startswith("case-list-action-roles-")
                # Run the same source with the flag disabled through the actual
                # editor option finder and build validator as the paired control.
                if followups and not roles:
                    continue
                raw = source.read_bytes()
                app = _target(import_source(raw, ENDPOINT_DOMAIN), "menu-screens-evidence")
                errors = sorted(
                    error["type"]
                    for module in app.get_modules()
                    if module.doc_type == "Module"
                    for error in ModuleValidator(module).validate_case_list_form()
                )
                if roles:
                    hosts = [app.get_module(1), app.get_module(2)]
                    offered = [
                        module.case_list_form.form_id in _case_list_form_options(app, module)["options"]
                        for module in hosts
                    ]
                    assert offered == [True, followups], (source.stem, followups, offered)
                    if not followups:
                        assert errors == ["case list form not registration"], (source.stem, errors)
                        continue
                suite = hand_assembled_suite(app, endpoints=True)
                source.with_suffix(".hq-suite.xml").write_bytes(suite)
                if source.stem == "menu-badge-readings":
                    source.with_suffix(".hq.properties").write_text(known_app_strings(app, "en"))
                if source.stem == "first-menu-previous-other-type":
                    source.with_suffix(".m1f0.hq.xml").write_bytes(regenerate_form(app.get_module(1).get_form(0), ENDPOINT_DOMAIN))
                records.append({
                    "scenario": source.stem,
                    "sourceSha256": sha256(raw),
                    "local": source.with_suffix(".suite.xml").read_bytes(),
                    "native": suite,
                    "caseListFormErrors": errors,
                })
    return records


def localizations(family):
    def run(session):
        from corehq.apps.app_manager.models.applications import validate_lang

        exports = session.family(family)
        pattern = "locale-*.json" if family == "localization" else "worker-*.json"
        records = []
        # The localization scenarios build at the CommCare version Nova publishes at: from 2.54 HQ writes an image
        # map's descriptions as app strings (``feature_support.py::supports_alt_text``,
        # ``app_strings.py::_create_custom_app_strings``), which Nova's own archive carries, and Nova publishes at
        # 2.57 and above. The worker scenarios keep the native proofs' default.
        version = DEFAULT_COMMCARE_VERSION if family == "localization" else NATIVE_COMMCARE_VERSION
        with native_check(
            LOCALIZATION_DOMAIN,
            flags={"CASE_SEARCH_ADVANCED"},
            commcare_version=version,
            server_origin=NOVA_SERVER_ORIGIN,
        ):
            for source in app_sources(exports, pattern):
                raw = source.read_bytes()
                app = _target(import_source(raw, LOCALIZATION_DOMAIN), "localization-evidence")
                for lang in app.langs:
                    validate_lang(lang)
                form = app.get_module(0).get_form(0)
                source.with_suffix(".hq.xml").write_bytes(regenerate_form(form, LOCALIZATION_DOMAIN))
                source.with_suffix(".hq-suite.xml").write_bytes(hand_assembled_suite(app))
                # HQ's authored strings and overlay composition, with no stock
                # UI translation catalog (those strings are not Nova's).
                for lang in app.langs if family == "localization" else []:
                    (exports / f"{source.stem}.hq.{lang}.strings.txt").write_text(known_app_strings(app, lang))
                if source.stem == "locale-image-wording":
                    from corehq.apps.app_manager.app_strings import SelectKnownAppStrings
                    catalog = SelectKnownAppStrings(lambda *_args, **_kwargs: {})
                    (exports / f"{source.stem}.hq.default.strings.txt").write_text(catalog.create_default_app_strings(app))
                records.append({"scenario": source.stem, "languages": list(app.langs), "sourceSha256": sha256(raw)})
        if family == "worker":
            from proof.native.steps.worker_groups import restored_audiences
            restored_audiences(exports)
        return records

    return run
