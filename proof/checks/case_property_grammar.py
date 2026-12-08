"""Case property names as CommCare reads them, and which a write of the worker's record keeps.

The lane's own reading of the names a case write may use, written from CommCare's sources and never imported from
Nova: HQ's grammar and reserved words, the XML name ranges Core reads, and the rule for the class
``forms-and-case-writes/a-write-of-the-worker-s-record-to-a-key-no-worker-property-takes``. It needs nothing past
Python's standard library, so ``proof/ci/__tests__/manifestReaders.test.ts`` runs the rule with the machine's Python
beside Nova's reader on every pull request.

A name's length bounds no rule here. HQ's build checks a key's grammar alone (``helpers/validators.py::
validate_property``), its form processing keeps a key of up to libxml's 50,000-byte name limit, and Core keeps one
of up to 65,535 (``proof/editors/test_remaining_save_to_case.py::
test_case_property_round_trips_through_native_storage``). HQ's Data Dictionary catalogs names of up to 255
characters (``data_dictionary/models.py::CaseProperty.name``), and its refresh of a longer one fails in a task
apart from the form's (``test_save_to_case_editor_and_hq_submission_read_the_property_name``), which leaves the
case's value as it was saved.
"""

import json
import re
from functools import cache
from pathlib import Path

# ``case-reserved-words.json`` with ``owner_id`` (``lib/commcare/constants.ts::RESERVED_CASE_PROPERTIES``), which HQ's
# user data also refuses (``CustomDataFieldsForm.verify_no_reserved_words``).
RESERVED_CASE_PROPERTIES = frozenset(
    {
        "actions",
        "case_id",
        "case_name",
        "case_type",
        "case_type_id",
        "closed",
        "closed_by",
        "closed_on",
        "commtrack",
        "create",
        "computed_",
        "computed_modified_on_",
        "date",
        "date_modified",
        "date_opened",
        "doc_type",
        "domain",
        "index",
        "indices",
        "initial_processing_complete",
        "last_modified",
        "modified_by",
        "modified_on",
        "opened_by",
        "opened_on",
        "owner_id",
        "parent",
        "referrals",
        "server_modified_on",
        "server_opened_on",
        "status",
        "type",
        "user_id",
        "userid",
        "version",
        "xform_id",
        "xform_ids",
    }
)
# The reserved words HQ's build refuses as an action's key or a preloaded property's last step
# (``case-reserved-words.json``, and the two hyphenated spellings ``lib/commcare/constants.ts::HQ_CASE_RESERVED_WORDS``
# adds), ``owner_id`` aside, which HQ writes as the case's owner.
HQ_CASE_RESERVED_WORDS = (RESERVED_CASE_PROPERTIES - {"owner_id"}) | {"date-opened", "external-id"}
# HQ's property grammar on an action's key (``helpers/validators.py::validate_property``;
# ``basicActions.ts::HQ_PROPERTY``).
HQ_PROPERTY = re.compile(r"[a-zA-Z][\w-]*\n?")
# Nova's case property grammar (``lib/domain/casePropertyName.ts::authoredCasePropertyNameSchema``): its pattern,
# matched whole, and the three spellings it refuses for Nova's canonical standard names.
AUTHORED_CASE_PROPERTY_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]*")
NOT_CANONICAL_STANDARD_NAMES = frozenset({"name", "date-opened", "external-id"})
# The XML ranges Nova's reader uses for this broad class (``basicActions.ts::CORE_NAME_RANGES``).
CORE_NAME_RANGES = (
    (0x2D, 0x2E),
    (0x30, 0x39),
    (0x41, 0x5A),
    (0x5F, 0x5F),
    (0x61, 0x7A),
    (0xB7, 0xB7),
    (0xC0, 0xD6),
    (0xD8, 0xF6),
    (0xF8, 0x37D),
    (0x37F, 0x1FFF),
    (0x200C, 0x200D),
    (0x203F, 0x2040),
    (0x2070, 0x218F),
    (0x2C00, 0x2FEF),
    (0x3001, 0xD7FF),
    (0xF900, 0xFDCF),
    (0xFDF0, 0xFFFD),
)

