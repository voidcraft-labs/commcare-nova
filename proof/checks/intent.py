"""Intent checks (decision 16): what HQ builds and what Core runs, against what the Nova document states.

A comparison of two builds cannot see a defect both share, so these checks
hold HQ's state and Core's runtime to the document itself. The expected
values are read from the document (``document.json``'s ``doc``, Nova's
persisted blueprint; a control retains the intent itself, ``intent_of``),
never from Nova's emitter or evaluator; the observed
ones from the document's records: HQ's state after Nova's publish (A, B, and
B-edit for D': the stored app, its identities and its build), the data
dictionary HQ's saves wrote and Core's parse of each form HQ built and of
each form of Nova's local ``.ccz`` (``proof.observe.intent``). This module
judges the records alone, and imports neither HQ nor Django.

On every corpus document the checks are structural:

- **HQ, each module's case type**: the case type HQ holds for the module at
  each position of the wire layout (``app.json@<state>``,
  ``/modules/*/case_type``) is the document's ``caseType`` for that module
  (``''`` where it names none; a synthetic module, which holds a form Nova
  places outside its host, has its host's).
- **HQ, the case properties it learns**: for each form, the custom
  properties the document writes per case type (each case operation's
  ``writes``, the form's own case's among them) are the properties HQ learns the
  form writes (``FormBase.get_all_case_updates``, kept as the identity
  record's ``case_updates``; ``form:<m>.<f>@<state>``, ``/case_updates/*/*``).
  HQ names an attachment property ``attachment:<name>`` under
  ``MM_CASE_PROPERTIES`` (``Form.get_case_property_name_formatter``,
  ``const.ATTACHMENT_PREFIX``), which is read as ``<name>``.
- **HQ, the data dictionary**: each custom property the document writes in a
  slot HQ's save reads is a row HQ's save wrote for its case type
  (``tasks.py::_refresh_data_dictionary_from_app``; ``data_dictionary@<state>``,
  ``/*/*``). Rows accumulate over saves, so only a missing row is a
  difference. The refresh reads three slots, and each write is held to the
  slot HQ's own editors give it (``expected_dictionary``):

  - a form's updates of its menu's case and of the worker's own case
    (``actions.update_case``, ``actions.usercase_update``), only in a menu
    that names a case type (``if not module.is_surveys``,
    ``ModuleBase.is_surveys``: ``case_type == ''``);
  - Save to Case (``form.get_save_to_case_updates``, the form's
    ``case_references_data.save``), only under ``VELLUM_SAVE_TO_CASE``
    (``domain_has_privilege``), for every form of every menu, merged with
    ``dict.update``, so for each case type only the last form (in app order)
    that writes it there counts. Save to Case is where HQ's editors put what
    Case Management cannot state (``_case_management_holds``: a case other
    than the form's own, the worker's or a child of the form's own case, a
    value that is no question's answer as it is or reads a question in a
    repeat the slot does not run in, a write under a condition, a link on the
    form's own case, an open, close or create condition Case Management
    cannot state, a change of a new case before its create, a child of the
    menu's own type, and a held Save to Case block; a form's own close under a
    condition Case Management cannot state, or held there, takes a block of its
    own, ``nova_close``, whose reference names the menu's case type with no
    property, which replaces an earlier form's set for that type all the same),
    and an update of the selected cases in a multi-select menu (HQ builds a form there that opens
    no case without its case management, ``xform.py::XForm._create_casexml``:
    ``default_case_management = False`` for ``is_multi_select()``, while the
    worker's own case is ``_add_usercase``'s, in any menu);
  - an advanced form's ``load_update_cases``: in a module HQ holds as
    ``AdvancedModule`` (read from the state's stored app), a load takes the
    form's own case on a follow-up and the worker's record, the writes the
    first slot above holds in a basic one.

  A child or extension case a form creates (``actions.subcases``) is a slot
  the refresh never reads, so its writes are not expected there; HQ learns
  them all the same (``get_all_case_updates``, above). Nor does it read an
  advanced form's open actions (``open_cases``), which state a registration's
  own case and each create an open action can express, the rest taking Save
  to Case; so in an advanced module the writes only such an operation states
  (``FormIntent.opened_writes``) are expected in no slot.
- **HQ, each attachment path**: each write a control retained before step 5
  stores as a case attachment (its field's ``caseWrite.mode``
  ``attachment``) is an ``attachment`` child
  of a case block of that type in the form HQ built
  (``xform.py::CaseBlock.add_case_updates``), and HQ builds no attachment the
  document does not store as one (``form:<m>.<f>@<state>``, ``/attachments/*/*``),
  read through Core's parse of the form as below.
- **HQ, the profile**: the profile HQ built requires the CommCare version the
  configuration publishes at (``requiredMajor``, ``requiredMinor``,
  ``requiredMinimal``, from the app's build spec), carries the document's
  app name, and sets the seventeen settings a Nova app states: the fifteen
  constants ``NOVA_PROFILE_CONSTANTS`` (fixed here by hand, never read from
  Nova's emitter) and the document's saved and incomplete form lists
  (``cc-show-saved``, ``cc-show-incomplete``, ``yes`` or ``no``), where a
  person's save in HQ (``hq-side.json``'s ``profileProperties``) stated
  another value for one, that value; every other setting the save stated,
  as HQ's template prints it (``True`` for a switch on); and every other
  setting of HQ's settings file as HQ does for an app that sets it not
  (``Application.create_profile``: written only where its
  ``commcare_default`` differs from its ``default``, with the default);
  ``profile.ccpr@<state>`` (``profile_settings``). A control retained before
  the document stated the two settings holds no settings in its intent, and
  is read as an app that states none: every setting as HQ writes it then.
- **The local profile**: each local archive's profile sets the same
  seventeen at the document's values, where a person's save in HQ stated
  another value for one, that value, and where the save turned on the
  detail-view log setting, that setting too (``<archive>/profile.ccpr``): the
  archive is made for the project space the saves were made in, and writes
  what it keeps as HQ's build there does
  (``lib/commcare/keptProfile.ts::targetProfileProperties``). Every
  version it carries is the document's sequence (``local_archive_versions``):
  the profile's ``version``, ``cc-content-version`` and ``cc-app-version``,
  both suite resources it names and ``<suite version>``, every form and
  locale resource and every form's data ``version``; every media resource is
  ``1``. The profile's and the suite's versions are the archive's version,
  the sequence plus the HQ apps the target's deployment held before its
  current one, and no corpus target holds one. A control retained before the
  intent carried the sequence gets no claim.
- **HQ, the add-ons in use**: each add-on HQ's own predicate says the stored
  app uses (``add_ons.py::_ADD_ONS``, each ``used_in_module`` and
  ``used_in_form``, the observation's ``addOnsInUse``) is one the stored
  ``add_ons`` holds ``true`` (``add_ons_in_use``, ``add_ons@<state>``,
  ``/in-use/*``).
- **HQ, each search's CSQL**: every CSQL string build(A)'s searches send in
  proof 3's sessions (each request's ``_xpath_query``), compiled by HQ's case
  search compiler in a case search's context under the configuration's flags
  (``build_filter_from_xpath``, ``proof.observe.sessions.search_compiles``),
  compiles: a refusal is ``csql@A``,
  ``/*/raised/<exception class>/<where HQ raised it>`` (``search_compiles``),
  so HQ refusing an ordering on a time and a related case lookup without its
  flag are two classes.
- **HQ, Web Apps**: the stored app's ``cloudcare_enabled`` is the document's
  declaration (``app.json@<state>``, ``/cloudcare_enabled``).
- **Core, on what HQ built** (Core's own parse of each form HQ built, the
  runner's ``formShape`` op; ``core:form:<m>.<f>@<state>``): each case the
  document says the form creates is a case block whose ``case_type`` is
  that type (``/creates/*``), each custom property the document writes is
  an element of a case block of that type (``/writes/*/*``), and each field
  the document validates has a constraint Core holds at its node
  (``/constraints/*``).
- **Core, on Nova's local ``.ccz``**: each validated field's constraint, the
  same way, on each archive by its own name (``core:local.ccz/form:<m>.<f>``,
  ``core:local-again.ccz/…``, ``core:edit/local.ccz/…``).

Properties are custom ones: the standard properties (``case_name``,
``owner_id``, ``external_id`` and the rest of
``lib/domain/standardCaseProperties.ts``) are case columns HQ keeps through
its own action slots, outside the update map these checks read, and a
parent path (``parent/<name>``) is another case's property.

A form's data node is the field's path in the document's tree: the field's
id under each of its containers' ids (groups, repeats and sections are each
an element of the form's data, and a query-bound repeat's rows are its
``item`` children, CommCare's model iteration).

On a targeted document (one with ``expected.json``), value-level checks run
too: each expectation names an export (``local``, or ``A``, ``B`` or ``B-edit`` for HQ's
build under a configuration, ``minimum`` unless it names one), a form of the
document by its Nova uuid, the request Core's ``evaluate`` op runs there
(answers, constraint checks, expressions, instances, a session and a
restore), and the values it must produce, each at a JSON Pointer into Core's
result. Expected values are fixed by hand from the document's authored
meaning::

    {"intent": [{"id": "...", "export": "local", "configuration": "minimum",
                 "form": "<form uuid>", "restore": "<file in the document's directory>",
                 "request": {...}, "expect": [{"pointer": "/constraints/0/result", "value": "constraint"}]}]}

On a migration witness (``proof.checks.corpus.Document.migration_witness``)
A is the retained export of the app from before a migration, which states
another document than D, so every check here judges B, its build and its
bodies, and D's local archives, never A: no state of A, no search build(A)'s
sessions sent, no walk of A, and no expectation naming A.

Where Core raised on what the check reads, the records hold what it said.
A form Core's parser refused is the bar's to report: the bar holds Core's
admission of the same build or archive, which parses every form the same
way (``admission@<state>``, ``admission@local.ccz``), so every structural
check leaves that form out and reports nothing more for it, and so does
an expectation whose request runs in it. Where Core's evaluate raised on
an expectation's request in a form Core parses, or in a case list, the
check stops with it (``CoreRaised``): the observation was made, and there
is nothing to compare. An expectation that cannot run because HQ
built nothing (a refused publish or a failed build) or Core did not admit
the local archive is the bar's to report (``import@<state>``,
``<step>@<state>``, ``admission@local.ccz``), and nothing more is reported
for it; one whose form HQ's build does not hold is refused at
``/no-form-file``.

A targeted document may also hold ``formplayer-session.json``: the session
values Formplayer gives a form (``FormplayerInstanceInitializer``'s app
version and device id), keyed by the data path a hidden value holds them at.
Where a state's record holds Formplayer's walk (the lane with the readers),
each submission holding such a path must hold the file's value there
(``formplayer_session_values``), so a pin that changes Formplayer's value
fails here until Preview's constant (``lib/preview/platform.ts``) moves.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field, replace

from lxml import etree

from proof.checks import observations
from proof.checks.corpus import WEB_APPS, CorpusLayoutError
from proof.checks.differences import Difference, pointer_token
from proof.observe.intent import (
    DEFAULT_CONFIGURATION,
    expectations,
    form_file,
    form_files,
    form_position,
)
from proof.observe.intent import (
    FORM_FILE as FORM_POSITION,
)
from proof.observe.outcome import outcome_from_record

CASE_XMLNS = "http://commcarehq.org/case/transaction/v2"
ATTACHMENT_PREFIX = "attachment:"  # commcare-hq corehq/apps/app_manager/const.py::ATTACHMENT_PREFIX
# lib/domain/standardCaseProperties.ts::STANDARD_CASE_LIST_PROPERTY_DATA_TYPES, and HQ's own name for the case
# name in its update map (xform.py::CaseBlock.add_case_updates writes "name" as case_name), which Nova refuses as
# an authored property name (lib/domain/casePropertyName.ts). And the case's own type, which a Save to Case
# block's save reference lists when it creates, guards or retypes (as Vellum's saveToCase.js::getCaseSaveData
# does), which HQ hands on as a property (models/forms.py::FormBase.get_save_to_case_updates) and requires of
# every create (helpers/validators.py::IndexedFormBaseValidator.check_save_to_case_references), and which Nova
# refuses as an authored property name (lib/commcare/constants.ts::RESERVED_CASE_PROPERTIES).
STANDARD_PROPERTIES = frozenset(
    {"case_id", "case_name", "case_type", "date_opened", "last_modified", "owner_id", "external_id", "status", "name"}
)
CONTAINER_KINDS = frozenset({"group", "repeat", "section"})
# The worker's own case, which a form writes and nothing creates (lib/domain/usercase.ts::USERCASE_CASE_TYPE;
# HQ's app_manager/const.py::USERCASE_TYPE).
USERCASE_TYPE = "commcare-user"


def _custom(prop):
    return isinstance(prop, str) and prop not in STANDARD_PROPERTIES and "/" not in prop


# What the document states ------------------------------------------------------


@dataclass
class FormIntent:
    """What the document says one form does."""

    uuid: str
    module_type: str | None
    writes: dict = field(default_factory=dict)  # case type -> {property: mode}, every write below
    creates: set = field(default_factory=set)  # case types the form creates
    validations: dict = field(default_factory=dict)  # field uuid -> data path below the data root
    form_type: str | None = None
    multiple: bool = False  # the menu HQ holds the form in selects several cases
    # case type -> {property: mode}, the writes Case Management states (on a control retained before step 5, its
    # fields' caseWrite)
    field_writes: dict = field(default_factory=dict)
    operation_writes: dict = field(default_factory=dict)  # case type -> {property}, the writes Save to Case holds
    # case type -> {property}, the writes only an operation that opens a case states (a create, or a
    # registration's own case): in a form HQ holds in an advanced menu, an open action's (``open_cases``) where
    # one can state it, which the data dictionary refresh never reads. Empty on a control retained without it.
    opened_writes: dict = field(default_factory=dict)
    # The module kinds ("basic", "advanced") in which the form's own close is a Save to Case block of its own
    # (``nova_close``), which names the module's case type in the form's save references (``_own_close_alone``).
    # Empty on a control retained without it.
    own_close_alone: set = field(default_factory=set)
    # A shared entry (``Form.shadowOf``): HQ holds no XForm of its own and merges the form it opens into it
    # (``ShadowForm._merge_actions``), so it states that form's writes and no file of its own.
    shared: bool = False


@dataclass
class Intent:
    """What the document states that HQ and Core must hold: per wire position, its modules and forms."""

    app_name: str
    modules: list  # [(case type or "", [FormIntent])] in wire order
    # The saved and incomplete form lists the document shows, {"showSavedForms", "showIncompleteForms"}; None on a
    # control retained before the document stated them, read as an app that states no setting.
    settings: dict | None = None
    # The document's sequence, the mutation sequence its local archives were compiled at; None on a control
    # retained before the intent carried it, which makes no claim of the archives' versions.
    sequence: int | None = None


# The fifteen settings every Nova app states at the value a device reads where a profile names none
# (lib/commcare/appProfileSettings.ts::appProfileProperties, finding 40), fixed here by hand.
NOVA_PROFILE_CONSTANTS = {
    "cc-fuzzy-search-enabled": "no",
    "cc-gps-auto-capture-accuracy": "10",
    "cc-content-valid": "no",
    "cc-autoup-freq": "freq-never",
    "cc-enable-tts": "no",
    "cc-autosync-freq": "freq-never",
    "cc-days-form-retain": "-1",
    "cc-inflation-target-density": "none",
    "cc-label-required-questions-with-asterisk": "no",
    "cc-login-duration-seconds": "86400",
    "cc-maps-default-layer": "normal",
    "cc-resize-images": "none",
    "logenabled": "Enabled",
    "unsent-number-limit": "5",
    "unsent-time-limit": "5",
}


# The settings beside the seventeen that a local archive made for a project space writes at the value the project
# space holds (lib/commcare/targetFacts.ts::KEPT_PROFILE_PROPERTY_KEYS), fixed here by hand.
LOCAL_KEPT_UNSTATED = ("cc-log-entity-detail-enabled",)


def hq_profile_text(value):
    """The text HQ's profile template writes for a stored setting value, or None where it writes none
    (``Application.create_profile`` keeps a value only where it is truthy, and the template prints it)."""
    if not value:
        return None
    return str(value)


def stated_settings(intent: Intent, *, seeds=True) -> dict | None:
    """The seventeen profile settings the document states, by key, or None where its intent states none. With
    ``seeds`` false (an app Nova brought in from CommCare HQ, whose publish seeds none: ``seeds: "target"``), only the
    two the app owns: each of the fifteen others is what HQ holds of the app, or nothing."""
    if intent.settings is None:
        return None
    lists = {
        "cc-show-saved": intent.settings["showSavedForms"],
        "cc-show-incomplete": intent.settings["showIncompleteForms"],
    }
    owned = {key: "yes" if shown else "no" for key, shown in lists.items()}
    return {**NOVA_PROFILE_CONSTANTS, **owned} if seeds else owned


def _field_paths(doc, form_uuid):
    """Each field under a form, with its data path below the data root (its containers' ids, then its own)."""
    order = doc.get("fieldOrder") or {}
    fields = doc.get("fields") or {}
    found = []

    def walk(parent, prefix):
        for uuid in order.get(parent, []):
            item = fields.get(uuid)
            if item is None:
                raise CorpusLayoutError(f"The document's fieldOrder names the field {uuid}, which it does not hold.")
            path = f"{prefix}/{item['id']}"
            found.append((uuid, item, path))
            if item.get("kind") in CONTAINER_KINDS:
                # A query-bound repeat is CommCare's model iteration, whose rows are the repeat's <item>
                # children (Vellum src/modeliteration.js, the row node's id "item").
                query = item.get("kind") == "repeat" and item.get("repeat_mode") == "query_bound"
                walk(uuid, f"{path}/item" if query else path)

    walk(form_uuid, "")
    return found


def document_intent(document_json) -> Intent:
    """The intent the document states, placed by the wire layout ``document.json`` records."""
    doc = document_json.get("doc") if isinstance(document_json, dict) else None
    wire = (document_json.get("wire") or {}).get("modules") if isinstance(document_json, dict) else None
    if not isinstance(doc, dict) or not isinstance(wire, list):
        raise CorpusLayoutError("document.json holds no doc and wire.modules, so the document's intent is unreadable.")
    modules = doc.get("modules") or {}
    forms = doc.get("forms") or {}
    module_of = {f: m for m, members in (doc.get("formOrder") or {}).items() for f in members}
    placed = []
    for wire_module in wire:
        synthetic = wire_module.get("synthetic")
        host = synthetic.get("hostModuleUuid") if isinstance(synthetic, dict) else wire_module["uuid"]
        module = modules.get(host)
        if module is None:
            raise CorpusLayoutError(f"The wire layout places the module {host}, which the document does not hold.")
        case_type = module.get("caseType") or ""
        # A synthetic module holds one form outside its host's case list, so it selects nothing itself.
        selection = (module.get("caseListConfig") or {}).get("selection") or {}
        multiple = not isinstance(synthetic, dict) and selection.get("kind") == "multiple"
        intents = []
        for form_uuid in wire_module["forms"]:
            form = forms.get(form_uuid)
            if form is None:
                raise CorpusLayoutError(
                    f"The wire layout places the form {form_uuid}, which the document does not hold."
                )
            owner = modules.get(module_of.get(form_uuid)) or module
            parent_uuid = (form.get("shadowOf") or {}).get("form")
            if parent_uuid is not None and forms.get(parent_uuid) is not None:
                # A shared entry states what the form it opens states, from that form's own menu.
                parent_owner = modules.get(module_of.get(parent_uuid)) or owner
                opened = _form_intent(doc, parent_uuid, forms[parent_uuid], parent_owner.get("caseType"), multiple)
                intents.append(replace(opened, uuid=form_uuid, shared=True))
            else:
                intents.append(_form_intent(doc, form_uuid, form, owner.get("caseType"), multiple))
        placed.append((case_type, intents))
    settings = doc.get("appSettings")
    sequence = document_json.get("compiledAtSeq")
    return Intent(
        app_name=doc.get("appName") or "",
        modules=placed,
        settings=(
            {key: bool(settings[key]) for key in ("showSavedForms", "showIncompleteForms")}
            if isinstance(settings, dict)
            else None
        ),
        sequence=sequence if isinstance(sequence, int) else None,
    )


def intent_json(intent: Intent) -> dict:
    """The intent as JSON, as a control retains it (``proof.checks.controls``), sets as sorted lists."""

    def form_json(form):
        return {
            "uuid": form.uuid,
            "moduleType": form.module_type,
            "writes": form.writes,
            "creates": sorted(form.creates),
            "validations": form.validations,
            "formType": form.form_type,
            "multiple": form.multiple,
            "fieldWrites": form.field_writes,
            "operationWrites": {case_type: sorted(props) for case_type, props in form.operation_writes.items()},
            "openedWrites": {case_type: sorted(props) for case_type, props in form.opened_writes.items()},
            "ownCloseAlone": sorted(form.own_close_alone),
            **({"shared": True} if form.shared else {}),
        }

    return {
        "appName": intent.app_name,
        "modules": [[case_type, [form_json(form) for form in forms]] for case_type, forms in intent.modules],
        **({"settings": intent.settings} if intent.settings is not None else {}),
        **({"sequence": intent.sequence} if intent.sequence is not None else {}),
    }


def intent_from_json(value) -> Intent:
    """The intent a control retains (``intent_json``)."""

    def form_of(held):
        return FormIntent(
            uuid=held["uuid"],
            module_type=held["moduleType"],
            writes=held["writes"],
            creates=set(held["creates"]),
            validations=held["validations"],
            form_type=held["formType"],
            multiple=held["multiple"],
            field_writes=held["fieldWrites"],
            operation_writes={case_type: set(props) for case_type, props in held["operationWrites"].items()},
            opened_writes={case_type: set(props) for case_type, props in (held.get("openedWrites") or {}).items()},
            own_close_alone=set(held.get("ownCloseAlone") or ()),
            shared=held.get("shared") is True,
        )

    return Intent(
        app_name=value["appName"],
        modules=[(case_type, [form_of(form) for form in forms]) for case_type, forms in value["modules"]],
        settings=value.get("settings"),
        sequence=value.get("sequence"),
    )


def intent_of(document, *, edit=False) -> Intent:
    """What D (or D', ``edit``) states: read from its ``document.json``, or, for a control, the intent it retains
    (``Document.derived``), so a control's expectations never depend on the shape of Nova's document."""
    held = document.derived("intent", edit=edit)
    if held is not None:
        return intent_from_json(held)
    return document_intent(document.edit_document if edit else document.document)


# The question kinds whose answer is a file (lib/domain/fields captureFieldKinds), the only questions a
# ``capture-link`` names.
CAPTURE_KINDS = frozenset({"image", "audio", "video", "signature", "file"})
# The question kinds Case Management offers a condition on (case_config_utils.js, ``getQuestions('select
# select1')``, widened by Hidden Values and labels).
STATEABLE_KINDS = frozenset({"single_select", "multi_select", "hidden", "label"})


@dataclass
class _FormFacts:
    """What one form's case management rules read: its questions (each with the repeat it stands in), its
    operations, whether it registers its case, and the case types some menu names."""

    fields: dict  # field uuid -> field
    repeat_of: dict  # field uuid -> the uuid of the repeat it stands in, or None
    operations: list
    registration: bool
    form: dict
    menu_types: frozenset
    module_type: str
    several_cases: bool  # a follow-up or close form of a menu that selects several cases


def _form_facts(doc, form_uuid, form, module_type, multiple):
    fields = doc.get("fields") or {}
    order = doc.get("fieldOrder") or {}
    repeat_of = {}

    def walk(parent, repeat):
        for uuid in order.get(parent, []):
            item = fields.get(uuid)
            if item is None:
                continue
            repeat_of[uuid] = repeat
            walk(uuid, uuid if item.get("kind") == "repeat" else repeat)

    walk(form_uuid, None)
    return _FormFacts(
        fields=fields,
        repeat_of=repeat_of,
        operations=list(form.get("caseOperations") or ()),
        registration=form.get("type") == "registration",
        form=form,
        menu_types=frozenset(
            module.get("caseType") for module in (doc.get("modules") or {}).values() if module.get("caseType")
        ),
        module_type=module_type or "",
        several_cases=multiple and form.get("type") in ("followup", "close"),
    )


def _term(value):
    return value.get("term") if isinstance(value, dict) and value.get("kind") == "term" else None


def _bare_read(value):
    """The question an expression reads bare (a field read with no filter and no role), or None."""
    term = _term(value)
    if not isinstance(term, dict) or term.get("kind") != "field":
        return None
    if term.get("filters") is not None or term.get("role") is not None:
        return None
    return term.get("uuid")


def _answer_question(facts, value):
    """The question whose answer, as it is, ``value`` saves (a bare read, or the link to a capture's file), where
    HQ's Case Management takes it as a question path: a question of this form that is no label or container."""
    term = _term(value)
    if not isinstance(term, dict):
        return None
    if term.get("kind") == "capture-link":
        uuid = term.get("field")
        if (facts.fields.get(uuid) or {}).get("kind") not in CAPTURE_KINDS:
            return None
    else:
        uuid = _bare_read(value)
    item = facts.fields.get(uuid)
    if uuid not in facts.repeat_of or item is None:
        return None
    if item.get("kind") == "label" or item.get("kind") in CONTAINER_KINDS:
        return None
    return uuid


def _slot_values(operation):
    return [
        *(operation.get(slot) for slot in ("name", "rename", "owner") if operation.get(slot) is not None),
        *((write.get("value") for write in operation.get("writes") or ())),
    ]


def _values_stateable(facts, operation, repeat=None):
    """Each value saves one question's answer as it is, from a question in no repeat or in ``repeat``, with no
    condition on any write."""
    if any(write.get("condition") is not None for write in operation.get("writes") or ()):
        return False
    for value in _slot_values(operation):
        uuid = _answer_question(facts, value)
        if uuid is None:
            return False
        if facts.repeat_of.get(uuid) not in (None, repeat):
            return False
    return True


def _compared(value):
    """A literal or a choice compared with a question: ``("literal", value)``, ``("choice", field, options)``."""
    leaf = _term(value) if _term(value) is not None else value
    if not isinstance(leaf, dict):
        return None
    if leaf.get("kind") == "literal":
        return ("literal", leaf.get("value"))
    if leaf.get("kind") == "choice":
        return ("choice", leaf.get("field"), list(leaf.get("options") or ()))
    return None


def _inline_options(item):
    if item.get("kind") not in ("single_select", "multi_select"):
        return None
    source = item.get("optionsSource") or {}
    return source.get("options") if source.get("kind") == "inline" else None


def _condition_stateable(facts, condition, *, own, repeat):
    """Whether Case Management states ``condition`` (xform.py::XForm.action_relevance): absent or match-all; a
    question alone; a question equal to one string, or to one of its own inline choices; a multi-select holding
    one value; asked of a question it offers, in the subject's repeat, with an answer that holds no apostrophe
    (and, on the form's own case, neither starts nor ends with a double quote)."""
    if condition is None or condition.get("kind") == "match-all":
        return True
    question, compared = _bare_read(condition), None
    if question is None and condition.get("kind") == "eq":
        left, right = _bare_read(condition.get("left")), _bare_read(condition.get("right"))
        if (left is None) == (right is None):
            return False
        question = left if left is not None else right
        compared = _compared(condition.get("right") if left is not None else condition.get("left"))
        if compared is None:
            return False
    elif question is None and condition.get("kind") == "multi-select-contains":
        values = condition.get("values") or ()
        if condition.get("quantifier") != "any" or len(values) != 1:
            return False
        question = _bare_read(condition.get("property"))
        compared = _compared(values[0])
        if question is None or compared is None:
            return False
    elif question is None:
        return False
    item = facts.fields.get(question)
    if item is None or question not in facts.repeat_of:
        return False
    answer = None
    if compared is not None:
        if compared[0] == "literal":
            if not isinstance(compared[1], str):
                return False
            if _inline_options(item) is not None:
                return False
            answer = compared[1]
        else:
            _, field, options = compared
            match = [o for o in _inline_options(item) or () if len(options) == 1 and o.get("uuid") == options[0]]
            if field != question or not match:
                return False
            answer = match[0].get("value")
    if item.get("kind") not in STATEABLE_KINDS:
        return False
    if facts.repeat_of.get(question) not in (None, repeat):
        return False
    if isinstance(answer, str) and ("'" in answer or (own and (answer.startswith('"') or answer.endswith('"')))):
        return False
    return True


def _changes(operation, create_uuid):
    target = operation.get("target") or {}
    return (
        operation.get("action") in ("update", "close")
        and target.get("kind") == "op"
        and target.get("opUuid") == create_uuid
    )


def _holds_save_to_case(operation):
    return (operation.get("placement") or {}).get("kind") == "save-to-case"


def _own_slot_holds(facts, own):
    """Whether Case Management's own slot states the form's own case (lib/commcare/placement.ts's own-slot
    rules, restated): no link, no write condition, every value one question's answer as it is from a question in
    no repeat, and on a registration an open and a close condition it states and no change of the new case
    standing before its create. A held Save to Case block stays where it is."""
    if own is None or _holds_save_to_case(own) or own.get("links"):
        return False
    if not _values_stateable(facts, own):
        return False
    if facts.registration:
        for condition in (facts.form.get("openCondition"), facts.form.get("closeCondition")):
            if not _condition_stateable(facts, condition, own=True, repeat=None):
                return False
        if any(_changes(operation, own.get("uuid")) for operation in facts.operations):
            return False
    return True


def _case_management_holds(facts, operation, own):
    """Whether HQ's Case Management can state ``operation``: the form's own case (``own``), the worker's own
    record, or a child created with one ``parent`` index to the form's own case where Case Management states that
    case too (``actions.subcases`` beside ``open_case``). Each saves questions' answers as they are, from where
    the slot reads them, with no condition on a write, and holds no Save to Case block; the own case states its
    form's conditions and is neither linked nor changed before it is created (``_own_slot_holds``), and a child
    states its own condition, takes a menu's case type, is named from its own repeat and is changed by no later
    operation but a close. What it cannot state takes a Save to Case block, which is where HQ's editors put it
    (the module docstring)."""
    if _holds_save_to_case(operation):
        return False
    action = operation.get("action")
    if action == "own":
        return _own_slot_holds(facts, operation)
    target = operation.get("target") or {}
    if action == "update":
        if operation.get("caseType") != USERCASE_TYPE or target.get("kind") != "worker-record":
            return False
        # One form has one worker's-record slot, which the first update that can take it takes.
        first = next(
            (
                op
                for op in facts.operations
                if op.get("action") == "update"
                and (op.get("target") or {}).get("kind") == "worker-record"
                and not _holds_save_to_case(op)
                and _values_stateable(facts, op)
            ),
            None,
        )
        return first is operation
    if action != "create" or target.get("idFrom") is not None or own is None or facts.several_cases:
        return False
    # A child of the menu's own case type takes Save to Case unless a publish held it in a subcase slot.
    if operation.get("caseType") == facts.module_type and (operation.get("placement") or {}).get("kind") != "basic":
        return False
    if facts.registration and not _own_slot_holds(facts, own):
        return False
    links = operation.get("links") or ()
    link_target = (links[0].get("target") or {}) if len(links) == 1 else {}
    to_own = (
        link_target.get("kind") == "op" and link_target.get("opUuid") == own.get("uuid")
        if facts.registration
        else link_target.get("kind") == "session"
    )
    if len(links) != 1 or links[0].get("identifier") != "parent" or links[0].get("relationship") != "child":
        return False
    if not to_own or operation.get("caseType") not in facts.menu_types:
        return False
    repeat = (operation.get("forEach") or {}).get("repeat")
    if not _values_stateable(facts, operation, repeat):
        return False
    name = _answer_question(facts, operation.get("name")) if operation.get("name") is not None else None
    if name is not None and facts.repeat_of.get(name) != repeat:
        return False
    if not _condition_stateable(facts, operation.get("condition"), own=False, repeat=repeat):
        return False
    # No later change of the new case, but the close that shares its slot: the first operation after it that
    # names it, a close of it in the same repeat whose condition Case Management states.
    created = operation.get("uuid")
    changers = [op for op in facts.operations if _changes(op, created)]
    if not changers:
        return True
    index = next(i for i, op in enumerate(facts.operations) if op is operation)
    sharer = next((op for op in facts.operations[index + 1 :] if _names(op, created)), None)
    return (
        changers == [sharer]
        and sharer.get("action") == "close"
        and (sharer.get("forEach") or {}).get("repeat") == repeat
        and not _holds_save_to_case(sharer)
        and _condition_stateable(facts, sharer.get("condition"), own=False, repeat=repeat)
    )


def _names(operation, create_uuid):
    """Whether ``operation`` names the case ``create_uuid`` makes: its target, a link, or an ``id-of`` anywhere
    in its stored values."""

    def mentions(node):
        if isinstance(node, dict):
            if node.get("kind") == "op" and node.get("opUuid") == create_uuid:
                return True
            if node.get("kind") == "id-of" and node.get("opUuid") == create_uuid:
                return True
            return any(mentions(child) for child in node.values())
        if isinstance(node, list):
            return any(mentions(child) for child in node)
        return False

    return mentions({key: value for key, value in operation.items() if key != "placement"})


def _form_intent(doc, uuid, form, module_type, multiple=False):
    """What one form states: every case change is one of its case operations (``caseOperations``), the form's
    own case (``own``, of the module's case type) first. A write through an index (``via``) saves to another
    case, whose key HQ keeps as the path ``parent/<name>``, so it is no custom property of either case here.

    A control retained before step 5 keeps the intent its document stated then, field writes included
    (``intent_of``), so this reads only a document in the shape its corpus emission wrote."""
    intent = FormIntent(uuid=uuid, module_type=module_type, form_type=form.get("type"), multiple=multiple)
    if form.get("type") == "registration" and module_type:
        intent.creates.add(module_type)
    for field_uuid, item, path in _field_paths(doc, uuid):
        if item.get("validate") is not None:
            intent.validations[field_uuid] = path
    operations = form.get("caseOperations") or ()
    own_case = next((operation for operation in operations if operation.get("action") == "own"), None)
    facts = _form_facts(doc, uuid, form, module_type, multiple)
    opening = {}
    other = {}
    for operation in operations:
        own = operation.get("action") == "own"
        case_type = module_type if own else operation.get("caseType")
        if not case_type:
            continue
        if operation.get("action") == "create":
            intent.creates.add(case_type)
        opens = operation.get("action") == "create" or (own and form.get("type") == "registration")
        for write in operation.get("writes") or ():
            prop = write.get("property")
            if not write.get("via") and _custom(prop):
                (opening if opens else other).setdefault(case_type, set()).add(prop)
        # A several-case menu's own case is saved per selected case in a Save to Case block: HQ builds no case
        # management there (xform.py::XForm._create_casexml, default_case_management = False).
        managed = _case_management_holds(facts, operation, own_case) and not (
            own and multiple and form.get("type") != "registration"
        )
        if not managed:
            # Every Save to Case block names its case type in the form's save references, a create's name and a
            # close's alone included (``FormBase.get_save_to_case_updates`` gives the type a set either way), so the
            # form's set for the type replaces an earlier form's in HQ's refresh even where it writes nothing custom.
            intent.operation_writes.setdefault(case_type, set())
        for write in operation.get("writes") or ():
            prop = write.get("property")
            if write.get("via") or not _custom(prop):
                continue
            intent.writes.setdefault(case_type, {})[prop] = "value"
            if managed:
                intent.field_writes.setdefault(case_type, {})[prop] = "value"
            else:
                intent.operation_writes.setdefault(case_type, set()).add(prop)
    for case_type, props in opening.items():
        alone = props - other.get(case_type, set())
        if alone:
            intent.opened_writes[case_type] = alone
    intent.own_close_alone = _own_close_alone(facts, form, own_case, module_type, multiple)
    return intent


def _own_close_alone(facts, form, own_case, module_type, multiple):
    """The module kinds in which the form's own close is a Save to Case block of its own (``nova_close``), which
    HQ's form builder lists in the form's save references under the module's case type with no property
    (``FormBase.get_save_to_case_updates`` gives that type a set all the same), so the form's set for the type
    replaces an earlier form's in HQ's refresh.

    The own close is the form's where it is a close form, or a registration with a close condition, and holds an
    own case (lib/commcare/placement.ts's own close, restated). It shares the own arm's place where Case
    Management states the own arm and the close condition: a basic menu states it as Case Management states a
    condition on the form's own case, an advanced menu as a load's ``close_condition``, which takes the
    condition as any other action's (``_condition_stateable``, ``own``). Where the own arm takes Save to Case
    the close shares its block or, on a several-case form, takes one beside it, and either names the case type
    already; a held block of its own stays where it is."""
    closes = form.get("type") == "close" or (
        form.get("type") == "registration" and form.get("closeCondition") is not None
    )
    if not closes or own_case is None or not module_type:
        return set()
    managed = _case_management_holds(facts, own_case, own_case) and not (
        multiple and form.get("type") != "registration"
    )
    if not managed:
        return set()
    if form.get("ownClosePlacement") is not None:
        return {"basic", "advanced"}
    condition = form.get("closeCondition")
    return {
        kind
        for kind, own in (("basic", True), ("advanced", False))
        if not _condition_stateable(facts, condition, own=own, repeat=None)
    }


def written_properties(intent: Intent):
    """Every custom property the document writes, by case type."""
    found = {}
    for _, forms in intent.modules:
        for form in forms:
            for case_type, props in form.writes.items():
                found.setdefault(case_type, set()).update(props)
    return found


SAVE_TO_CASE_PRIVILEGE = "VELLUM_SAVE_TO_CASE"  # commcare-hq corehq/privileges.py


def expected_dictionary(intent: Intent, privileges, advanced=frozenset()) -> dict:
    """The data dictionary rows HQ's save writes for an app that states the document's writes in HQ's slots.

    ``tasks.py::_refresh_data_dictionary_from_app``, slot by slot (the module
    docstring says which write goes in which): Save to Case first, each
    form's ``{case type: properties}`` merged over the previous ones with
    ``dict.update`` (``case_type_to_prop.update(form.get_save_to_case_updates())``),
    then each case-named menu's updates of its case and the worker's, added.
    A form whose own close is a block of its own in its module's kind
    (``FormIntent.own_close_alone``) gives the module's case type a set too.
    ``advanced`` holds the positions of the modules HQ holds as advanced, whose
    forms' writes only an opening operation states are claimed nowhere
    (``FormIntent.opened_writes``).
    """
    save_to_case = {}
    updates = {}
    for position, (case_type, forms) in enumerate(intent.modules):
        for form in forms:
            unread = form.opened_writes if position in advanced else {}
            saved = {t: set(props) - unread.get(t, set()) for t, props in form.operation_writes.items()}
            for written_type, written in form.field_writes.items():
                props = set(written) - unread.get(written_type, set())
                if written_type == USERCASE_TYPE:
                    if case_type:
                        updates.setdefault(written_type, set()).update(props)
                elif written_type == case_type and case_type:
                    if form.multiple and form.form_type != "registration":
                        saved.setdefault(written_type, set()).update(props)
                    else:
                        updates.setdefault(written_type, set()).update(props)
            if form.module_type and ("advanced" if position in advanced else "basic") in form.own_close_alone:
                saved.setdefault(form.module_type, set())
            if SAVE_TO_CASE_PRIVILEGE in privileges:
                save_to_case.update(saved)
    rows = {t: set(props) for t, props in save_to_case.items()}
    for written_type, props in updates.items():
        rows.setdefault(written_type, set()).update(props)
    return {t: props for t, props in rows.items() if props}


# Case blocks, from a form's nodes ----------------------------------------------


@dataclass
class CaseBlock:
    path: str
    case_type: str | None  # the create block's case_type, or None for a block that creates nothing
    updates: set
    attachments: set


def case_blocks(nodes):
    """The case blocks of a form's data, from Core's parse of it (the runner's ``formShape`` nodes).

    A block is a ``case`` element in the case transaction namespace; what it
    creates and writes are its ``create/case_type``, ``update/*`` and
    ``attachment/*`` children, as HQ's case processing reads them
    (``casexml/apps/case/xform.py::extract_case_blocks``).
    """
    blocks = {
        node["path"]: CaseBlock(node["path"], None, set(), set())
        for node in nodes
        if node["namespace"] == CASE_XMLNS and node["name"] == "case"
    }
    for node in nodes:
        if node["namespace"] != CASE_XMLNS:
            continue
        owners = [path for path in blocks if node["path"].startswith(path + "/")]
        if not owners:
            continue
        block = blocks[max(owners, key=len)]
        steps = node["path"][len(block.path) + 1 :].split("/")
        if steps == ["create", "case_type"]:
            # Written in the template, or by a calculate Core reads as a constant (a Save to Case block's); any
            # other calculate leaves the type to the submission.
            written = node.get("calculatedConstant") if node.get("calculate") is not None else node["value"]
            block.case_type = (written or "").strip() or None
        elif len(steps) == 2 and steps[0] == "update":
            block.updates.add(steps[1])
        elif len(steps) == 2 and steps[0] == "attachment":
            block.attachments.add(steps[1])
    return list(blocks.values())


# Differences -------------------------------------------------------------------


def _difference(document, artifact, path, at, kind, before, after):
    return Difference("intent", document, artifact, path, at, kind, before, after)


def _set_differences(document, artifact, root, expected, observed, *, report_added=True):
    """``{type: {prop}}`` against ``{type: {prop}}``: one difference per property on one side only."""
    found = []
    for case_type in sorted(set(expected) | set(observed)):
        want, have = expected.get(case_type, set()), observed.get(case_type, set())
        for prop in sorted(want - have):
            at = f"{root}/{pointer_token(case_type)}/{pointer_token(prop)}"
            found.append(_difference(document, artifact, f"{root}/*/*", at, "removed", prop, None))
        if report_added:
            for prop in sorted(have - want):
                at = f"{root}/{pointer_token(case_type)}/{pointer_token(prop)}"
                found.append(_difference(document, artifact, f"{root}/*/*", at, "added", None, prop))
    return found


# What HQ and Core hold, from the records -------------------------------------------


class ObservationMissing(ValueError):
    """The records hold no observation of something the check reads: the observation did not make it."""


class CoreRaised(RuntimeError):
    """Core's evaluate raised on an expectation's request in a form Core parses, or in a case list, and the records
    hold what it said (``proof.observe.intent.core_raised``): the observation was made, and the check cannot judge
    it."""


def _said(raised):
    """What Core said as it raised, as the records hold it, quoted for a message (its class where it gave none)."""
    return f'"{(raised.get("message") or raised["class"]).strip()}"'


@dataclass
class HeldState:
    """One app state HQ held (A, B or B-edit), as its part's record holds it with the intent observation's."""

    name: str
    doc: dict
    identities: dict
    build: object  # proof.observe.outcome.BuildOutcome
    data_dictionary: dict = field(default_factory=dict)
    # Core's parse of each form HQ built, by its file: its nodes, or {"refused": <what Core raised>}.
    shapes: dict = field(default_factory=dict)
    # HQ's own verdict, per add-on, of whether the stored app uses it (``proof.observe.intent.add_ons``).
    add_ons_in_use: dict = field(default_factory=dict)

    def nodes(self, name, artifact):
        return _nodes(self.shapes, name, artifact)


def _nodes(shapes, name, artifact):
    """Core's parse of one form, from ``shapes``, or None where Core's parser raised on it.

    A form Core's parser refused is left to the bar, which holds Core's
    admission of the build or archive that holds it, parsed the same way
    (XFormInstaller, through XFormUtils.getFormRaw): each caller leaves the
    form out. A form the observation did not parse stops the check, since its
    creates, writes and constraints are then unread.
    """
    shape = shapes.get(name)
    if shape is None:
        raise ObservationMissing(
            f"The records hold no Core parse of {name} ({artifact}), which the intent check reads; the observation"
            " (proof/observe/intent.py) parses every form of every build and archive."
        )
    if isinstance(shape, dict):
        return None
    return shape


def held_state(record, name, blobs):
    """The state a part's record holds (``a``, ``b`` or ``b_edit``), or None where HQ refused its publish."""
    state = (record or {}).get("state")
    if state is None:
        return None
    observed = (record.get("hooks") or {}).get("intent")
    if observed is None:
        raise ObservationMissing(
            f"The record of {name} holds no intent observation (proof/observe/intent.py::observe), so HQ's data"
            " dictionary and Core's parse of its build are unread; it was made without it."
        )
    if "addOnsInUse" not in observed:
        raise ObservationMissing(
            f"The intent observation of {name} holds no addOnsInUse, HQ's verdict of the add-ons the stored app uses"
            " (proof/observe/intent.py::add_ons), so the add-ons check is unread; it was made without it."
        )
    shapes = {
        file: shape if isinstance(shape, dict) else blobs.get_json(shape) for file, shape in observed["forms"].items()
    }
    return HeldState(
        name,
        blobs.get_json(state["doc"]),
        state["identities"],
        outcome_from_record(state["build"], blobs, name),
        observed["dataDictionary"],
        shapes,
        observed["addOnsInUse"],
    )


def local_observation(document, records):
    """The intent observation of the local archives (``proof.observe.intent.observe_local``)."""
    observed = ((records.local or {}).get("hooks") or {}).get("intent")
    if observed is None:
        raise ObservationMissing(
            f"The records of {document.id} hold no intent observation in their local part (proof/observe/intent.py::"
            "observe_local), so Core's parse of the local archives is unread; they were made without it."
        )
    return observed


@dataclass(frozen=True)
class JudgedConfiguration:
    """What the judge reads of a configuration: as its ``a`` record holds it."""

    name: str
    commcare_version: str
    privileges: frozenset

    @classmethod
    def of(cls, name, record):
        held = (record or {}).get("configuration")
        if held is None:
            raise ObservationMissing(f"The records hold no {name} configuration (its a part's configuration).")
        return cls(name, held["commcareVersion"], frozenset(held["privileges"]))


# Differences, per state ------------------------------------------------------------


def module_case_types(document, intent: Intent, state) -> list:
    """Each module's case type HQ holds, against the document's."""
    artifact = f"app.json@{state.name}"
    held = state.doc.get("modules") or []
    found = []
    if len(held) != len(intent.modules):
        found.append(_difference(document, artifact, "/modules", "/modules", "changed", len(intent.modules), len(held)))
    for index, ((case_type, _), module) in enumerate(zip(intent.modules, held, strict=False)):
        observed = module.get("case_type") or ""
        if observed != case_type:
            at = f"/modules/{index}/case_type"
            found.append(_difference(document, artifact, "/modules/*/case_type", at, "changed", case_type, observed))
    return found


def _learned(record):
    learned = {}
    for case_type, props in (record.get("case_updates") or {}).items():
        names = {p[len(ATTACHMENT_PREFIX) :] if p.startswith(ATTACHMENT_PREFIX) else p for p in props}
        names = {p for p in names if _custom(p)}
        if names:
            learned[case_type] = names
    return learned


def _forms(intent):
    for m, (_, forms) in enumerate(intent.modules):
        for f, form in enumerate(forms):
            yield f"{m}.{f}", form


def learned_properties(document, intent: Intent, state) -> list:
    """The custom properties HQ learns each form writes, against the document's writes."""
    found = []
    for position, form in _forms(intent):
        record = state.identities.get(f"form:{position}")
        artifact = f"form:{position}@{state.name}"
        if record is None:
            found.append(_difference(document, artifact, "/", "/", "removed", form.uuid, None))
            continue
        expected = {t: set(props) for t, props in form.writes.items()}
        found += _set_differences(document, artifact, "/case_updates", expected, _learned(record))
    return found


def data_dictionary(document, intent: Intent, state, privileges) -> list:
    """Each row HQ's save writes for the document's writes (``expected_dictionary``) is one it wrote, for the
    module kinds the state holds (a module HQ holds as ``AdvancedModule`` reads its forms' loads, never their
    open actions)."""
    held = state.doc.get("modules") or []
    advanced = frozenset(i for i, module in enumerate(held) if module.get("doc_type") == "AdvancedModule")
    expected = expected_dictionary(intent, privileges, advanced)
    observed = {case_type: set(props) for case_type, props in state.data_dictionary.items()}
    return _set_differences(document, f"data_dictionary@{state.name}", "", expected, observed, report_added=False)


def _blocks_hold(blocks, case_type, prop, part):
    """Whether a case block of ``case_type`` holds ``prop`` in ``part`` (updates or attachments).

    A block that creates nothing updates a case whose id it computes, so its
    type is not in the block, and it counts for any type.
    """
    return any(prop in getattr(block, part) and block.case_type in (case_type, None) for block in blocks)


def attachment_paths(document, intent: Intent, state) -> list:
    """Each attachment the document stores is an attachment in the form HQ built, and none other is."""
    found = []
    files = state.build.files or {}
    for position, form in _forms(intent):
        name = form_file(*position.split("."))
        if name not in files:
            continue  # the bar reports a build that wrote no form
        artifact = f"form:{position}@{state.name}"
        nodes = state.nodes(name, artifact)
        if nodes is None:
            continue  # Core's parser refused the form: the bar reports it (admission@<state>)
        blocks = case_blocks(nodes)
        expected = {t: {p for p, mode in props.items() if mode == "attachment"} for t, props in form.writes.items()}
        expected = {t: props for t, props in expected.items() if props}
        for case_type, props in sorted(expected.items()):
            for prop in sorted(props):
                if not _blocks_hold(blocks, case_type, prop, "attachments"):
                    at = f"/attachments/{pointer_token(case_type)}/{pointer_token(prop)}"
                    found.append(_difference(document, artifact, "/attachments/*/*", at, "removed", prop, None))
        wanted = {p for props in expected.values() for p in props}
        for block in blocks:
            for prop in sorted(block.attachments - wanted):
                at = f"/attachments/{pointer_token(block.case_type or '')}/{pointer_token(prop)}"
                found.append(_difference(document, artifact, "/attachments/*/*", at, "added", None, prop))
    return found


def _version_parts(version):
    parts = version.split(".")
    return (parts + ["0", "0", "0"])[:3]


def _properties(root):
    """Each ``<property>`` of a profile, its key to its value."""
    return {
        element.get("key"): element.get("value")
        for element in root.iter()
        if isinstance(element.tag, str) and etree.QName(element).localname == "property"
    }


def _parsed(content):
    return etree.fromstring(content, etree.XMLParser(resolve_entities=False, no_network=True))


def profile_settings(document, intent: Intent, state, configuration, manifest_items, saved=None, *, seeds=True) -> list:
    """The profile HQ built: the configuration's version, the document's name, the seventeen settings it states
    (``stated_settings``, a value HQ holds of the app, ``saved``, in place of the document's), and HQ's settings
    for none beside them; an intent that states no setting is held to HQ's settings for none throughout. With
    ``seeds`` false a setting the document does not own is HQ's value, or HQ's setting for none."""
    artifact = f"profile.ccpr@{state.name}"
    built = (state.build.files or {}).get("profile.ccpr")
    if built is None:
        return []  # the bar reports a build that wrote no profile
    root = _parsed(built)
    found = []
    major, minor, minimal = _version_parts(configuration.commcare_version)
    for attribute, expected in (
        ("requiredMajor", major),
        ("requiredMinor", minor),
        ("requiredMinimal", minimal),
        ("name", intent.app_name),
    ):
        observed = root.get(attribute)
        if observed != expected:
            path = f"/profile/@{attribute}"
            found.append(_difference(document, artifact, path, path, "changed", expected, observed))
    properties = _properties(root)
    stated = stated_settings(intent, seeds=seeds)
    settings = {
        key[len("setting:properties.") :]: item
        for key, item in manifest_items.items()
        if key.startswith("setting:properties.")
    }
    for name in sorted(set(settings) | set(stated or {})):
        if name in (saved or {}):
            expected = hq_profile_text(saved[name])
        elif stated is None or name not in stated:
            expected = _unstated_setting(settings[name])
        else:
            expected = stated[name]
        observed = properties.get(name)
        if observed != expected:
            path = f"/profile/property[@key={name}]/@value"
            found.append(_difference(document, artifact, path, path, "changed", expected, observed))
    return found


def _owned(name):
    """Whether Nova writes ``name`` at the document's value whatever the project space holds."""
    return name in ("cc-show-saved", "cc-show-incomplete")


def _unstated_setting(item):
    """What ``Application.create_profile`` writes for a profile property the app does not set."""
    if "commcare_default" in item and item["commcare_default"] != item.get("default"):
        default = item.get("default")
        return default if default else None
    return None


def _archive_files(path):
    import zipfile

    with zipfile.ZipFile(path) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def local_profile_settings(document, intent: Intent, files, prefix, saved=None, *, seeds=True) -> list:
    """A local archive's profile (``files``: its entries) sets the seventeen settings the document states, each at
    its value or at the value HQ holds of the app (``saved``), and each kept setting beside them HQ holds; an intent
    that states none makes no claim. With ``seeds`` false the archive writes no setting the document does not own
    but at the value HQ holds."""
    stated = stated_settings(intent, seeds=seeds)
    if stated is None or "profile.ccpr" not in files:
        return []  # the bar reports an archive without a profile
    properties = _properties(_parsed(files["profile.ccpr"]))
    artifact = f"{prefix}/profile.ccpr"
    saved = saved or {}
    wanted = {
        name: hq_profile_text(saved[name]) if name in saved and not _owned(name) else value
        for name, value in stated.items()
    }
    wanted.update({name: hq_profile_text(saved[name]) for name in LOCAL_KEPT_UNSTATED if name in saved})
    if not seeds:
        wanted.update({name: hq_profile_text(saved[name]) for name in NOVA_PROFILE_CONSTANTS if name in saved})
    found = []
    for name, expected in sorted(wanted.items()):
        observed = properties.get(name)
        if observed != expected:
            path = f"/profile/property[@key={name}]/@value"
            found.append(_difference(document, artifact, path, path, "changed", expected, observed))
    return found


def local_archive_versions(document, intent: Intent, files, prefix) -> list:
    """Every version a local archive (``files``: its entries) carries is the document's sequence, and every media
    resource's is ``1``; an intent that carries no sequence makes no claim."""
    if intent.sequence is None:
        return []
    sequence = str(intent.sequence)
    found = []

    def held(artifact, path, at, observed, expected=sequence):
        if observed != expected:
            found.append(_difference(document, artifact, path, at, "changed", expected, observed))

    if "profile.ccpr" in files:
        artifact = f"{prefix}/profile.ccpr"
        profile = _parsed(files["profile.ccpr"])
        held(artifact, "/profile/@version", "/profile/@version", profile.get("version"))
        properties = _properties(profile)
        for key in ("cc-content-version", "cc-app-version"):
            path = f"/profile/property[@key={key}]/@value"
            held(artifact, path, path, properties.get(key))
        for resource in profile.iter("{*}resource"):
            at = f"/profile/suite/resource[@id={resource.get('id')}]/@version"
            held(artifact, "/profile/suite/resource[@id=*]/@version", at, resource.get("version"))
    if "suite.xml" in files:
        artifact = f"{prefix}/suite.xml"
        suite = _parsed(files["suite.xml"])
        held(artifact, "/suite/@version", "/suite/@version", suite.get("version"))
        for kind in ("xform", "locale"):
            for resource in suite.iterfind(f"{{*}}{kind}/{{*}}resource"):
                at = f"/suite/{kind}/resource[@id={resource.get('id')}]/@version"
                held(artifact, f"/suite/{kind}/resource[@id=*]/@version", at, resource.get("version"))
    if "media_suite.xml" in files:
        artifact = f"{prefix}/media_suite.xml"
        for resource in _parsed(files["media_suite.xml"]).iter("{*}resource"):
            at = f"/suite/media/resource[@id={resource.get('id')}]/@version"
            held(artifact, "/suite/media/resource[@id=*]/@version", at, resource.get("version"), "1")
    for name in form_files(files):
        m, f = (int(part) for part in FORM_POSITION.fullmatch(name).groups())
        artifact = f"{prefix}/form:{m}.{f}"
        root = _parsed(files[name])
        data = next(iter(root.iterfind("{*}head/{*}model/{*}instance/*")), None)
        observed = None if data is None else data.get("version")
        held(artifact, "/html/head/model/instance/data/@version", "/html/head/model/instance/data/@version", observed)
    return found


def add_ons_in_use(document, state) -> list:
    """Each add-on HQ's own predicate says the stored app uses is one its ``add_ons`` holds on."""
    stored = state.doc.get("add_ons") or {}
    found = []
    for slug, used in sorted(state.add_ons_in_use.items()):
        if used and stored.get(slug) is not True:
            at = f"/in-use/{pointer_token(slug)}"
            found.append(
                _difference(document, f"add_ons@{state.name}", "/in-use/*", at, "changed", True, stored.get(slug))
            )
    return found


# Core --------------------------------------------------------------------------


def _node_at(nodes, path):
    """The node whose path below the data root is ``path``."""
    for node in nodes:
        below = "/" + "/".join(node["path"].split("/")[2:])
        if below == path:
            return node
    return None


def core_form(document, form: FormIntent, nodes, artifact, *, cases=True) -> list:
    """Core's parse of one form against the document: its creates, its writes and its validations."""
    found = []
    if cases:
        blocks = case_blocks(nodes)
        created = {block.case_type for block in blocks if block.case_type}
        for case_type in sorted(form.creates - created):
            at = f"/creates/{pointer_token(case_type)}"
            found.append(_difference(document, artifact, "/creates/*", at, "removed", case_type, None))
        for case_type in sorted(created - form.creates):
            at = f"/creates/{pointer_token(case_type)}"
            found.append(_difference(document, artifact, "/creates/*", at, "added", None, case_type))
        for case_type, props in sorted(form.writes.items()):
            for prop, mode in sorted(props.items()):
                part = "attachments" if mode == "attachment" else "updates"
                if not _blocks_hold(blocks, case_type, prop, part):
                    at = f"/writes/{pointer_token(case_type)}/{pointer_token(prop)}"
                    found.append(_difference(document, artifact, "/writes/*/*", at, "removed", prop, None))
    for path in sorted(form.validations.values()):
        node = _node_at(nodes, path)
        at = f"/constraints{path}"
        if node is None:
            found.append(_difference(document, artifact, "/constraints/*", at, "removed", path, "no node"))
        elif node.get("constraint") is None:
            found.append(_difference(document, artifact, "/constraints/*", at, "removed", path, None))
    return found


def core_build(document, intent: Intent, state) -> list:
    """Core's parse of every form HQ built for one state that Core's parser took, against the document."""
    found = []
    files = state.build.files or {}
    for position, form in _forms(intent):
        name = form_file(*position.split("."))
        if name in files:
            artifact = f"core:form:{position}@{state.name}"
            nodes = state.nodes(name, artifact)
            if nodes is not None:  # one Core's parser refused is the bar's (admission@<state>)
                found += core_form(document, form, nodes, artifact)
    return found


def core_local(document, intent: Intent, shapes, prefix) -> list:
    """Core's parse of every form of a local ``.ccz`` (``shapes``: each form of the archive, by its file, as
    ``HeldState.shapes`` holds them): the validations the document authors."""
    found = []
    for position, form in _forms(intent):
        if form.shared:
            continue  # a shared entry's archive holds no form of its own
        name = form_file(*position.split("."))
        artifact = f"core:{prefix}/form:{position}"
        if name not in shapes:
            found.append(_difference(document, artifact, "/", "/", "removed", name, None))
            continue
        nodes = _nodes(shapes, name, artifact)
        if nodes is not None:  # one Core's parser refused is the bar's (admission@<archive>)
            found += core_form(document, form, nodes, artifact, cases=False)
    return found


def archive_shapes(observed, blobs):
    """Each local archive's form parses, as ``core_local`` reads them: ``{archive: {file: nodes or refusal}}``."""
    return {
        archive: {
            file: shape if isinstance(shape, dict) else blobs.get_json(shape) for file, shape in held["forms"].items()
        }
        for archive, held in observed["archives"].items()
    }


# One document --------------------------------------------------------------------


def search_compiles(document, records, name) -> list:
    """Each CSQL string build(A)'s sessions sent under one configuration that HQ's compiler refuses, where the
    document states a search HQ runs (``proof.observe.sessions.search_compiles``, the ``b_aligned`` record's):
    ``csql@A``, ``/*/raised/<exception class>/<where HQ raised it>`` (the string in ``at``), never by the message,
    which holds the document's values. A string whose compile reads the case index compiled."""
    held = _configuration_records(document, records, name)
    sessions = (held.part("b_aligned") or {}).get("sessions") or {}
    found = []
    for compiled in sessions.get("csql") or []:
        raised = compiled.get("raised")
        if raised is None:
            continue
        cause = f"/raised/{pointer_token(raised['class'])}/{pointer_token(raised['site'])}"
        found.append(
            _difference(
                document.id,
                "csql@A",
                f"/*{cause}",
                f"/{pointer_token(compiled['query'])}{cause}",
                "refused",
                None,
                {"query": compiled["query"], "caseTypes": compiled["caseTypes"], "message": raised["message"]},
            )
        )
    return found


def state_differences(
    document, intent, state, configuration, manifest_items, saved=None, *, seeds=True, add_ons=True
) -> list:
    """What one HQ state holds against the document's intent. ``add_ons`` is false for a state whose ``add_ons``
    Nova wrote nothing of: the A of a document made in HQ, which holds the map its author left. HQ's pages offer an
    add-on wherever the app uses it, whatever the map says (``add_ons.py::show``), so such a map is HQ's own, and
    Nova's first publish turns each add-on it needs on."""
    found = module_case_types(document, intent, state)
    found += learned_properties(document, intent, state)
    found += data_dictionary(document, intent, state, configuration.privileges)
    if add_ons:
        found += add_ons_in_use(document, state)
    if state.build.files is not None:
        found += attachment_paths(document, intent, state)
        found += profile_settings(document, intent, state, configuration, manifest_items, saved, seeds=seeds)
        found += core_build(document, intent, state)
    return found


def saved_profile(document) -> dict:
    """The profile settings HQ holds of the document's app beside what Nova states, by key: on a document made in HQ,
    every value A's stored profile holds (``authored/app.json``, ``profile.properties``), since Nova's publish over an
    app it brought in carries the target's own values and its archive mirrors them; on any other, what a person
    saved in HQ over A (``hq-side.json``'s ``profileProperties``)."""
    authored = getattr(document, "authored", None)
    if authored is not None:
        profile = authored.app_json().get("profile")
        properties = profile.get("properties") if isinstance(profile, dict) else None
        return dict(properties) if isinstance(properties, dict) else {}
    return (document.hq_side or {}).get("profileProperties") or {}


def local_differences(document, intent, path, prefix) -> list:
    """What a local archive holds against the document: its profile's settings, at what HQ holds of the app beside
    the document (``saved_profile``), and every version it carries."""
    files = _archive_files(path)
    saved = saved_profile(document)
    seeds = not getattr(document, "hq_authored", False)
    return local_profile_settings(document.id, intent, files, prefix, saved, seeds=seeds) + local_archive_versions(
        document.id, intent, files, prefix
    )


def _deduplicated(differences):
    seen, kept = set(), []
    for difference in differences:
        marker = json.dumps(difference.as_json(), sort_keys=True)
        if marker not in seen:
            seen.add(marker)
            kept.append(difference)
    return kept


def _configuration_records(document, records, name):
    held = records.configurations.get(name)
    if held is None:
        raise ObservationMissing(
            f"The records of {document.id} hold no {name} configuration, which it is exported under."
        )
    return held


def web_apps_setting(document, platforms, state) -> list:
    """HQ's stored app lists the app in Web Apps (``cloudcare_enabled``) exactly where the document declares
    Web Apps: Nova writes the declaration on every publish, and HQ's update keeps it
    (``models/applications.py::_merge_source_into_app``)."""
    expected = WEB_APPS in platforms
    observed = state.doc.get("cloudcare_enabled")
    if observed == expected:
        return []
    return [
        _difference(
            document,
            f"app.json@{state.name}",
            "/cloudcare_enabled",
            "/cloudcare_enabled",
            "changed",
            expected,
            observed,
        )
    ]


def intent_differences(document, records, manifest_items) -> list:
    """Every intent difference on one corpus document, from its records (``proof.observe.record.DocumentRecords``):
    its states under each configuration, its archives, a targeted document's values, and every note HQ made in
    the operations the intent observation ran."""
    blobs = records.blobs
    intent = intent_of(document)
    # A setting HQ holds of the app beside what Nova states (``saved_profile``), which HQ's builds of A, B and B-edit
    # hold.
    saved = saved_profile(document)
    # A migration witness's A is the export from before its migration, which states another document than D.
    judged = (("b", "B"),) if document.migration_witness else (("a", "A"), ("b", "B"))
    # A document made in HQ: Nova wrote no Web Apps setting and no add-on into its A, which holds those its author
    # left.
    made_in_hq = getattr(document, "hq_authored", False)
    found = []
    for name in sorted(document.exports):
        held = _configuration_records(document, records, name)
        configuration = JudgedConfiguration.of(name, held.a)
        for part, state_name in judged:
            state = held_state(held.part(part), state_name, blobs)
            if state is not None:
                authored_a = made_in_hq and state_name == "A"
                found += state_differences(
                    document.id,
                    intent,
                    state,
                    configuration,
                    manifest_items,
                    saved,
                    seeds=not made_in_hq,
                    add_ons=not authored_a,
                )
                if not authored_a:
                    found += web_apps_setting(document.id, document.platforms(), state)
        if not document.migration_witness:
            found += search_compiles(document, records, name)
    archives = archive_shapes(local_observation(document, records), blobs)
    for prefix in ("local.ccz", "local-again.ccz"):
        if prefix in archives:
            found += core_local(document.id, intent, archives[prefix], prefix)
    for prefix, path in document.local_archives.items():
        if prefix != "edit/local.ccz":
            found += local_differences(document, intent, path, prefix)
    if document.edit is not None:
        edited = intent_of(document, edit=True)
        for name in sorted(document.edit.exports):
            held = _configuration_records(document, records, name)
            state = held_state(held.part("b_edit"), "B-edit", blobs)
            if state is not None:
                configuration = JudgedConfiguration.of(name, held.a)
                found += state_differences(
                    document.id, edited, state, configuration, manifest_items, saved, seeds=not made_in_hq
                )
                found += web_apps_setting(document.id, document.platforms(edit=True), state)
        if "edit/local.ccz" in archives:
            found += core_local(document.id, edited, archives["edit/local.ccz"], "edit/local.ccz")
        if document.edit.local_ccz is not None:
            found += local_differences(document, edited, document.edit.local_ccz, "edit/local.ccz")
    if document.expected is not None:
        found += value_differences(document, records)
    found += formplayer_session_values(document, records)
    found += observations.soft_assertion_differences(records, "intent", states=observations.judged_states(document))
    return _deduplicated(found)


# Value-level checks, on a targeted document ----------------------------------------

FORMPLAYER_SESSION = "formplayer-session.json"


def _formplayer_traces(held):
    """``(state name, trace ref)`` of each Formplayer walk one configuration's records hold: A's served walk
    (``proof.observe.served``) and, where the unit served it, B's aligned to A."""
    served = ((held.a or {}).get("hooks") or {}).get("served") or {}
    if served.get("served"):
        trace = ((served.get("A") or {}).get("formplayer") or {}).get("trace")
        if trace is not None:
            yield "A", trace
    aligned = (held.b_aligned or {}).get("served") or {}
    trace = ((aligned.get("B") or {}).get("formplayer") or {}).get("trace")
    if trace is not None:
        yield "B", trace


def _submitted_instances(trace):
    """The form instance of every submission HQ received in a Formplayer walk."""
    for run in trace.get("runs") or []:
        for step in (run.get("steps") or []) if isinstance(run, dict) else []:
            for submission in (step.get("submissions") or []) if isinstance(step, dict) else []:
                if isinstance(submission, dict) and isinstance(submission.get("instance"), str):
                    yield submission["instance"]


def _instance_value(root, path):
    """The text at a data path (``/data/app_version``) of a submitted instance, matched by local name, or None
    where the instance holds no such node."""
    steps = [step for step in path.split("/") if step]
    if not steps or etree.QName(root).localname != steps[0]:
        return None
    node = root
    for step in steps[1:]:
        node = next((child for child in node if etree.QName(child).localname == step), None)
        if node is None:
            return None
    return node.text or ""


def formplayer_session_values(document, records) -> list:
    """Each Formplayer submission of a targeted document holds the session values its
    ``formplayer-session.json`` states (Formplayer's ``getVersionString`` and ``getDeviceId``, which Preview
    states for Web Apps), one difference per path a submission holds otherwise. A record without Formplayer's
    walk (the pull request lane, which serves no state) compares nothing."""
    path = document.root / FORMPLAYER_SESSION
    if not path.is_file():
        return []
    expected = json.loads(path.read_text(encoding="utf-8"))
    found = []
    for name in sorted(document.exports):
        held = records.configurations.get(name)
        if held is None:
            continue
        for state_name, ref in _formplayer_traces(held):
            if state_name == "A" and document.migration_witness:
                continue
            for instance in _submitted_instances(records.blobs.get_json(ref)):
                root = etree.fromstring(
                    instance.encode("utf-8"), etree.XMLParser(resolve_entities=False, no_network=True)
                )
                for data_path, value in expected.items():
                    observed = _instance_value(root, data_path)
                    if observed is not None and observed != value:
                        found.append(
                            _difference(
                                document.id,
                                f"formplayer@{state_name}",
                                data_path,
                                data_path,
                                "changed",
                                value,
                                observed,
                            )
                        )
    return found


def _form_position(document, form_uuid, *, edited=False):
    position = form_position(document.edit_wire_modules if edited else document.wire_modules, form_uuid)
    if position is None:
        raise CorpusLayoutError(
            f"{document.root / 'expected.json'} names the form {form_uuid}, which the wire layout does not place."
        )
    return position


def _pointer(value, pointer):
    for token in pointer.split("/")[1:]:
        token = token.replace("~1", "/").replace("~0", "~")
        if isinstance(value, list) and token.isdigit() and int(token) < len(value):
            value = value[int(token)]
        elif isinstance(value, dict) and token in value:
            value = value[token]
        else:
            return _ABSENT
    return value


_ABSENT = {"absent": "Core's result holds nothing at this pointer."}


def _structural(pointer):
    return "/".join("*" if token.isdigit() else token for token in pointer.split("/"))


def _evaluated(document, observed, entry, artifact, ran_in):
    """The observation's outcome of one expectation; where Core's evaluate raised on it, ``CoreRaised`` names the
    expectation, where its request ran (``ran_in``) and what Core said."""
    outcome = (observed.get("evaluations") or {}).get(entry["id"])
    if outcome is None:
        raise ObservationMissing(
            f"The records hold no evaluation of {entry['id']} ({artifact}), which the intent check reads; the"
            " observation (proof/observe/intent.py) runs every expectation where its export is."
        )
    if "failed" in outcome:
        raised = outcome["failed"]
        raise CoreRaised(
            f"Core's evaluate raised {raised['class']} on the expectation {entry['id']} ({artifact}), whose request"
            f" ran in {ran_in}, so it gave no values to compare. Core said: {_said(raised)}. Look at the"
            f" expectation's request in {document.root / 'expected.json'}: the session it opens, the answers and"
            " instances it gives, and the restore it reads, against what the form or case list it runs in needs."
        )
    return outcome


def value_differences(document, records) -> list:
    """Each expectation of a targeted document's ``expected.json``, as Core's evaluate gave it where its export is.

    A form check ran in the form's own bytes (Nova's local export's, or the
    one HQ built for A, B or B-edit); a case list ran in the installed suite of that
    same export.
    """
    blobs = records.blobs
    found = []
    for entry in expectations(document):
        name = form_file(*_form_position(document, entry["form"], edited=entry["export"] == "B-edit"))
        artifact = f"evaluate:{entry['id']}@{entry['export']}"
        opens_list = "caseList" in entry["request"]
        if entry["export"] == "local":
            observed = local_observation(document, records)
            forms = (observed["archives"].get("local.ccz") or {}).get("forms", {})
            admission = observations.local_reports(records).get("local.ccz") or {}
            if opens_list:
                ran_in = "the case list of the installed local.ccz"
            elif name not in forms:
                raise CorpusLayoutError(f"{document.local_ccz} holds no {name}, the form {entry['form']}.")
            else:
                ran_in = f"{name} of local.ccz"
        else:
            if entry["export"] == "A" and document.migration_witness:
                raise CorpusLayoutError(
                    f"{document.root / 'expected.json'}: {entry['id']} names the export A of {document.id}, a"
                    " migration witness, whose A is the retained export of the app from before its migration and"
                    " states another document than this one. Name B, the republish of the migrated document, or"
                    " local."
                )
            configuration = entry.get("configuration", DEFAULT_CONFIGURATION)
            if configuration not in document.exports:
                raise CorpusLayoutError(
                    f"{document.root / 'expected.json'}: {entry['id']} names the configuration {configuration!r},"
                    " which the document is not exported under."
                )
            held = _configuration_records(document, records, configuration)
            part = {"A": "a", "B": "b", "B-edit": "b_edit"}[entry["export"]]
            record = held.part(part)
            if record is None:
                # An explicit creation refusal ends the observation at A.
                # The bar reports import@A. No later publish could run.
                original = held.part("a") or {}
                if (part != "a" and original.get("state") is None
                        and (original.get("create") or {}).get("refused") is not None):
                    continue
                raise CorpusLayoutError(f"Missing {entry['export']} observation for {document.id} under {configuration}.")
            state = record.get("state")
            build = outcome_from_record(state["build"], blobs, entry["export"]) if state else None
            files = build.files if build is not None else None
            if files is None:
                # HQ refused the publish or its build failed: the bar reports why (``import@`` or ``<step>@``).
                continue
            if name not in files:
                message = f"HQ's build of {entry['export']} holds no {name}, the form {entry['form']}."
                found.append(
                    _difference(document.id, artifact, "/no-form-file", "/no-form-file", "refused", None, message)
                )
                continue
            observed = (record.get("hooks") or {}).get("intent") or {}
            forms = observed.get("forms") or {}
            admission = build.admission or {}
            if opens_list and build.admission_error is not None:
                continue
            subject = "the installed case list" if opens_list else name
            ran_in = f"{subject} of HQ's build of {entry['export']} under {configuration}"
        if not opens_list and "refused" in (forms.get(name) or {}):
            # Core's parser refused the form the request runs in, as Core's evaluate parses it: the bar reports it
            # (``admission@<state>``, ``admission@local.ccz``), as for every structural check.
            continue
        outcome = _evaluated(document, observed, entry, artifact, ran_in)
        if "refused" in outcome:
            if not admission.get("admitted"):
                # The bar reports the actual export's install refusal.
                continue
            found.append(
                _difference(
                    document.id,
                    artifact,
                    "/not_admitted",
                    "/not_admitted",
                    "refused",
                    None,
                    blobs.get_json(outcome["refused"]),
                )
            )
            continue
        result = blobs.get_json(outcome["result"])
        for expectation in entry["expect"]:
            observed_value = _pointer(result, expectation["pointer"])
            if observed_value != expectation["value"]:
                found.append(
                    _difference(
                        document.id,
                        artifact,
                        _structural(expectation["pointer"]),
                        expectation["pointer"],
                        "changed",
                        expectation["value"],
                        observed_value,
                    )
                )
    return found