# The worker's case's own name and owner. HQ's build writes an action's ``name`` key as the block's ``case_name``
# and its ``owner_id`` as written (``xform.py::XFormCaseBlock.add_case_updates``); a SaveToCase block names them
# ``case_name`` and ``owner_id`` itself. Core sets the case's name and owner from either row
# (``CaseXmlParser.updateCase``), and HQ's server its name and known owner (``update_strategy.py::
# SqlCaseUpdateStrategy._apply_update_action``, ``parser.py::KNOWN_PROPERTIES``).
WORKER_ACTION_FACET_KEYS = frozenset({"name", "owner_id"})
WORKER_BLOCK_FACET_ROWS = frozenset({"case_name", "owner_id"})
# The reserved words a SaveToCase block's ``update`` row writes that the worker's case keeps as a value: HQ's server
# keeps ``status`` and ``last_modified`` in the case's properties (``update_strategy.py::_apply_update_action``,
# whose ``RESTRICTED_PROPERTIES`` names neither) and Core as a property of the case (``CaseXmlParser.updateCase``),
# and ``date_opened`` Core reads as the case's opening day (03a16f7e, ``CaseXmlParser.updateCase``).
WORKER_BLOCK_VALUE_ROWS = frozenset({"status", "last_modified", "date_opened"})


def core_name_character(character):
    code = ord(character)
    return any(low <= code <= high for low, high in CORE_NAME_RANGES)


def non_ascii_core_name(name):
    """Whether a written property name is in the ``non-ascii`` class of Nova's reader
    (``basicActions.ts::propertyNameClass``): outside Nova's grammar, inside HQ's (``HQ_PROPERTY``) and none of its
    reserved words, and every character in the inventory's XML name range, which leaves one past ASCII. The witnessed runtime
    refusal is classified separately by slot and pinned name tables."""
    if AUTHORED_CASE_PROPERTY_NAME.fullmatch(name) and name not in RESERVED_CASE_PROPERTIES:
        return False  # Nova's grammar
    if HQ_PROPERTY.fullmatch(name) is None or name in HQ_CASE_RESERVED_WORDS or name in RESERVED_CASE_PROPERTIES:
        return False
    return all(core_name_character(character) for character in name)


@cache
def worker_name_ranges():
    source = Path(__file__).resolve().parents[2] / "lib" / "domain"
    return tuple(
        json.loads((source / filename).read_text(encoding="utf-8"))
        for filename in ("portableNameRanges.json", "androidNameRanges.json")
    )


def android_unicode_property(property_name):
    """A name past ASCII whose every character Android's XML parser reads as a name character."""
    if not non_ascii_core_name(property_name):
        return False
    _, android = worker_name_ranges()
    return all(
        any(low <= ord(char) <= high
            for intervals in (android["initial"], android["continuationOnly"])
            for low, high in zip(intervals[::2], intervals[1::2]))
        for char in property_name
    )


def hq_build_refuses_action_key(key):
    """Whether HQ's build refuses an action's key: outside its grammar, or a word of ``case-reserved-words.json``
    (``update-key-failing-hq-s-grammar-or-in-case-reserved-words-json``, the bar's). ``name`` and ``owner_id`` it
    writes as the case's name and owner."""
    if key in WORKER_ACTION_FACET_KEYS:
        return False
    reserved = key in RESERVED_CASE_PROPERTIES or key in ("date-opened", "external-id")
    return reserved or HQ_PROPERTY.fullmatch(key) is None


def no_worker_property(key):
    """A key the worker's case keeps as no custom property: a reserved word, a name outside Nova's grammar and
    Android's, or one of the spellings Nova reserves for its canonical standard names. The case's own name and owner
    are no custom property either; the two rules below read them apart."""
    case_key = (
        (AUTHORED_CASE_PROPERTY_NAME.fullmatch(key) is not None or android_unicode_property(key))
        and key not in NOT_CANONICAL_STANDARD_NAMES
    )
    return key in HQ_CASE_RESERVED_WORDS or not case_key


def worker_action_key_refused(key):
    """A key of an action's map on the worker's case that HQ's build writes and the case keeps as nothing Nova holds:
    neither its name nor its owner, and no custom property (``no_worker_property``)."""
    return key not in WORKER_ACTION_FACET_KEYS and not hq_build_refuses_action_key(key) and no_worker_property(key)


def worker_block_row_refused(name):
    """A row of a SaveToCase block's ``update`` on the worker's case that Nova holds no write of: a retype of the
    record (``case_type``), or a name that is neither the case's name nor its owner, no value the case keeps under a
    reserved word, and no custom property (``no_worker_property``)."""
    if name == "case_type":
        return True
    return name not in WORKER_BLOCK_FACET_ROWS and name not in WORKER_BLOCK_VALUE_ROWS and no_worker_property(name)
